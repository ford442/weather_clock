import * as THREE from 'three';
import { createRainMaterial } from '../webgpu/materials/RainMaterial.js';
import { SUNDIAL_DIMENSIONS } from '../sundial.js';
import { getNativeRuntime } from '../native/native-runtime.js';
import { ParticleSystemBase } from './particle-base.js';
import { SCENE_LAYOUT } from '../scene-layout.js';

/**
 * CPU/WebGL rain: native-kernel particle stepping into a `LineSegments` buffer.
 *
 * WebGL only. Under WebGPU the factory in `src/scene-objects.js` substitutes
 * `GPURainSystem` (TSL compute) and this class is never constructed, so it
 * intentionally has no `initWebGPU()`. See `docs/WEBGPU_ARCHITECTURE.md`.
 */
export class RainSystem extends ParticleSystemBase {
    /**
     * @param {THREE.Scene} scene
     * @param {import('../scene-layout.js').SceneZoneBounds|null|undefined} [zone]
     * @param {number} [maxParticles]
     */
    constructor(scene, zone, maxParticles = 1500) {
        super(scene);
        this.currentIntensity = 0;
        this.activeCount = 0;
        this.maxParticles = maxParticles;
        this.zone = zone || SCENE_LAYOUT.zones.current;
        this.volume = SCENE_LAYOUT.volume;

        this.nativeRuntime = getNativeRuntime();
        /** @type {{backend: string, positions: Float32Array, velocities: Float32Array, offsets: Float32Array, disposed: boolean, dispose(): void}|null} */
        this.nativeBuffers = this.nativeRuntime.allocateParticleBuffers(maxParticles, 6);
        const geometry = new THREE.BufferGeometry();
        const positions = this.nativeBuffers.positions;
        const velocities = this.nativeBuffers.velocities;
        const states = new Int8Array(maxParticles);

        geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));

        const material = createRainMaterial();

        /** @type {THREE.LineSegments<THREE.BufferGeometry, THREE.ShaderMaterial>} */
        this.mesh = new THREE.LineSegments(geometry, material);
        this.scene.add(this.mesh);

        this.velocities = velocities;
        this.states = states;

        for (let i = 0; i < maxParticles; i++) {
            this.resetParticle(i, true);
        }
        this.mesh.visible = true;
    }

    setSplashSystem() {}

    /**
     * @param {number} i
     * @param {boolean} [randomY]
     */
    resetParticle(i, randomY = false) {
        const i3 = i * 3;
        const i6 = i * 6;
        const positions = this.mesh.geometry.attributes.position.array;

        const x = this.zone.minX + Math.random() * (this.zone.maxX - this.zone.minX);
        const { minY, maxY, resetY, minZ, maxZ } = this.volume;
        const y = randomY ? minY + Math.random() * (maxY - minY) : resetY + Math.random() * (maxY - resetY);
        const z = minZ + Math.random() * (maxZ - minZ);

        this.velocities[i3] = 0;
        this.velocities[i3 + 1] = -0.2 - Math.random() * 0.1;
        this.velocities[i3 + 2] = 0;

        positions[i6] = x;
        positions[i6 + 1] = y + 0.5;
        positions[i6 + 2] = z;
        positions[i6 + 3] = x;
        positions[i6 + 4] = y;
        positions[i6 + 5] = z;

        this.states[i] = 0;
    }

    /**
     * @param {number} delta seconds
     * @param {number} windSpeed
     * @param {number} windDir degrees the wind is coming from
     * @param {number} intensity
     * @param {THREE.Raycaster|null|undefined} raycaster unused (analytic collision); kept for call-site compatibility
     * @param {THREE.Object3D|null|undefined} sundialGroup
     * @param {((pos: THREE.Vector3) => void)|null|undefined} spawnSplashCallback
     * @param {THREE.Color|null|undefined} [lightColor]
     */
    update(delta, windSpeed, windDir, intensity, raycaster, sundialGroup, spawnSplashCallback, lightColor) {
        if (lightColor) {
            this.mesh.material.uniforms.uColor.value.copy(lightColor);
        }

        // Smooth intensity transition (approx 5s)
        const smoothFactor = Math.min(1.0, delta * 1.0);
        this.currentIntensity += (intensity - this.currentIntensity) * smoothFactor;

        let targetOp = 0;
        let activeCount = 0;

        if (this.currentIntensity > 0.01) {
            targetOp = Math.min(0.9, 0.3 + this.currentIntensity * 0.2);
            activeCount = Math.min(this.maxParticles, Math.floor(this.currentIntensity * 1000));
            if (activeCount < 50) activeCount = 50;
            if (activeCount > this.maxParticles) activeCount = this.maxParticles;
        }

        const opacity = this.updateOpacity(delta, targetOp);
        this.activeCount = activeCount;
        this.mesh.material.uniforms.uOpacity.value = opacity;

        if (opacity <= 0.01) {
            this.mesh.visible = false;
            return;
        }
        this.mesh.visible = true;

        this.mesh.geometry.setDrawRange(0, activeCount * 2);

        const positions = this.mesh.geometry.attributes.position.array;
        const rad = ((90 - windDir) * Math.PI) / 180;
        const speedScale = 0.005;
        const targetWindX = Math.cos(rad) * windSpeed * speedScale;
        const targetWindZ = -Math.sin(rad) * windSpeed * speedScale;

        // Only null after dispose(); nothing to step then.
        const buffers = this.nativeBuffers;
        if (!buffers) return;
        this.nativeRuntime.stepParticles(buffers, activeCount, targetWindX, targetWindZ, delta, {
            mode: 1,
            minX: this.zone.minX,
            maxX: this.zone.maxX,
            minZ: this.volume.minZ,
            maxZ: this.volume.maxZ
        });

        for (let i = 0; i < activeCount; i++) {
            const i6 = i * 6;

            if (this.states[i] === 0) {
                const headY = positions[i6 + 4];
                if (headY > -1 && headY < 4) {
                    if (sundialGroup) {
                        const headX = positions[i6 + 3];
                        const headZ = positions[i6 + 5];
                        const distSq = headX * headX + headZ * headZ;

                        // Max radius check (squared)
                        // Base radius bottom is 3.2. Let's add slight margin.
                        const maxR = SUNDIAL_DIMENSIONS.base.radiusBottom + 0.1;
                        if (distSq < maxR * maxR) {
                            const dist = Math.sqrt(distSq);
                            let surfaceY = -100;

                            const faceTop = SUNDIAL_DIMENSIONS.face.y + SUNDIAL_DIMENSIONS.face.height / 2;
                            const baseTop = SUNDIAL_DIMENSIONS.base.y + SUNDIAL_DIMENSIONS.base.height / 2;
                            const baseBottom = SUNDIAL_DIMENSIONS.base.y - SUNDIAL_DIMENSIONS.base.height / 2;

                            if (dist < SUNDIAL_DIMENSIONS.face.radius) {
                                surfaceY = faceTop; // Hit Clock Face
                            } else if (dist < SUNDIAL_DIMENSIONS.base.radiusTop) {
                                surfaceY = baseTop; // Hit Base Top
                            } else if (dist < maxR) {
                                // Hit Base Slope
                                const r1 = SUNDIAL_DIMENSIONS.base.radiusTop;
                                const r2 = SUNDIAL_DIMENSIONS.base.radiusBottom;
                                // Aether Architect: Allow margin hits by clamping
                                const effectiveDist = Math.min(dist, r2);
                                const factor = (effectiveDist - r1) / (r2 - r1);
                                surfaceY = baseTop - factor * (baseTop - baseBottom);
                            }

                            if (surfaceY > -99 && headY < surfaceY) {
                                if (spawnSplashCallback) spawnSplashCallback(new THREE.Vector3(headX, surfaceY, headZ));
                                this.resetParticle(i);
                                continue;
                            }
                        }
                    }
                }

                if (headY < this.volume.minY) this.resetParticle(i);
            }
        }
        this.mesh.geometry.attributes.position.needsUpdate = true;
    }

    dispose() {
        super.dispose();
        this.nativeBuffers?.dispose?.();
        this.nativeBuffers = null;
    }
}
