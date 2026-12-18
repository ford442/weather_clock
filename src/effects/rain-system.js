import * as THREE from 'three';
import { createRainMaterial } from '../webgpu/materials/RainMaterial.js';
import { ParticleSystemBase } from './particle-base.js';
import { SCENE_LAYOUT } from '../scene-layout.js';
import { PRECIPITATION_CONFIG, activeParticleCount, windVelocity } from './precipitation/kernels.js';
import { createCpuParticles, initParticlesCPU, stepRainCPU } from './precipitation/cpu-executor.js';
import { SUNDIAL_COLLIDER, isNodeRenderer, precipitationBounds, precipitationSeed } from './precipitation/layout.js';

const RAIN = PRECIPITATION_CONFIG.rain;

/**
 * Rain for one temporal zone. One class, one physics (`rainStepKernel` in
 * `precipitation/kernels.js`), two executors:
 *
 * - **WebGL** (`renderer` absent or a `WebGLRenderer`): the kernel runs on the
 *   CPU over `Float32Array`s and each drop is drawn as a `LineSegments` streak
 *   `velocity × streakSeconds` long.
 * - **WebGPU** (a `WebGPURenderer`): `initWebGPU()` builds the same kernel as TSL
 *   compute over storage buffers and draws billboards; nothing is stepped on the
 *   CPU.
 *
 * The sundial is an analytic collider on both; a drop crossing it starts a
 * splash in the attached `SplashSystem`.
 */
export class RainSystem extends ParticleSystemBase {
    /**
     * @param {THREE.Object3D} scene
     * @param {import('../scene-layout.js').SceneZoneBounds|null|undefined} [zone]
     * @param {number} [maxParticles]
     * @param {import('three/webgpu').WebGPURenderer|null} [renderer]  A node renderer selects the GPU executor.
     */
    constructor(scene, zone, maxParticles = 1500, renderer = null) {
        super(scene);
        this.currentIntensity = 0;
        this.activeCount = 0;
        this.maxParticles = maxParticles;
        this.zone = zone || SCENE_LAYOUT.zones.current;
        this.volume = SCENE_LAYOUT.volume;
        this.bounds = precipitationBounds(this.zone);
        this.seed = precipitationSeed(this.zone, 'rain');
        this.backend = isNodeRenderer(renderer) ? 'gpu' : 'cpu';
        /** @type {import('three/webgpu').WebGPURenderer|null} */
        this.renderer = this.backend === 'gpu' ? /** @type {import('three/webgpu').WebGPURenderer} */ (renderer) : null;
        /** @type {import('./splash-system.js').SplashSystem|null} */
        this.splashSystem = null;
        /** @type {import('./precipitation/cpu-executor.js').CpuParticles|null} */
        this.cpu = null;
        /** @type {{store: import('./precipitation/gpu-executor.js').GpuParticles, step: any, opacity: {value: number}, color: {value: THREE.Color}, frame: number}|null} */
        this.gpu = null;
        /** @type {Promise<void>|null} */
        this._gpuReady = null;

        if (this.backend === 'cpu') {
            this.cpu = createCpuParticles(maxParticles, this.seed);
            initParticlesCPU(this.cpu, 'rain', this.bounds);
            const geometry = new THREE.BufferGeometry();
            geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(maxParticles * 6), 3));
            // `mesh` stays `any` (ParticleSystemBase): a LineSegments/Points here, an instanced Mesh on WebGPU.
            this.mesh = new THREE.LineSegments(geometry, createRainMaterial());
            this.mesh.frustumCulled = false;
            this._writeStreaks(maxParticles);
            this.scene.add(this.mesh);
        }
    }

    /** @param {import('./splash-system.js').SplashSystem|null} system */
    setSplashSystem(system) {
        this.splashSystem = system;
    }

    /**
     * Build the TSL compute + billboards. No-op on the CPU path; safe to call
     * more than once. Waits for the splash pool, whose buffers the kernel writes.
     * @returns {Promise<void>}
     */
    initWebGPU() {
        if (this.backend !== 'gpu') return Promise.resolve();
        this._gpuReady ??= this._initGpu();
        return this._gpuReady;
    }

    async _initGpu() {
        const renderer = /** @type {import('three/webgpu').WebGPURenderer} */ (this.renderer);
        const ex = await import('./precipitation/gpu-executor.js');
        const splash = this.splashSystem;
        if (splash) await splash.initWebGPU();
        const store = ex.createGpuParticles(this.maxParticles, this.seed);
        const step = ex.buildRainStepCompute(
            store,
            this.bounds,
            SUNDIAL_COLLIDER,
            splash?.gpu ?? null,
            RAIN.splashLift
        );
        const { mesh, opacity, color } = ex.buildRainMesh(store);
        this.gpu = { store, step, opacity, color, frame: 0 };
        this.mesh = mesh;
        this.scene.add(mesh);
        renderer.compute(ex.buildInitCompute(store, 'rain', this.bounds));
    }

    /**
     * Lay the CPU drops out as streaks: tail at `p - v·streakSeconds`, head at `p`.
     * @param {number} count
     */
    _writeStreaks(count) {
        const cpu = this.cpu;
        if (!cpu || !this.mesh) return;
        const p = cpu.positions;
        const v = cpu.velocities;
        const out = /** @type {Float32Array} */ (this.mesh.geometry.attributes.position.array);
        const s = RAIN.streakSeconds;
        for (let i = 0; i < count; i++) {
            const i3 = i * 3;
            const i6 = i * 6;
            out[i6] = p[i3] - v[i3] * s;
            out[i6 + 1] = p[i3 + 1] - v[i3 + 1] * s;
            out[i6 + 2] = p[i3 + 2] - v[i3 + 2] * s;
            out[i6 + 3] = p[i3];
            out[i6 + 4] = p[i3 + 1];
            out[i6 + 5] = p[i3 + 2];
        }
        this.mesh.geometry.attributes.position.needsUpdate = true;
    }

    /**
     * @param {number} delta seconds
     * @param {number} windSpeed km/h
     * @param {number} windDir degrees the wind is coming from
     * @param {number} intensity
     * @param {unknown} _raycaster  Unused: collision is analytic (`SUNDIAL_COLLIDER`).
     * @param {unknown} _sundialGroup  Unused, likewise.
     * @param {((pos: THREE.Vector3) => void)|null|undefined} spawnSplashCallback
     *     CPU path without an attached `SplashSystem`: called with each dial hit.
     * @param {THREE.Color|null|undefined} [lightColor]
     */
    update(delta, windSpeed, windDir, intensity, _raycaster, _sundialGroup, spawnSplashCallback, lightColor) {
        if (!this.mesh) return;
        if (lightColor) {
            if (this.gpu) this.gpu.color.value.copy(lightColor);
            else this.mesh.material.uniforms.uColor.value.copy(lightColor);
        }

        // Smooth intensity transition (~5 s).
        this.currentIntensity += (intensity - this.currentIntensity) * Math.min(1, delta);
        const activeCount = activeParticleCount(this.currentIntensity, this.maxParticles);
        const targetOpacity = activeCount
            ? Math.min(RAIN.maxOpacity, RAIN.opacityBase + this.currentIntensity * RAIN.opacityGain)
            : 0;
        const opacity = this.updateOpacity(delta, targetOpacity);
        this.activeCount = activeCount;
        if (this.gpu) this.gpu.opacity.value = opacity;
        else this.mesh.material.uniforms.uOpacity.value = opacity;

        if (opacity <= 0.01 || activeCount === 0) {
            this.mesh.visible = false;
            return;
        }
        this.mesh.visible = true;

        const wind = windVelocity(windSpeed, windDir, RAIN.windGain);
        const gpu = this.gpu;
        if (gpu) {
            const { store } = gpu;
            gpu.frame = (gpu.frame + 1) >>> 0;
            store.frame.value = gpu.frame;
            store.dt.value = delta;
            store.windX.value = wind.x;
            store.windZ.value = wind.z;
            this.mesh.count = activeCount;
            /** @type {import('three/webgpu').WebGPURenderer} */ (this.renderer).compute(gpu.step);
            return;
        }

        const cpu = this.cpu;
        if (!cpu) return;
        const splash = this.splashSystem;
        /** @type {((i: number, x: number, y: number, z: number) => void)|null} */
        let onSplash = null;
        if (splash) {
            onSplash = (i, x, y, z) => splash.spawnAt(i, x, y + RAIN.splashLift, z);
        } else if (spawnSplashCallback) {
            onSplash = (_i, x, y, z) => spawnSplashCallback(new THREE.Vector3(x, y, z));
        }
        stepRainCPU(
            cpu,
            activeCount,
            { dt: delta, windX: wind.x, windZ: wind.z },
            this.bounds,
            SUNDIAL_COLLIDER,
            onSplash
        );
        this._writeStreaks(activeCount);
        this.mesh.geometry.setDrawRange(0, activeCount * 2);
    }

    dispose() {
        super.dispose();
        this.cpu = null;
        this.gpu = null;
    }
}
