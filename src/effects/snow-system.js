import * as THREE from 'three';
import { ResourceManager } from './cloud-resources.js';
import { ParticleSystemBase } from './particle-base.js';
import { SCENE_LAYOUT } from '../scene-layout.js';
import { PRECIPITATION_CONFIG, activeParticleCount, windVelocity } from './precipitation/kernels.js';
import { createCpuParticles, initParticlesCPU, stepSnowCPU } from './precipitation/cpu-executor.js';
import { isNodeRenderer, precipitationBounds, precipitationSeed } from './precipitation/layout.js';

const SNOW = PRECIPITATION_CONFIG.snow;

/**
 * Snow for one temporal zone: one physics (`snowStepKernel`), run on the CPU
 * into a `Points` buffer on WebGL, or as TSL compute drawing billboards on
 * WebGPU (`initWebGPU()`). See `RainSystem` for the split.
 *
 * The swirl is phased by the system's own clock (summed, clamped steps), not
 * the wall clock, so photos and time-lapse frames replay it.
 */
export class SnowSystem extends ParticleSystemBase {
    /**
     * @param {THREE.Object3D} scene
     * @param {import('../scene-layout.js').SceneZoneBounds|null|undefined} [zone]
     * @param {number} [maxParticles]
     * @param {import('three/webgpu').WebGPURenderer|null} [renderer]  A node renderer selects the GPU executor.
     */
    constructor(scene, zone, maxParticles = 1000, renderer = null) {
        super(scene);
        this.currentIntensity = 0;
        this.activeCount = 0;
        this.maxParticles = maxParticles;
        this.zone = zone || SCENE_LAYOUT.zones.current;
        this.volume = SCENE_LAYOUT.volume;
        this.bounds = precipitationBounds(this.zone);
        this.seed = precipitationSeed(this.zone, 'snow');
        this.backend = isNodeRenderer(renderer) ? 'gpu' : 'cpu';
        /** @type {import('three/webgpu').WebGPURenderer|null} */
        this.renderer = this.backend === 'gpu' ? /** @type {import('three/webgpu').WebGPURenderer} */ (renderer) : null;
        /** Seconds of simulated swirl. */
        this.time = 0;
        /** @type {import('./precipitation/cpu-executor.js').CpuParticles|null} */
        this.cpu = null;
        /** @type {{store: import('./precipitation/gpu-executor.js').GpuParticles, step: any, opacity: {value: number}, color: {value: THREE.Color}, frame: number}|null} */
        this.gpu = null;
        /** @type {Promise<void>|null} */
        this._gpuReady = null;

        if (this.backend === 'cpu') {
            this.cpu = createCpuParticles(maxParticles, this.seed);
            initParticlesCPU(this.cpu, 'snow', this.bounds);
            const geometry = new THREE.BufferGeometry();
            // The kernel's position buffer is the draw buffer: no copy.
            geometry.setAttribute('position', new THREE.BufferAttribute(this.cpu.positions, 3));
            const material = new THREE.PointsMaterial({
                color: 0xffffff,
                size: 0.15,
                transparent: true,
                opacity: 0.0,
                map: ResourceManager.getCloudTexture(),
                depthWrite: false
            });
            // `mesh` stays `any` (ParticleSystemBase): a LineSegments/Points here, an instanced Mesh on WebGPU.
            this.mesh = new THREE.Points(geometry, material);
            this.mesh.frustumCulled = false;
            this.scene.add(this.mesh);
        }
    }

    /**
     * Build the TSL compute + billboards. No-op on the CPU path; safe to call
     * more than once.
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
        const store = ex.createGpuParticles(this.maxParticles, this.seed);
        const step = ex.buildSnowStepCompute(store, this.bounds);
        const { mesh, opacity, color } = ex.buildSnowMesh(store);
        this.gpu = { store, step, opacity, color, frame: 0 };
        this.mesh = mesh;
        this.scene.add(mesh);
        renderer.compute(ex.buildInitCompute(store, 'snow', this.bounds));
    }

    /**
     * @param {number} delta seconds
     * @param {number} windSpeed km/h
     * @param {number} windDir degrees the wind is coming from
     * @param {number} intensity
     * @param {THREE.Color|null|undefined} [lightColor]
     */
    update(delta, windSpeed, windDir, intensity, lightColor) {
        if (!this.mesh) return;
        if (lightColor) {
            if (this.gpu) this.gpu.color.value.copy(lightColor);
            else this.mesh.material.color.copy(lightColor);
        }

        this.currentIntensity += (intensity - this.currentIntensity) * Math.min(1, delta);
        const activeCount = activeParticleCount(this.currentIntensity, this.maxParticles);
        const targetOpacity = activeCount
            ? Math.min(SNOW.maxOpacity, SNOW.opacityBase + this.currentIntensity * SNOW.opacityGain)
            : 0;
        const opacity = this.updateOpacity(delta, targetOpacity);
        this.activeCount = activeCount;
        if (this.gpu) this.gpu.opacity.value = opacity;
        else this.mesh.material.opacity = opacity;

        if (opacity <= 0.01 || activeCount === 0) {
            this.mesh.visible = false;
            return;
        }
        this.mesh.visible = true;

        this.time += Math.min(delta, PRECIPITATION_CONFIG.maxStep);
        const wind = windVelocity(windSpeed, windDir, SNOW.windGain);
        const gpu = this.gpu;
        if (gpu) {
            const { store } = gpu;
            gpu.frame = (gpu.frame + 1) >>> 0;
            store.frame.value = gpu.frame;
            store.dt.value = delta;
            store.windX.value = wind.x;
            store.windZ.value = wind.z;
            store.time.value = this.time;
            this.mesh.count = activeCount;
            /** @type {import('three/webgpu').WebGPURenderer} */ (this.renderer).compute(gpu.step);
            return;
        }

        const cpu = this.cpu;
        if (!cpu) return;
        stepSnowCPU(cpu, activeCount, { dt: delta, windX: wind.x, windZ: wind.z, time: this.time }, this.bounds);
        this.mesh.geometry.setDrawRange(0, activeCount);
        this.mesh.geometry.attributes.position.needsUpdate = true;
    }

    dispose() {
        super.dispose();
        this.cpu = null;
        this.gpu = null;
    }
}
