/**
 * Runs the precipitation kernels (`kernels.js`) as TSL compute on the WebGPU
 * backend: storage buffers instead of `Float32Array`s, one compute dispatch per
 * step instead of a loop. Same kernels as `cpu-executor.js`; only the executor
 * differs. Also builds the WebGPU draw materials (billboards / splash rings).
 *
 * Imported dynamically by the particle classes' `initWebGPU()`, so `three/webgpu`
 * never reaches the WebGL boot bundle.
 */
import * as THREE from 'three';
import { MeshBasicNodeMaterial } from 'three/webgpu';
import * as tsl from 'three/tsl';
import { createTSLOps } from '../../webgpu/kernel-ops.js';
import { rainInitKernel, rainStepKernel, snowInitKernel, snowStepKernel, splashStepKernel } from './kernels.js';

const { Fn, If, billboarding, instanceIndex, instancedArray, positionGeometry, uint, uniform, uv, vec2, vec3 } = tsl;
const k = createTSLOps(tsl);

/**
 * @typedef {Object} GpuParticles
 * @property {any} positions  instancedArray(count, 'vec3')
 * @property {any} velocities  instancedArray(count, 'vec3')
 * @property {number} count
 * @property {number} seed
 * @property {any} frame  uint uniform, advanced once per step.
 * @property {any} dt
 * @property {any} windX
 * @property {any} windZ
 * @property {any} time  float uniform (snow swirl phase).
 */

/**
 * @param {number} count
 * @param {number} seed
 * @returns {GpuParticles}
 */
export function createGpuParticles(count, seed) {
    return {
        positions: instancedArray(count, 'vec3'),
        velocities: instancedArray(count, 'vec3'),
        count,
        seed: seed >>> 0,
        frame: uniform(0, 'uint'),
        dt: uniform(0.016),
        windX: uniform(0),
        windZ: uniform(0),
        time: uniform(0)
    };
}

/**
 * Read a particle into locals first, so every later expression sees the
 * pre-step values even after the buffers are written.
 * @param {GpuParticles} store
 */
function readState(store) {
    const p = store.positions.element(instanceIndex);
    const v = store.velocities.element(instanceIndex);
    return {
        p,
        v,
        state: {
            px: p.x.toVar(),
            py: p.y.toVar(),
            pz: p.z.toVar(),
            vx: v.x.toVar(),
            vy: v.y.toVar(),
            vz: v.z.toVar()
        }
    };
}

/**
 * @param {any} p
 * @param {any} v
 * @param {import('./kernels.js').ParticleState} out
 */
function writeState(p, v, out) {
    p.assign(vec3(out.px, out.py, out.pz));
    v.assign(vec3(out.vx, out.vy, out.vz));
}

/**
 * @param {GpuParticles} store
 * @param {'rain'|'snow'} kind
 * @param {import('./kernels.js').PrecipitationBounds} bounds
 */
export function buildInitCompute(store, kind, bounds) {
    const kernel = kind === 'rain' ? rainInitKernel : snowInitKernel;
    return Fn(() => {
        const p = store.positions.element(instanceIndex);
        const v = store.velocities.element(instanceIndex);
        const out = kernel(k, { index: instanceIndex, seed: uint(store.seed), frame: 0 }, bounds);
        writeState(p, v, out);
    })().compute(store.count);
}

/**
 * @typedef {Object} GpuSplashBuffers
 * @property {any} positions  instancedArray(n, 'vec3')
 * @property {any} life  instancedArray(n, 'float')
 * @property {number} count
 */

/**
 * @param {GpuParticles} store
 * @param {import('./kernels.js').PrecipitationBounds} bounds
 * @param {import('./kernels.js').SundialCollider} collider
 * @param {GpuSplashBuffers|null} splash  Dial hits write a splash into slot `index mod n`.
 * @param {number} splashLift
 */
export function buildRainStepCompute(store, bounds, collider, splash, splashLift) {
    return Fn(() => {
        const { p, v, state } = readState(store);
        const ids = { index: instanceIndex, seed: uint(store.seed), frame: store.frame };
        const out = rainStepKernel(
            k,
            { state, ids, dt: store.dt, windX: store.windX, windZ: store.windZ },
            bounds,
            collider
        );
        // Materialise what the splash branch needs before branching (see kernel-ops' select note).
        const splashHit = out.splash.toVar();
        const hitX = out.hitX.toVar();
        const hitZ = out.hitZ.toVar();
        const surfaceY = /** @type {any} */ (out.surfaceY).toVar();
        writeState(p, v, out);
        if (splash) {
            If(splashHit, () => {
                const slot = instanceIndex.mod(uint(splash.count));
                splash.positions.element(slot).assign(vec3(hitX, surfaceY.add(splashLift), hitZ));
                splash.life.element(slot).assign(1);
            });
        }
    })()
        .compute(store.count)
        .setName('Weather Clock Rain');
}

/**
 * @param {GpuParticles} store
 * @param {import('./kernels.js').PrecipitationBounds} bounds
 */
export function buildSnowStepCompute(store, bounds) {
    return Fn(() => {
        const { p, v, state } = readState(store);
        const ids = { index: instanceIndex, seed: uint(store.seed), frame: store.frame };
        const out = snowStepKernel(
            k,
            { state, ids, dt: store.dt, windX: store.windX, windZ: store.windZ, time: store.time },
            bounds
        );
        writeState(p, v, out);
    })()
        .compute(store.count)
        .setName('Weather Clock Snow');
}

/**
 * @param {number} count
 * @param {number} parkedY
 * @returns {GpuSplashBuffers & {dt: any, init: any, step: any}}
 */
export function createGpuSplashes(count, parkedY) {
    const positions = instancedArray(count, 'vec3');
    const life = instancedArray(count, 'float');
    const dt = uniform(0.016);
    const init = Fn(() => {
        positions.element(instanceIndex).assign(vec3(0, parkedY, 0));
        life.element(instanceIndex).assign(0);
    })().compute(count);
    const step = Fn(() => {
        const position = positions.element(instanceIndex);
        const lifeNode = life.element(instanceIndex);
        const current = lifeNode.toVar();
        const py = position.y.toVar();
        const out = splashStepKernel(k, { life: current, py, dt });
        lifeNode.assign(out.life);
        position.y.assign(out.py);
    })()
        .compute(count)
        .setName('Weather Clock Splashes');
    return { positions, life, count, dt, init, step };
}

// ---------------------------------------------------------------------------
// Draw materials (WebGPU only; the WebGL path draws the CPU buffers directly).
// ---------------------------------------------------------------------------

/**
 * Rain streaks: camera-facing (about Y) quads at each drop.
 * @param {GpuParticles} store
 */
export function buildRainMesh(store) {
    const opacity = uniform(0);
    const color = uniform(new THREE.Color(0x88ccff));
    const material = new MeshBasicNodeMaterial({ transparent: true, depthWrite: false, side: THREE.DoubleSide });
    material.vertexNode = billboarding({ position: store.positions.toAttribute() });
    material.colorNode = color;
    material.opacityNode = uv().distance(vec2(0.5, 0)).oneMinus().mul(2).clamp().mul(opacity);
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(0.035, 0.8), material);
    mesh.count = 0;
    mesh.frustumCulled = false;
    return { mesh, opacity, color };
}

/**
 * Snowflakes: soft round billboards.
 * @param {GpuParticles} store
 */
export function buildSnowMesh(store) {
    const opacity = uniform(0);
    const color = uniform(new THREE.Color(0xffffff));
    const material = new MeshBasicNodeMaterial({ transparent: true, depthWrite: false, side: THREE.DoubleSide });
    material.vertexNode = billboarding({ position: store.positions.toAttribute() });
    material.colorNode = color;
    material.opacityNode = uv().sub(vec2(0.5)).length().oneMinus().mul(1.8).clamp().mul(opacity);
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(0.12, 0.12), material);
    mesh.count = 0;
    mesh.frustumCulled = false;
    return { mesh, opacity, color };
}

/**
 * Splashes: flat expanding rings on the surface that was hit.
 * @param {GpuSplashBuffers} splashes
 */
export function buildSplashMesh(splashes) {
    const color = uniform(new THREE.Color(0xffffff));
    const lifeNode = splashes.life.element(instanceIndex);
    const ring = uv().sub(vec2(0.5)).length().sub(lifeNode.mul(0.45)).abs().oneMinus().pow(16);
    const material = new MeshBasicNodeMaterial({ transparent: true, depthWrite: false, side: THREE.DoubleSide });
    material.positionNode = positionGeometry.add(splashes.positions.toAttribute());
    material.colorNode = color;
    material.opacityNode = ring.mul(lifeNode);
    const geometry = new THREE.PlaneGeometry(0.8, 0.8);
    geometry.rotateX(-Math.PI / 2);
    const mesh = new THREE.Mesh(geometry, material);
    mesh.count = splashes.count;
    mesh.frustumCulled = false;
    return { mesh, color };
}
