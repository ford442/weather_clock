/**
 * Backend parity harness (dev server only; see e2e/parity.e2e.js).
 *
 * Renders the same kernel-generated materials on the native WebGLRenderer and
 * on WebGPURenderer, reads the pixels back as floats, and evaluates the JS
 * executor of the same kernel at every pixel centre. Each case is a unit
 * sphere seen by an orthographic camera, so the surface point under a pixel is
 * known exactly and the reference needs no rasteriser.
 *
 * window.parity.moon()  → per-case error stats + the RGBA8 strips to screenshot.
 */
import * as THREE from 'three';
import { createMoonMaterial, buildMoonMaterialWebGPU } from '../../src/webgpu/materials/MoonMaterial.js';
import { MOON_SHADING, shadeMoonReference } from '../../src/webgpu/materials/moon-kernel.js';
import { createAuroraMaterial, buildAuroraMaterialWebGPU } from '../../src/webgpu/materials/AuroraMaterial.js';
import { auroraKernel } from '../../src/webgpu/materials/sky-kernels.js';
import { createJSOps } from '../../src/webgpu/kernel-ops.js';
import {
    createCpuParticles,
    createCpuSplashes,
    initParticlesCPU,
    stepRainCPU,
    stepSnowCPU,
    stepSplashCPU
} from '../../src/effects/precipitation/cpu-executor.js';
import { PRECIPITATION_CONFIG } from '../../src/effects/precipitation/kernels.js';
import { SUNDIAL_COLLIDER, precipitationBounds } from '../../src/effects/precipitation/layout.js';

const SIZE = 96;
const CAMERA_Z = 5;

/** Moon cases: phases, earthshine, horizon warmth, and the eclipse umbra/penumbra. */
export const MOON_CASES = [
    { name: 'full', uniforms: { uSunPosition: [0, 0, 100] } },
    { name: 'gibbous', uniforms: { uSunPosition: [70, 0, 70] } },
    { name: 'quarter', uniforms: { uSunPosition: [100, 0, 0] } },
    { name: 'crescent-earthshine', uniforms: { uSunPosition: [90, 10, -45], uEarthshine: 1 } },
    { name: 'horizon-warm', uniforms: { uSunPosition: [40, 20, 90], uWarmth: 1, uBrightness: 0.6 } },
    {
        name: 'penumbral',
        uniforms: { uShadowDir: [1, 0, 0], uShadowOffset: 4.2, uUmbraRadius: 2.62, uPenumbraRadius: 4.8 }
    },
    {
        name: 'umbra-danjon0',
        uniforms: { uShadowDir: [1, 0.3, 0], uShadowOffset: 1.3, uUmbraRadius: 2.62, uPenumbraRadius: 4.8, uDanjon: 0 }
    },
    {
        name: 'umbra-danjon4',
        uniforms: {
            uShadowDir: [-0.6, 0.8, 0],
            uShadowOffset: 2.4,
            uUmbraRadius: 2.62,
            uPenumbraRadius: 4.8,
            uDanjon: 4
        }
    }
];

/** Crater grain off: sin() of ~1e4 differs between f32 GPUs and f64 JS by design. */
const NUMERIC_SHADING = Object.freeze({ ...MOON_SHADING, craterNoise: 0 });

/**
 * @param {Record<string, {value: any}>} target
 * @param {Record<string, number|number[]>} values
 */
function applyUniforms(target, values) {
    const defaults = {
        uSunPosition: [0, 0, 100],
        uBrightness: 1,
        uEarthshine: 0,
        uWarmth: 0,
        uShadowDir: [0, 1, 0],
        uShadowOffset: 1e3,
        uUmbraRadius: 2.6,
        uPenumbraRadius: 4.8,
        uDanjon: 2
    };
    for (const [name, value] of Object.entries({ ...defaults, ...values })) {
        if (Array.isArray(value)) target[name].value.set(value[0], value[1], value[2]);
        else target[name].value = value;
    }
}

function makeScene(material) {
    const scene = new THREE.Scene();
    const mesh = new THREE.Mesh(new THREE.SphereGeometry(1, 128, 96), material);
    scene.add(mesh);
    const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 20);
    camera.position.set(0, 0, CAMERA_Z);
    camera.lookAt(0, 0, 0);
    camera.updateMatrixWorld();
    return { scene, camera };
}

/** Reference colour for pixel (px, py) of a SIZE×SIZE target (row 0 = bottom, as readPixels returns). */
function referenceAt(px, py, uniforms, shading) {
    const x = ((px + 0.5) / SIZE) * 2 - 1;
    const y = ((py + 0.5) / SIZE) * 2 - 1;
    const r2 = x * x + y * y;
    if (r2 >= 1) return null;
    const z = Math.sqrt(1 - r2);
    return shadeMoonReference({
        normal: [x, y, z],
        worldPosition: [x, y, z],
        cameraPosition: [0, 0, CAMERA_Z],
        uniforms,
        shading
    }).color;
}

/**
 * Compare a float RGBA readback with the reference over pixels well inside the
 * limb (r < 0.95), where tessellation cannot move the surface noticeably.
 */
function compareToReference(pixels, uniforms, shading) {
    let sum = 0;
    let max = 0;
    let count = 0;
    for (let py = 0; py < SIZE; py++) {
        for (let px = 0; px < SIZE; px++) {
            const x = ((px + 0.5) / SIZE) * 2 - 1;
            const y = ((py + 0.5) / SIZE) * 2 - 1;
            if (x * x + y * y > 0.95 * 0.95) continue;
            const ref = referenceAt(px, py, uniforms, shading);
            const i = (py * SIZE + px) * 4;
            for (let c = 0; c < 3; c++) {
                const d = Math.abs(pixels[i + c] - ref[c]);
                sum += d;
                if (d > max) max = d;
            }
            count += 3;
        }
    }
    return { meanAbs: sum / count, maxAbs: max };
}

function compareBuffers(a, b) {
    let sum = 0;
    let max = 0;
    let count = 0;
    for (let py = 0; py < SIZE; py++) {
        for (let px = 0; px < SIZE; px++) {
            const x = ((px + 0.5) / SIZE) * 2 - 1;
            const y = ((py + 0.5) / SIZE) * 2 - 1;
            if (x * x + y * y > 0.95 * 0.95) continue;
            const i = (py * SIZE + px) * 4;
            for (let c = 0; c < 3; c++) {
                const d = Math.abs(a[i + c] - b[i + c]);
                sum += d;
                if (d > max) max = d;
            }
            count += 3;
        }
    }
    return { meanAbs: sum / count, maxAbs: max };
}

/** Draw float readbacks side by side into a visible 2D canvas (sRGB-encoded, clamped). */
function paintStrip(containerId, buffers) {
    const canvas = document.createElement('canvas');
    canvas.width = SIZE * buffers.length;
    canvas.height = SIZE;
    canvas.dataset.strip = containerId;
    const ctx = canvas.getContext('2d');
    const image = ctx.createImageData(canvas.width, SIZE);
    const encode = (v) => {
        const c = Math.min(Math.max(v, 0), 1);
        return Math.round(255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055));
    };
    buffers.forEach((pixels, index) => {
        for (let py = 0; py < SIZE; py++) {
            for (let px = 0; px < SIZE; px++) {
                const src = (py * SIZE + px) * 4;
                const dst = ((SIZE - 1 - py) * canvas.width + index * SIZE + px) * 4;
                image.data[dst] = encode(pixels[src]);
                image.data[dst + 1] = encode(pixels[src + 1]);
                image.data[dst + 2] = encode(pixels[src + 2]);
                image.data[dst + 3] = 255;
            }
        }
    });
    ctx.putImageData(image, 0, 0);
    document.getElementById(containerId).replaceChildren(canvas);
}

/** WebGPU reads back top row first; WebGL bottom row first. Normalise to WebGL's order. */
function flipRows(pixels) {
    const out = new Float32Array(pixels.length);
    const row = SIZE * 4;
    for (let y = 0; y < SIZE; y++) out.set(pixels.subarray(y * row, (y + 1) * row), (SIZE - 1 - y) * row);
    return out;
}

async function renderWebGL(shading) {
    const renderer = new THREE.WebGLRenderer({ antialias: false });
    renderer.setSize(SIZE, SIZE);
    renderer.toneMapping = THREE.NoToneMapping;
    const material = createMoonMaterial({ shading });
    const { scene, camera } = makeScene(material);
    const target = new THREE.WebGLRenderTarget(SIZE, SIZE, { type: THREE.FloatType });
    const buffers = [];
    for (const testCase of MOON_CASES) {
        applyUniforms(material.uniforms, testCase.uniforms);
        renderer.setRenderTarget(target);
        renderer.setClearColor(0x000000, 1);
        renderer.clear();
        renderer.render(scene, camera);
        const pixels = new Float32Array(SIZE * SIZE * 4);
        renderer.readRenderTargetPixels(target, 0, 0, SIZE, SIZE, pixels);
        buffers.push(pixels);
    }
    renderer.setRenderTarget(null);
    renderer.dispose();
    return buffers;
}

async function renderWebGPU(shading) {
    if (!navigator.gpu) return null;
    const [webgpu, tsl] = await Promise.all([import('three/webgpu'), import('three/tsl')]);
    const renderer = new webgpu.WebGPURenderer({ antialias: false });
    await renderer.init();
    if (!renderer.backend.isWebGPUBackend) return null;
    renderer.setSize(SIZE, SIZE);
    renderer.toneMapping = THREE.NoToneMapping;
    const material = buildMoonMaterialWebGPU({ webgpu, tsl }, { shading });
    const { scene, camera } = makeScene(material);
    const target = new THREE.RenderTarget(SIZE, SIZE, { type: THREE.FloatType });
    const buffers = [];
    for (const testCase of MOON_CASES) {
        applyUniforms(material.userData.moonUniforms, testCase.uniforms);
        renderer.setRenderTarget(target);
        renderer.setClearColor(0x000000, 1);
        renderer.clear();
        renderer.render(scene, camera);
        const pixels = await renderer.readRenderTargetPixelsAsync(target, 0, 0, SIZE, SIZE);
        buffers.push(flipRows(new Float32Array(pixels)));
    }
    renderer.setRenderTarget(null);
    renderer.dispose();
    return buffers;
}

async function moon() {
    const webgl = await renderWebGL(NUMERIC_SHADING);
    const webgpu = await renderWebGPU(NUMERIC_SHADING);
    paintStrip('webgl', webgl);
    if (webgpu) paintStrip('webgpu', webgpu);
    return {
        webgpuAvailable: !!webgpu,
        cases: MOON_CASES.map((testCase, i) => ({
            name: testCase.name,
            webglVsReference: compareToReference(webgl[i], testCase.uniforms, NUMERIC_SHADING),
            webgpuVsReference: webgpu ? compareToReference(webgpu[i], testCase.uniforms, NUMERIC_SHADING) : null,
            webglVsWebgpu: webgpu ? compareBuffers(webgl[i], webgpu[i]) : null
        }))
    };
}

/** Grain on: both GPUs run sin() in f32, so they are compared with each other only. */
async function moonGrain() {
    const webgl = await renderWebGL(MOON_SHADING);
    const webgpu = await renderWebGPU(MOON_SHADING);
    if (!webgpu) return null;
    return MOON_CASES.map((testCase, i) => ({ name: testCase.name, ...compareBuffers(webgl[i], webgpu[i]) }));
}

// ---------------------------------------------------------------------------
// Aurora: a unit quad with uv = [0,1]², lifted above the horizon fade, drawn
// additively on black, so each pixel is colour × alpha.
// ---------------------------------------------------------------------------
const AURORA_SEED = 0.37;
const AURORA_TIME = 2.5;

function auroraScene(material) {
    const geometry = new THREE.PlaneGeometry(2, 2);
    geometry.setAttribute('aSeed', new THREE.Float32BufferAttribute(new Array(4).fill(AURORA_SEED), 1));
    const scene = new THREE.Scene();
    const mesh = new THREE.Mesh(geometry, material);
    mesh.position.y = 3; // world y ≥ 2 → horizon fade = 1 with uHorizonRadius = 1
    scene.add(mesh);
    const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 20);
    camera.position.set(0, 3, 5);
    camera.lookAt(0, 3, 0);
    camera.updateMatrixWorld();
    return { scene, camera };
}

function auroraReference(px, py) {
    const k = createJSOps();
    const out = auroraKernel(k, {
        u: (px + 0.5) / SIZE,
        v: (py + 0.5) / SIZE,
        seed: AURORA_SEED,
        uTime: AURORA_TIME,
        uOpacity: 1,
        horizon: 1
    });
    return out.color.map((c) => c * out.alpha);
}

function compareAurora(pixels) {
    let sum = 0;
    let max = 0;
    for (let py = 0; py < SIZE; py++) {
        for (let px = 0; px < SIZE; px++) {
            const ref = auroraReference(px, py);
            const i = (py * SIZE + px) * 4;
            for (let c = 0; c < 3; c++) {
                const d = Math.abs(pixels[i + c] - ref[c]);
                sum += d;
                if (d > max) max = d;
            }
        }
    }
    return { meanAbs: sum / (SIZE * SIZE * 3), maxAbs: max };
}

async function aurora() {
    const setUniforms = (u) => {
        u.uOpacity.value = 1;
        u.uTime.value = AURORA_TIME;
        u.uHorizonRadius.value = 1;
    };
    const gl = new THREE.WebGLRenderer({ antialias: false });
    gl.setSize(SIZE, SIZE);
    const glMaterial = createAuroraMaterial();
    setUniforms(glMaterial.uniforms);
    const glScene = auroraScene(glMaterial);
    const glTarget = new THREE.WebGLRenderTarget(SIZE, SIZE, { type: THREE.FloatType });
    gl.setRenderTarget(glTarget);
    gl.setClearColor(0x000000, 1);
    gl.clear();
    gl.render(glScene.scene, glScene.camera);
    const glPixels = new Float32Array(SIZE * SIZE * 4);
    gl.readRenderTargetPixels(glTarget, 0, 0, SIZE, SIZE, glPixels);
    gl.dispose();

    const [webgpu, tsl] = await Promise.all([import('three/webgpu'), import('three/tsl')]);
    const gpu = new webgpu.WebGPURenderer({ antialias: false });
    await gpu.init();
    gpu.setSize(SIZE, SIZE);
    const gpuMaterial = buildAuroraMaterialWebGPU({ webgpu, tsl });
    setUniforms(gpuMaterial.userData.auroraUniforms);
    const gpuScene = auroraScene(gpuMaterial);
    const gpuTarget = new THREE.RenderTarget(SIZE, SIZE, { type: THREE.FloatType });
    gpu.setRenderTarget(gpuTarget);
    gpu.setClearColor(0x000000, 1);
    gpu.clear();
    gpu.render(gpuScene.scene, gpuScene.camera);
    const gpuPixels = flipRows(new Float32Array(await gpu.readRenderTargetPixelsAsync(gpuTarget, 0, 0, SIZE, SIZE)));
    gpu.dispose();

    return {
        webglVsReference: compareAurora(glPixels),
        webgpuVsReference: compareAurora(gpuPixels),
        webglVsWebgpu: (() => {
            let max = 0;
            for (let i = 0; i < glPixels.length; i += 4) {
                for (let c = 0; c < 3; c++) max = Math.max(max, Math.abs(glPixels[i + c] - gpuPixels[i + c]));
            }
            return { maxAbs: max };
        })()
    };
}

/**
 * Read a vec3/float storage array back as tightly packed floats (WGSL pads
 * vec3 elements to 16 bytes).
 * @param {any} renderer
 * @param {any} storage  instancedArray node
 * @param {number} count
 * @param {number} itemSize
 */
async function readStorage(renderer, storage, count, itemSize) {
    const raw = new Float32Array(await renderer.getArrayBufferAsync(storage.value));
    const stride = raw.length / count;
    const out = new Float32Array(count * itemSize);
    for (let i = 0; i < count; i++) for (let c = 0; c < itemSize; c++) out[i * itemSize + c] = raw[i * stride + c];
    return out;
}

/**
 * @param {Float32Array} a
 * @param {Float32Array} b
 * @param {number} itemSize
 * @param {number} tolerance  Per-component; a particle beyond it counts as diverged.
 */
function compareParticles(a, b, itemSize, tolerance) {
    let diverged = 0;
    let maxAbs = 0;
    const count = a.length / itemSize;
    for (let i = 0; i < count; i++) {
        let worst = 0;
        for (let c = 0; c < itemSize; c++) worst = Math.max(worst, Math.abs(a[i * itemSize + c] - b[i * itemSize + c]));
        if (worst > tolerance) diverged++;
        else maxAbs = Math.max(maxAbs, worst);
    }
    return { count, diverged, divergedFraction: diverged / count, maxAbsAgreeing: maxAbs };
}

const PRECIP_COUNT = 4096;
const PRECIP_SPLASHES = 512;
const PRECIP_STEPS = 240;
const PRECIP_DT = 1 / 60;

/**
 * Run the precipitation kernels on both executors from the same seed and
 * compare state: the TSL compute on WebGPU and the JS loop the WebGL path uses.
 */
async function precipitation() {
    const [webgpu, ex] = await Promise.all([
        import('three/webgpu'),
        import('../../src/effects/precipitation/gpu-executor.js')
    ]);
    const renderer = new webgpu.WebGPURenderer();
    await renderer.init();
    const bounds = precipitationBounds({ minX: -4, maxX: 4 });
    const wind = { windX: 2.5, windZ: -1.5 };
    const results = {};

    // Rain + splashes.
    {
        const gpu = ex.createGpuParticles(PRECIP_COUNT, 0xc0ffee);
        const gpuSplash = ex.createGpuSplashes(PRECIP_SPLASHES, PRECIPITATION_CONFIG.splash.parkedY);
        renderer.compute(gpuSplash.init);
        renderer.compute(ex.buildInitCompute(gpu, 'rain', bounds));
        const step = ex.buildRainStepCompute(
            gpu,
            bounds,
            SUNDIAL_COLLIDER,
            gpuSplash,
            PRECIPITATION_CONFIG.rain.splashLift
        );
        const cpu = createCpuParticles(PRECIP_COUNT, 0xc0ffee);
        initParticlesCPU(cpu, 'rain', bounds);
        const cpuSplash = createCpuSplashes(PRECIP_SPLASHES, PRECIPITATION_CONFIG.splash.parkedY);
        let cpuHits = 0;
        const firstStep = {};
        for (let f = 1; f <= PRECIP_STEPS; f++) {
            gpu.frame.value = f;
            gpu.dt.value = PRECIP_DT;
            gpu.windX.value = wind.windX;
            gpu.windZ.value = wind.windZ;
            gpuSplash.dt.value = PRECIP_DT;
            renderer.compute(step);
            renderer.compute(gpuSplash.step);
            stepRainCPU(cpu, PRECIP_COUNT, { dt: PRECIP_DT, ...wind }, bounds, SUNDIAL_COLLIDER, (i, x, y, z) => {
                const slot = i % PRECIP_SPLASHES;
                cpuSplash.positions[slot * 3] = x;
                cpuSplash.positions[slot * 3 + 1] = y + PRECIPITATION_CONFIG.rain.splashLift;
                cpuSplash.positions[slot * 3 + 2] = z;
                cpuSplash.life[slot] = 1;
                cpuHits++;
            });
            stepSplashCPU(cpuSplash.positions, cpuSplash.life, PRECIP_DT);
            if (f === 1) {
                Object.assign(
                    firstStep,
                    compareParticles(
                        await readStorage(renderer, gpu.positions, PRECIP_COUNT, 3),
                        cpu.positions,
                        3,
                        1e-3
                    )
                );
            }
        }
        const gpuLife = await readStorage(renderer, gpuSplash.life, PRECIP_SPLASHES, 1);
        const live = (/** @type {Float32Array} */ life) => life.reduce((n, l) => n + (l > 0 ? 1 : 0), 0);
        results.rain = {
            firstStep,
            positions: compareParticles(
                await readStorage(renderer, gpu.positions, PRECIP_COUNT, 3),
                cpu.positions,
                3,
                1e-3
            ),
            velocities: compareParticles(
                await readStorage(renderer, gpu.velocities, PRECIP_COUNT, 3),
                cpu.velocities,
                3,
                1e-3
            ),
            splashLife: compareParticles(gpuLife, cpuSplash.life, 1, 1e-3),
            liveSplashes: { gpu: live(gpuLife), cpu: live(cpuSplash.life) },
            cpuHits
        };
    }

    // Snow.
    {
        const gpu = ex.createGpuParticles(PRECIP_COUNT, 0x5eed);
        renderer.compute(ex.buildInitCompute(gpu, 'snow', bounds));
        const step = ex.buildSnowStepCompute(gpu, bounds);
        const cpu = createCpuParticles(PRECIP_COUNT, 0x5eed);
        initParticlesCPU(cpu, 'snow', bounds);
        let time = 0;
        for (let f = 1; f <= PRECIP_STEPS; f++) {
            time += PRECIP_DT;
            gpu.frame.value = f;
            gpu.dt.value = PRECIP_DT;
            gpu.windX.value = wind.windX;
            gpu.windZ.value = wind.windZ;
            gpu.time.value = time;
            renderer.compute(step);
            stepSnowCPU(cpu, PRECIP_COUNT, { dt: PRECIP_DT, ...wind, time }, bounds);
        }
        results.snow = {
            positions: compareParticles(
                await readStorage(renderer, gpu.positions, PRECIP_COUNT, 3),
                cpu.positions,
                3,
                1e-3
            )
        };
    }
    renderer.dispose();
    return results;
}

window.parity = {
    moon,
    precipitation,
    moonGrain,
    aurora,
    size: SIZE,
    // For ad-hoc debugging from the console / page.evaluate.
    modules: async () => ({ THREE, webgpu: await import('three/webgpu'), tsl: await import('three/tsl') })
};
window.parityReady = true;
