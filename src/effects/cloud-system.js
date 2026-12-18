import * as THREE from 'three';
import { ResourceManager } from './cloud-resources.js';
import { cloudShaderInjection } from '../shaders.js';
import {
    createCloudMaterial,
    createCloudMaterialWebGPU,
    syncCloudNodeUniforms
} from '../webgpu/materials/CloudMaterial.js';
import { ParticleSystemBase } from './particle-base.js';
import { SCENE_LAYOUT } from '../scene-layout.js';

/**
 * World units a cloud may drift beyond its zone before wrapping, for cross-zone
 * continuity. The volumetric field blends its zones over the same width.
 */
export const CLOUD_ZONE_OVERLAP = SCENE_LAYOUT.clouds.zoneOverlap;

/**
 * @typedef {{x: number, y: number, z: number, scale: number, rotation: number, rotSpeed: number, colorT: number}} CloudPuff
 * @typedef {{x: number, y: number, z: number, scale: number, indices: number[], puffs: CloudPuff[], floatOffset: number}} CloudInstance
 */

export class CloudSystem extends ParticleSystemBase {
    /**
     * @param {THREE.Scene} scene
     * @param {THREE.Camera} camera
     * @param {import('../scene-layout.js').SceneZoneBounds|null|undefined} zone  Defaults to the whole scene span.
     * @param {number} [maxClouds]
     * @param {string} [cloudType]  'cumulus' | 'stratus' | 'cirrus'
     */
    constructor(scene, camera, zone, maxClouds = 12, cloudType = 'cumulus') {
        super(scene);
        this.currentCloudCover = 0;
        this.camera = camera;
        this.maxClouds = maxClouds;
        this.cloudType = cloudType;
        this.zone = zone || SCENE_LAYOUT.sceneSpan;
        // Clouds are allowed to hang past their zone's hard edges so the three zones
        // read as one continuous sky instead of three cut-off blocks. Particles still
        // wrap on the zone bounds; only the cloud field overlaps.
        this.zoneOverlap = CLOUD_ZONE_OVERLAP;
        this.spawnMinX = this.zone.minX - this.zoneOverlap;
        this.spawnMaxX = this.zone.maxX + this.zoneOverlap;
        /**
         * Narrative drift/tint for this zone, set by WeatherEffects each frame.
         * @type {{drift: number, tint: [number, number, number]}}
         */
        this.narrative = { drift: 0, tint: [1, 1, 1] };

        // Puff counts and scale ranges per cloud type
        /** @type {Record<string, {puffsPerCloud: number, scaleMin: number, scaleMax: number, yMin: number, yRange: number, windMult: number, bobAmp: number}>} */
        const typeConfig = {
            cumulus: {
                puffsPerCloud: 10,
                scaleMin: 2.0,
                scaleMax: 4.0,
                yMin: 6,
                yRange: 4,
                windMult: 1.0,
                bobAmp: 0.07
            },
            stratus: {
                puffsPerCloud: 5,
                scaleMin: 4.5,
                scaleMax: 7.5,
                yMin: 4,
                yRange: 2,
                windMult: 0.6,
                bobAmp: 0.04
            },
            cirrus: {
                puffsPerCloud: 4,
                scaleMin: 3.5,
                scaleMax: 5.5,
                yMin: 12,
                yRange: 4,
                windMult: 1.8,
                bobAmp: 0.015
            }
        };
        const cfg = typeConfig[cloudType] || typeConfig.cumulus;
        this.cfg = cfg;
        this.puffsPerCloud = cfg.puffsPerCloud;
        this.totalInstances = maxClouds * this.puffsPerCloud;

        const map = ResourceManager.getCloudTexture(cloudType);
        this.map = map;
        /** @type {THREE.MeshBasicMaterial|import('three/webgpu').MeshBasicNodeMaterial} */
        this.material = createCloudMaterial(map);
        /** @type {Record<string, {value: any}>|null} TSL uniforms, set by initWebGPU(). */
        this.cloudNodeUniforms = null;

        const geometry = new THREE.PlaneGeometry(1, 1);
        /** @type {THREE.InstancedMesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial|import('three/webgpu').MeshBasicNodeMaterial>} */
        this.mesh = new THREE.InstancedMesh(geometry, this.material, this.totalInstances);
        this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);

        // Enable per-instance colors for depth shading (bright top, shadowed bottom)
        const whiteColor = new THREE.Color(1, 1, 1);
        for (let i = 0; i < this.totalInstances; i++) {
            this.mesh.setColorAt(i, whiteColor);
        }
        if (this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;

        this.scene.add(this.mesh);

        /** @type {CloudInstance[]} */
        this.clouds = [];
        this.dummy = new THREE.Object3D();
        this.currentWindX = 0;
        this.currentWindZ = 0;
        // Reusable quaternion for puff spin
        this._spinQuat = new THREE.Quaternion();
        this._spinAxis = new THREE.Vector3(0, 0, 1);
        // Reusable color for instance color writes
        this._puffColor = new THREE.Color();

        for (let i = 0; i < maxClouds; i++) {
            this.addCloud();
        }

        // Hide all instances initially
        for (let i = 0; i < this.totalInstances; i++) {
            this.dummy.position.set(0, -1000, 0);
            this.dummy.updateMatrix();
            this.mesh.setMatrixAt(i, this.dummy.matrix);
        }
        this.mesh.instanceMatrix.needsUpdate = true;
        this.mesh.visible = true;
    }

    async initWebGPU() {
        const newMaterial = await createCloudMaterialWebGPU(this.map);
        if (this.material && this.material.dispose) {
            this.material.dispose();
        }
        this.material = newMaterial;
        this.mesh.material = newMaterial;
        // TSL mirror of `cloudShaderInjection.uniforms`; kept in sync in update().
        this.cloudNodeUniforms = newMaterial.userData.cloudUniforms;
    }

    addCloud() {
        const startIndex = this.clouds.length * this.puffsPerCloud;
        const indices = Array.from({ length: this.puffsPerCloud }, (_, i) => startIndex + i);
        const { scaleMin, scaleMax, yMin, yRange } = this.cfg;

        const cloud = {
            x: this.spawnMinX + Math.random() * (this.spawnMaxX - this.spawnMinX),
            y: yMin + Math.random() * yRange,
            z: Math.random() * 10 - 5,
            scale: scaleMin + Math.random() * (scaleMax - scaleMin),
            indices,
            puffs: this._createPuffs(),
            floatOffset: Math.random() * Math.PI * 2 // for gentle vertical bob
        };
        this.clouds.push(cloud);
    }

    /** @returns {CloudPuff[]} */
    _createPuffs() {
        const count = this.puffsPerCloud;
        /** @type {CloudPuff[]} */
        const puffs = [];

        if (this.cloudType === 'cumulus') {
            // Dome arrangement: 3 tiers — base ring, middle ring, top cap
            // Tier 0: 3 puffs at base, wide spread
            const tier0 = [[0, 120, 240], 0.9, 0.0, [0.65, 0.85]];
            // Tier 1: 4 puffs in middle, medium spread
            const tier1 = [[30, 120, 210, 300], 0.62, 0.35, [0.72, 0.95]];
            // Tier 2: 2 puffs upper, tighter
            const tier2 = [[60, 220], 0.35, 0.6, [0.55, 0.72]];
            // Tier 3: 1 apex puff
            const tier3 = [[0], 0.0, 0.8, [0.45, 0.62]];

            const tiers = /** @type {[number[], number, number, [number, number]][]} */ ([tier0, tier1, tier2, tier3]);
            for (const [angles, radius, yOff, [sMin, sMax]] of tiers) {
                for (const deg of angles) {
                    const a = ((deg + (Math.random() - 0.5) * 25) * Math.PI) / 180;
                    puffs.push({
                        x: Math.cos(a) * radius + (Math.random() - 0.5) * 0.15,
                        y: yOff + (Math.random() - 0.5) * 0.18,
                        z: Math.sin(a) * radius * 0.55 + (Math.random() - 0.5) * 0.15,
                        scale: sMin + Math.random() * (sMax - sMin),
                        rotation: Math.random() * Math.PI,
                        rotSpeed: (Math.random() - 0.5) * 0.04,
                        // colorT: 0=bottom-shadow, 1=top-bright
                        colorT: 0.2 + yOff * 0.7
                    });
                }
            }
        } else if (this.cloudType === 'stratus') {
            // Wide, flat arrangement: 5 puffs in a horizontal strip
            for (let i = 0; i < count; i++) {
                const t = i / (count - 1) - 0.5; // -0.5 to +0.5
                puffs.push({
                    x: t * 2.8 + (Math.random() - 0.5) * 0.4,
                    y: (Math.random() - 0.5) * 0.15,
                    z: (Math.random() - 0.5) * 0.55,
                    scale: 1.0 + Math.random() * 0.65,
                    rotation: Math.random() * Math.PI,
                    rotSpeed: (Math.random() - 0.5) * 0.015,
                    colorT: 0.45 + Math.random() * 0.25 // stratus is mid-grey, darker at bottom
                });
            }
        } else if (this.cloudType === 'cirrus') {
            // Elongated streak: 4 puffs in a diagonal line
            for (let i = 0; i < count; i++) {
                const t = i / (count - 1) - 0.5; // -0.5 to +0.5
                puffs.push({
                    x: t * 3.8 + (Math.random() - 0.5) * 0.25,
                    y: t * 0.12 + (Math.random() - 0.5) * 0.08, // slight diagonal
                    z: (Math.random() - 0.5) * 0.22,
                    scale: 0.28 + Math.random() * 0.38,
                    rotation: Math.random() * Math.PI,
                    rotSpeed: (Math.random() - 0.5) * 0.025,
                    colorT: 0.8 + Math.random() * 0.2 // cirrus is near-white, very bright
                });
            }
        }

        return puffs;
    }

    /**
     * Feed this zone's slice of the temporal narrative (see ../temporal-narrative.js).
     * @param {{drift?: number, tint?: [number, number, number]}} narrative
     */
    setNarrative(narrative) {
        if (!narrative) return;
        if (typeof narrative.drift === 'number') this.narrative.drift = narrative.drift;
        if (narrative.tint) this.narrative.tint = narrative.tint;
    }

    /**
     * 0 at the very edge of the zone's overlap band, 1 once fully inside it.
     * @param {number} x
     * @returns {number}
     */
    _edgeFade(x) {
        const span = Math.max(0.001, this.zoneOverlap + 0.6);
        const fromMin = (x - this.spawnMinX) / span;
        const fromMax = (this.spawnMaxX - x) / span;
        return Math.max(0, Math.min(1, Math.min(fromMin, fromMax)));
    }

    /**
     * @param {number} delta
     * @param {number} windSpeed
     * @param {number} cloudCover  Percent, 0-100.
     * @param {THREE.Color} [lightColor]
     * @param {THREE.Vector3} [sunPos]
     * @param {THREE.Vector3} [moonPos]
     * @param {THREE.Color} [sunColor]
     * @param {THREE.Color} [moonColor]
     * @param {number} [weatherCode]
     * @param {number} [windDir]
     * @param {number} [humidityHaze]
     */
    update(
        delta,
        windSpeed,
        cloudCover,
        lightColor,
        sunPos,
        moonPos,
        sunColor,
        moonColor,
        weatherCode = 0,
        windDir = 90,
        humidityHaze = 0
    ) {
        // Update global lighting uniforms (shared across all cloud systems)
        if (lightColor) cloudShaderInjection.uniforms.uAmbientColor.value.copy(lightColor);
        if (sunPos) cloudShaderInjection.uniforms.uSunPosition.value.copy(sunPos);
        if (moonPos) cloudShaderInjection.uniforms.uMoonPosition.value.copy(moonPos);
        if (sunColor) cloudShaderInjection.uniforms.uSunColor.value.copy(sunColor);
        if (moonColor) cloudShaderInjection.uniforms.uMoonColor.value.copy(moonColor);
        // WebGPU: mirror the same values into the TSL uniform block (no-op on WebGL).
        syncCloudNodeUniforms(this.cloudNodeUniforms);

        // Derive a storm darkness factor (0=clear, 1=heavy storm)
        const isStorm = weatherCode >= 95;
        const isRain = weatherCode >= 51 && weatherCode < 95;
        const stormFactor = isStorm ? 1.0 : isRain ? 0.5 : 0.0;
        // Moist air softens cloud definition: puffier contrast flattens toward a
        // hazier, more overcast-looking mass instead of crisp individual puffs.
        const humidityFactor = Math.max(0, Math.min(1, humidityHaze));

        // Smooth cloud cover transition
        const smoothFactor = Math.min(1.0, delta * 1.0);
        this.currentCloudCover += (cloudCover - this.currentCloudCover) * smoothFactor;

        let targetOp = 0;
        let activeClouds = 0;

        if (this.currentCloudCover > 10) {
            targetOp = Math.min(0.9, this.currentCloudCover / 100.0);
            activeClouds = Math.floor((this.currentCloudCover / 100.0) * this.maxClouds);
        }
        if (this.currentCloudCover > 80) targetOp = Math.max(targetOp, 0.6);

        // Stratus/storm clouds are more opaque
        if (this.cloudType === 'stratus' && stormFactor > 0) {
            targetOp = Math.min(0.92, targetOp * (1.0 + stormFactor * 0.35));
        }
        // Muggy air thickens the mass a touch, independent of storm intensity.
        if (humidityFactor > 0) {
            targetOp = Math.min(0.95, targetOp * (1.0 + humidityFactor * 0.12));
        }

        const opacity = this.updateOpacity(delta, targetOp);
        this.material.opacity = opacity;

        if (opacity <= 0.01) {
            this.mesh.visible = false;
            return;
        }
        this.mesh.visible = true;

        const camQuat = this.camera.quaternion;
        const time = Date.now() * 0.001;
        const { windMult } = this.cfg;
        const rad = ((90 - windDir) * Math.PI) / 180;
        const moveSpeed = (0.05 + windSpeed * 0.01) * delta * windMult;
        const targetWindX = Math.cos(rad) * moveSpeed;
        const targetWindZ = -Math.sin(rad) * moveSpeed;
        const windSmooth = Math.min(1, delta * 2.5);
        this.currentWindX += (targetWindX - this.currentWindX) * windSmooth;
        this.currentWindZ += (targetWindZ - this.currentWindZ) * windSmooth;
        const zMin = -7;
        const zMax = 7;

        // Instance color: top = white, bottom = shadow tinted by stormFactor
        // Storm tops are darker overall
        const topR = 1.0 - stormFactor * 0.35;
        const topG = 1.0 - stormFactor * 0.3;
        const topB = 1.0 - stormFactor * 0.2;
        let botR = (this.cloudType === 'stratus' ? 0.62 : 0.7) - stormFactor * 0.22;
        let botG = (this.cloudType === 'stratus' ? 0.65 : 0.73) - stormFactor * 0.2;
        let botB = (this.cloudType === 'stratus' ? 0.78 : 0.85) - stormFactor * 0.18;
        // Flatten top/bottom contrast in humid air — softer, less-defined puffs.
        if (humidityFactor > 0) {
            const softMix = humidityFactor * 0.4;
            botR += (topR - botR) * softMix;
            botG += (topG - botG) * softMix;
            botB += (topB - botB) * softMix;
        }

        let instanceColorDirty = false;

        for (let i = 0; i < this.clouds.length; i++) {
            const cloud = this.clouds[i];

            cloud.x += this.currentWindX + this.narrative.drift * delta;
            cloud.z += this.currentWindZ;
            if (cloud.x > this.spawnMaxX) cloud.x = this.spawnMinX;
            if (cloud.x < this.spawnMinX) cloud.x = this.spawnMaxX;
            if (cloud.z > zMax) cloud.z = zMin;
            if (cloud.z < zMin) cloud.z = zMax;

            // Gentle vertical bob (amplitude comes from per-type config)
            const bob = Math.sin(time * 0.28 + cloud.floatOffset) * this.cfg.bobAmp;

            const isVisible = i < activeClouds;

            cloud.indices.forEach((/** @type {number} */ idx, /** @type {number} */ j) => {
                if (isVisible) {
                    const puff = cloud.puffs[j];
                    // Animate puff rotation slowly
                    puff.rotation += puff.rotSpeed * delta;

                    this.dummy.position.set(
                        cloud.x + puff.x * cloud.scale * 0.5,
                        cloud.y + bob + puff.y * cloud.scale * 0.5,
                        cloud.z + puff.z * cloud.scale * 0.5
                    );
                    // Billboard to camera, then apply puff spin in screen space
                    this.dummy.quaternion.copy(camQuat);
                    this._spinQuat.setFromAxisAngle(this._spinAxis, puff.rotation);
                    this.dummy.quaternion.multiply(this._spinQuat);
                    // Soft entry/exit at the zone's overlap edges: a cloud arriving from
                    // the neighbouring zone swells and brightens into place instead of
                    // popping, which is what makes the three zones read as one sky.
                    const edge = this._edgeFade(cloud.x);
                    const baseScale = puff.scale * cloud.scale * (0.88 + edge * 0.12);
                    const stretch = 1 + Math.min(0.35, windSpeed * 0.008) * (this.cloudType === 'cirrus' ? 1.4 : 0.7);
                    this.dummy.scale.set(baseScale * stretch, baseScale, baseScale);
                    this.dummy.updateMatrix();
                    this.mesh.setMatrixAt(idx, this.dummy.matrix);

                    // Per-puff depth colour, tinted by the zone's temperature (blue when
                    // this slice of time is cold, warm-red when it is hot) and dimmed
                    // toward the zone edges.
                    const t = puff.colorT;
                    const tint = this.narrative.tint;
                    const dim = 0.72 + edge * 0.28;
                    this._puffColor.setRGB(
                        (botR + (topR - botR) * t) * tint[0] * dim,
                        (botG + (topG - botG) * t) * tint[1] * dim,
                        (botB + (topB - botB) * t) * tint[2] * dim
                    );
                    this.mesh.setColorAt(idx, this._puffColor);
                    instanceColorDirty = true;
                } else {
                    this.dummy.position.set(0, -1000, 0);
                    this.dummy.updateMatrix();
                    this.mesh.setMatrixAt(idx, this.dummy.matrix);
                }
            });
        }
        this.mesh.instanceMatrix.needsUpdate = true;
        if (instanceColorDirty && this.mesh.instanceColor) {
            this.mesh.instanceColor.needsUpdate = true;
        }
    }
}
