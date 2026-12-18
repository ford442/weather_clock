import * as THREE from 'three';
import { createSplashMaterial } from '../webgpu/materials/SplashMaterial.js';
import { PRECIPITATION_CONFIG } from './precipitation/kernels.js';
import { createCpuSplashes, stepSplashCPU } from './precipitation/cpu-executor.js';
import { isNodeRenderer } from './precipitation/layout.js';

/**
 * Rain splashes on the sundial: one pool, one physics (`splashStepKernel`), two
 * executors. On WebGL the pool lives in `Float32Array`s drawn as `Points`; on
 * WebGPU (`initWebGPU()`) it lives in storage buffers that the rain compute
 * writes into directly. Either way a hit by drop `i` claims slot `i mod n`.
 */
export class SplashSystem {
    /**
     * @param {THREE.Object3D} scene
     * @param {import('three/webgpu').WebGPURenderer|null} [renderer]  A node renderer selects the GPU executor.
     * @param {number} [maxParticles]
     */
    constructor(scene, renderer = null, maxParticles = 1000) {
        this.scene = scene;
        this.maxParticles = maxParticles;
        this.backend = isNodeRenderer(renderer) ? 'gpu' : 'cpu';
        /** @type {import('three/webgpu').WebGPURenderer|null} */
        this.renderer = this.backend === 'gpu' ? /** @type {import('three/webgpu').WebGPURenderer} */ (renderer) : null;
        /** Round-robin cursor for `spawnSplash()` callers that have no drop index. */
        this._cursor = 0;
        /** Set by `spawnAt()` so the next `update()` uploads the new splash. */
        this._dirty = false;
        /** @type {any} Points (WebGL) or the instanced ring Mesh (WebGPU). */
        this.mesh = null;
        /** @type {ReturnType<typeof createCpuSplashes>|null} */
        this.cpu = null;
        /** @type {(import('./precipitation/gpu-executor.js').GpuSplashBuffers & {dt: any, init: any, step: any})|null} */
        this.gpu = null;
        /** @type {{value: THREE.Color}|null} */
        this._gpuColor = null;
        /** @type {Promise<void>|null} */
        this._gpuReady = null;

        if (this.backend === 'cpu') {
            this.cpu = createCpuSplashes(maxParticles, PRECIPITATION_CONFIG.splash.parkedY);
            const geometry = new THREE.BufferGeometry();
            geometry.setAttribute('position', new THREE.BufferAttribute(this.cpu.positions, 3));
            geometry.setAttribute('life', new THREE.BufferAttribute(this.cpu.life, 1));
            this.mesh = new THREE.Points(geometry, createSplashMaterial());
            this.mesh.frustumCulled = false;
            this.scene.add(this.mesh);
        }
    }

    /**
     * Build the WebGPU pool (storage buffers, compute, ring material). No-op on
     * the CPU path; safe to call more than once.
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
        this.gpu = ex.createGpuSplashes(this.maxParticles, PRECIPITATION_CONFIG.splash.parkedY);
        const { mesh, color } = ex.buildSplashMesh(this.gpu);
        this._gpuColor = color;
        this.mesh = mesh;
        this.scene.add(mesh);
        renderer.compute(this.gpu.init);
    }

    /**
     * Start a splash in `slot` (CPU path; the GPU rain kernel writes its own).
     * @param {number} slot
     * @param {number} x
     * @param {number} y  Already lifted off the surface.
     * @param {number} z
     */
    spawnAt(slot, x, y, z) {
        const cpu = this.cpu;
        if (!cpu || !this.mesh) return;
        const i = slot % this.maxParticles;
        cpu.positions[i * 3] = x;
        cpu.positions[i * 3 + 1] = y;
        cpu.positions[i * 3 + 2] = z;
        cpu.life[i] = 1;
        this._dirty = true;
    }

    /**
     * Start a splash at a surface point (callers without a drop index).
     * @param {THREE.Vector3} pos  The surface hit; lifted by `splashLift` here.
     */
    spawnSplash(pos) {
        this.spawnAt(this._cursor, pos.x, pos.y + PRECIPITATION_CONFIG.rain.splashLift, pos.z);
        this._cursor = (this._cursor + 1) % this.maxParticles;
    }

    /**
     * @param {THREE.Color|null|undefined} [lightColor]
     * @param {number} [delta] seconds
     */
    update(lightColor, delta = 1 / 60) {
        if (!this.mesh) return;
        if (this.gpu) {
            if (lightColor) /** @type {{value: THREE.Color}} */ (this._gpuColor).value.copy(lightColor);
            this.gpu.dt.value = delta;
            /** @type {import('three/webgpu').WebGPURenderer} */ (this.renderer).compute(this.gpu.step);
            return;
        }
        const cpu = this.cpu;
        if (!cpu) return;
        if (lightColor) this.mesh.material.uniforms.uColor.value.copy(lightColor);
        const changed = stepSplashCPU(cpu.positions, cpu.life, delta);
        if (changed || this._dirty) {
            this.mesh.geometry.attributes.life.needsUpdate = true;
            this.mesh.geometry.attributes.position.needsUpdate = true;
        }
        this._dirty = false;
    }

    /** @param {boolean} visible */
    setVisible(visible) {
        if (this.mesh) this.mesh.visible = visible;
    }

    dispose() {
        if (!this.mesh) return;
        this.scene.remove(this.mesh);
        this.mesh.geometry?.dispose?.();
        this.mesh.material?.dispose?.();
        this.mesh = null;
        this.cpu = null;
        this.gpu = null;
    }
}
