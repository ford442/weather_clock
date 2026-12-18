/**
 * The volumetric cloud field's controller (#194), shared by both backends.
 *
 * It decides whether the volume runs at all (tier, software rasteriser,
 * `?clouds=` override, GPU budget), turns the three zone snapshots into the
 * uniforms the march reads (`sky/cloud-layers.js`), lights each layer from the
 * atmosphere it sits in, and drifts each layer on its own wind aloft. It owns
 * no render pass: `cloud-pass-webgl.js` (EffectComposer) and
 * `CloudVolumeNode.js` (TSL) read `uniforms` and the noise textures, and are
 * attached by `PostProcessingPipeline.setClouds()`.
 *
 * While it is not active the billboard `CloudSystem`s draw the clouds, so the
 * low tier and the SwiftShader baselines keep their look.
 */

import * as THREE from 'three';
import { SCENE_LAYOUT } from '../../scene-layout.js';
import { buildCloudField, getCloudBaseMetres, layerDrift } from '../../sky/cloud-layers.js';
import { requestCloudNoise } from '../../sky/cloud-noise-client.js';
import { getAtmosphericTransmission, getHorizonReddening } from '../../celestialLighting.js';
import { CLOUD_SHADING } from '../../webgpu/materials/cloud-kernels.js';
import { quantile } from '../../webgpu/GpuFrameTimer.js';

/** @typedef {'auto'|'volumetric'|'billboard'} CloudMode */

/**
 * @typedef {Object} CloudVolumeTier
 * @property {number} scale  March/resolve resolution relative to the drawing buffer.
 * @property {number} lowSteps
 * @property {number} midSteps
 * @property {number} lightSteps
 * @property {boolean} detail
 * @property {boolean} aerial
 * @property {number} budgetMs  The pass's GPU time ceiling on this tier.
 */

export const CLOUD_VOLUME_CONFIG = Object.freeze({
    /** Volumetric tiers; `low` has none and keeps the billboards. */
    tiers: Object.freeze({
        medium: Object.freeze(
            /** @type {CloudVolumeTier} */ ({
                scale: 0.5,
                lowSteps: 22,
                midSteps: 8,
                lightSteps: 3,
                detail: true,
                aerial: false,
                budgetMs: 4
            })
        ),
        high: Object.freeze(
            /** @type {CloudVolumeTier} */ ({
                scale: 0.5,
                lowSteps: 34,
                midSteps: 12,
                lightSteps: 5,
                detail: true,
                aerial: true,
                budgetMs: 6
            })
        )
    }),
    /** Over budget: drop to quarter resolution first, then to the billboards. */
    reducedScale: 0.25,
    /** Weight of the new frame in the temporal resolve. */
    temporalBlend: 0.14,
    /** First light-march step, scene units (each next one ×1.8). */
    lightStep: 0.3,
    /** Radiance of the sun / full moon arriving at a cloud above the atmosphere's extinction. */
    sunRadiance: 18,
    moonRadiance: 5,
    /** Scene ambient → cloud ambient, plus a floor so a night deck is not pure black. */
    ambientScale: 1.35,
    nightAmbient: Object.freeze([0.012, 0.016, 0.03]),
    /** Light from below the cloud's own horizon: dip ≈ √(2h/R⊕). */
    earthRadiusKm: 6371,
    midAltitudeKm: 5,
    highAltitudeKm: 9.5,
    /** Switch to the moon once the sun is this far below even a high cloud's horizon. */
    moonSwitchAltitudeDeg: -7,
    /** Smoothing of coverage/geometry changes (an hour rolling over), seconds. */
    smoothingSeconds: 0.9,
    /** Fade between billboards and volume, seconds. */
    transitionSeconds: 1.2,
    /** Noise evolution: vertical scroll, scene units/s. */
    boil: 0.012,
    /** Aerial-perspective fallback density when the atmosphere has no LUT. */
    fogDensity: 0.006,
    /** Near fade follows the orbit distance so nothing ever floats between the eye and the dial. */
    nearFadeStartFactor: 0.42,
    nearFadeEndFactor: 0.95,
    budget: Object.freeze({ window: 24, minSamples: 8, recoverBelow: 0.4, recoverSamples: 24 })
});

/**
 * `?clouds=volumetric|billboard` pins the renderer (for screenshots and A/B).
 * @returns {CloudMode|null}
 */
export function readCloudModeOverride() {
    if (typeof window === 'undefined' || !window.location) return null;
    try {
        const value = new URLSearchParams(window.location.search).get('clouds');
        return value === 'volumetric' || value === 'billboard' ? value : null;
    } catch {
        return null;
    }
}

/**
 * Billboards or volume, and why.
 * @param {{mode: CloudMode, quality: string, software: boolean, budgetFallback?: boolean}} input
 * @returns {{volumetric: boolean, reason: string}}
 */
export function resolveCloudRendering({ mode, quality, software, budgetFallback = false }) {
    if (mode === 'billboard') return { volumetric: false, reason: 'forced-billboard' };
    if (mode === 'volumetric') return { volumetric: true, reason: 'forced-volumetric' };
    if (!(quality in CLOUD_VOLUME_CONFIG.tiers)) return { volumetric: false, reason: 'tier' };
    if (software) return { volumetric: false, reason: 'software-rasterizer' };
    if (budgetFallback) return { volumetric: false, reason: 'gpu-budget' };
    return { volumetric: true, reason: 'tier' };
}

/**
 * Horizon dip of a cloud at `km`: it still sees a sun this far below our horizon.
 * @param {number} km
 * @returns {number} radians
 */
export function horizonDipRad(km) {
    return Math.sqrt((2 * Math.max(0, km)) / CLOUD_VOLUME_CONFIG.earthRadiusKm);
}

/**
 * @param {number} e0
 * @param {number} e1
 * @param {number} x
 */
const smoothstep = (e0, e1, x) => {
    const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
    return t * t * (3 - 2 * t);
};

/** Uniform names that hold plain numbers (the TSL node copies these each frame). */
export const CLOUD_FLOAT_UNIFORMS = Object.freeze([
    'uCurvature',
    'uNearStart',
    'uNearEnd',
    'uFadeStart',
    'uMaxDistance',
    'uMidBase',
    'uMidTop',
    'uHighBase',
    'uHighTop',
    'uOverlap',
    'uLowSigma',
    'uMidSigma',
    'uHighSigma',
    'uLightStep',
    'uFogDensity',
    'uFrameJitter',
    'uBlueNoiseSize',
    'uOpacity',
    'uShadowStrength',
    'uShadowDirect'
]);

/**
 * How much of a horizontal surface's light is the direct beam a cloud can block:
 * direct irradiance `I·sin(alt)` against the sky's ambient, both through
 * three's Lambert terms (the π factors cancel). Fades out as the light sets.
 * @param {{directIntensity: number, ambientIntensity: number, lightY: number}} input
 *   Intensities are luminance-weighted; `lightY` is the light direction's y (sin altitude).
 * @returns {number} 0..1
 */
export function directLightShare({ directIntensity, ambientIntensity, lightY }) {
    const y = Math.max(0, lightY);
    const direct = Math.max(0, directIntensity) * y;
    const total = direct + Math.max(0, ambientIntensity);
    if (!(total > 1e-6)) return 0;
    return (direct / total) * smoothstep(0, 0.06, y);
}

/** @param {THREE.Color} c */
const luminance = (c) => 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;

/**
 * @typedef {Object} CloudVolumeOptions
 * @property {any} renderer
 * @property {THREE.PerspectiveCamera} camera
 * @property {boolean} [isWebGPU]
 * @property {THREE.DirectionalLight} sunLight
 * @property {THREE.DirectionalLight} moonLight
 * @property {THREE.AmbientLight} ambientLight
 * @property {THREE.Object3D|null} [sky]  Carries `userData.atmosphereController`.
 * @property {string} quality
 * @property {boolean} [software]
 * @property {CloudMode} [mode]
 * @property {{target: THREE.Vector3}|null} [controls]
 * @property {import('../../webgpu/GpuFrameTimer.js').GpuFrameTimer|null} [timer]
 */

export class CloudVolume {
    /** @param {CloudVolumeOptions} options */
    constructor(options) {
        this.renderer = options.renderer;
        this.camera = options.camera;
        this.isWebGPU = !!options.isWebGPU;
        this.sunLight = options.sunLight;
        this.moonLight = options.moonLight;
        this.ambientLight = options.ambientLight;
        this.sky = options.sky ?? null;
        this.controls = options.controls ?? null;
        this.timer = options.timer ?? null;
        this.quality = options.quality;
        this.software = !!options.software;
        /** @type {CloudMode} */
        this.mode = options.mode ?? readCloudModeOverride() ?? 'auto';
        this.budgetFallback = false;
        this.reduced = false;
        /** @type {number[]} */
        this.gpuSamples = [];
        /** Set by the pipeline once its pass/node exists. */
        this.backendReady = false;
        /** @type {string|null} */
        this.backendError = null;
        /** 0 = billboards, 1 = volume; eases over `transitionSeconds`. */
        this.opacity = 0;
        this.frame = 0;
        /** Bumped when the march shader must be rebuilt (tier, scale). */
        this.version = 0;
        /** @type {THREE.Data3DTexture|null} */
        this.noiseTexture = null;
        /** @type {THREE.DataTexture|null} */
        this.blueNoiseTexture = null;
        /** @type {Promise<void>|null} */
        this._noisePromise = null;
        /** @type {{mode: string, ms: number, size: number}|null} */
        this.noiseInfo = null;
        /** @type {import('../../sky/cloud-layers.js').CloudField|null} */
        this.field = null;
        this._hasField = false;
        this.lightSource = /** @type {'sun'|'moon'} */ ('sun');
        this._lowBaseMetres = 1000;

        const shells = SCENE_LAYOUT.clouds;
        /** Every uniform the passes read, as `{value}` objects shared by all of them. */
        this.uniforms = {
            uCurvature: { value: shells.curvatureRadius },
            uNearStart: { value: /** @type {number} */ (shells.nearFade.start) },
            uNearEnd: { value: /** @type {number} */ (shells.nearFade.end) },
            uFadeStart: { value: shells.fadeStart },
            uMaxDistance: { value: shells.maxDistance },
            uOverlap: { value: shells.zoneOverlap },
            uLowBase: { value: new THREE.Vector3(shells.low.baseMin, shells.low.baseMin, shells.low.baseMin) },
            uLowTop: { value: new THREE.Vector3(5, 5, 5) },
            uLowCoverage: { value: new THREE.Vector3() },
            uLowConvective: { value: new THREE.Vector3(0.5, 0.5, 0.5) },
            uLowIce: { value: new THREE.Vector3() },
            uLowOffset: { value: new THREE.Vector3() },
            uLowSigma: { value: 3 },
            uMidBase: { value: shells.mid.base },
            uMidTop: { value: shells.mid.base + shells.mid.thickness },
            uMidCoverage: { value: new THREE.Vector3() },
            uMidConvective: { value: new THREE.Vector3() },
            uMidOffset: { value: new THREE.Vector3() },
            uMidSigma: { value: 1.2 },
            uHighBase: { value: shells.high.base },
            uHighTop: { value: shells.high.base + shells.high.thickness },
            uHighCoverage: { value: new THREE.Vector3() },
            uHighOffset: { value: new THREE.Vector2() },
            uJetDir: { value: new THREE.Vector2(1, 0) },
            uHighSigma: { value: 0.4 },
            uLightDir: { value: new THREE.Vector3(0, 1, 0) },
            uLightLow: { value: new THREE.Vector3(1, 1, 1) },
            uLightMid: { value: new THREE.Vector3(1, 1, 1) },
            uLightHigh: { value: new THREE.Vector3(1, 1, 1) },
            uAmbient: { value: new THREE.Vector3(0.3, 0.32, 0.36) },
            uTintPast: { value: new THREE.Vector3(1, 1, 1) },
            uTintCurrent: { value: new THREE.Vector3(1, 1, 1) },
            uTintFuture: { value: new THREE.Vector3(1, 1, 1) },
            uLightStep: { value: CLOUD_VOLUME_CONFIG.lightStep },
            uFogColor: { value: new THREE.Vector3(0.6, 0.65, 0.72) },
            uFogDensity: { value: 0 },
            uFrameJitter: { value: 0 },
            uBlueNoiseSize: { value: 64 },
            uOpacity: { value: 0 },
            /** Cloud shadows on the dial and ground (0 = off), and the direct share of the light they block. */
            uShadowStrength: { value: 0 },
            uShadowDirect: { value: 0 },
            uNoise: { value: /** @type {THREE.Data3DTexture|null} */ (null) },
            uBlueNoise: { value: /** @type {THREE.DataTexture|null} */ (null) }
        };
    }

    /** The volumetric tier settings for the current quality, or null on low. */
    get tier() {
        const tiers = /** @type {Record<string, CloudVolumeTier>} */ (CLOUD_VOLUME_CONFIG.tiers);
        return tiers[this.quality] ?? (this.mode === 'volumetric' ? CLOUD_VOLUME_CONFIG.tiers.medium : null);
    }

    /** March resolution scale after any budget reduction. */
    get renderScale() {
        const tier = this.tier;
        if (!tier) return CLOUD_VOLUME_CONFIG.reducedScale;
        return this.reduced ? Math.min(tier.scale, CLOUD_VOLUME_CONFIG.reducedScale) : tier.scale;
    }

    /** Billboards or volume, and why. */
    get decision() {
        return resolveCloudRendering({
            mode: this.mode,
            quality: this.quality,
            software: this.software,
            budgetFallback: this.budgetFallback
        });
    }

    /** Should the volume run (once ready)? Starts the noise bake the first time it is true. */
    get wanted() {
        const wanted = this.decision.volumetric;
        if (wanted) this._ensureNoise();
        return wanted;
    }

    /** True while the volume, not the billboards, draws the clouds. */
    get active() {
        return this.wanted && this.backendReady && !!this.noiseTexture && this._hasField;
    }

    /** @returns {Promise<void>} */
    _ensureNoise() {
        if (!this._noisePromise) {
            this._noisePromise = requestCloudNoise()
                .then((result) => {
                    const noise = new THREE.Data3DTexture(result.noise, result.size, result.size, result.size);
                    noise.format = THREE.RGBAFormat;
                    noise.type = THREE.UnsignedByteType;
                    noise.minFilter = THREE.LinearFilter;
                    noise.magFilter = THREE.LinearFilter;
                    noise.wrapS = THREE.RepeatWrapping;
                    noise.wrapT = THREE.RepeatWrapping;
                    noise.wrapR = THREE.RepeatWrapping;
                    noise.unpackAlignment = 1;
                    noise.needsUpdate = true;
                    const blue = new THREE.DataTexture(
                        result.blueNoise,
                        result.blueNoiseSize,
                        result.blueNoiseSize,
                        THREE.RedFormat,
                        THREE.UnsignedByteType
                    );
                    blue.minFilter = THREE.NearestFilter;
                    blue.magFilter = THREE.NearestFilter;
                    blue.wrapS = THREE.RepeatWrapping;
                    blue.wrapT = THREE.RepeatWrapping;
                    blue.unpackAlignment = 1;
                    blue.needsUpdate = true;
                    this.noiseTexture = noise;
                    this.blueNoiseTexture = blue;
                    this.uniforms.uNoise.value = noise;
                    this.uniforms.uBlueNoise.value = blue;
                    this.uniforms.uBlueNoiseSize.value = result.blueNoiseSize;
                    this.noiseInfo = { mode: result.mode, ms: Math.round(result.ms), size: result.size };
                })
                .catch((error) => {
                    console.warn('[clouds] noise bake failed; keeping billboard clouds:', error);
                    this.backendError = String(error?.message ?? error);
                });
        }
        return this._noisePromise;
    }

    /** Wait for the noise (tests, capture). */
    async whenReady() {
        if (this.wanted) await this._ensureNoise();
    }

    /** @param {string} quality */
    setQuality(quality) {
        if (quality === this.quality) return;
        this.quality = quality;
        this.budgetFallback = false;
        this.reduced = false;
        this.gpuSamples = [];
        this.version++;
    }

    /** @param {CloudMode} mode */
    setMode(mode) {
        if (mode !== 'auto' && mode !== 'volumetric' && mode !== 'billboard') return;
        this.mode = mode;
        this.budgetFallback = false;
        this.version++;
    }

    /**
     * One measured pass time (WebGL timer query scope), ms. Over budget, the
     * volume drops to quarter resolution, then back to billboards; well under
     * budget at quarter resolution it climbs back.
     * @param {number} ms
     */
    recordGpuTime(ms) {
        const tier = this.tier;
        if (!tier || !Number.isFinite(ms)) return;
        const b = CLOUD_VOLUME_CONFIG.budget;
        this.gpuSamples.push(ms);
        if (this.gpuSamples.length > b.window) this.gpuSamples.shift();
        const median = /** @type {number} */ (quantile(this.gpuSamples, 0.5));
        if (this.gpuSamples.length >= b.minSamples && median > tier.budgetMs) {
            if (!this.reduced && tier.scale > CLOUD_VOLUME_CONFIG.reducedScale) {
                this.reduced = true;
            } else if (this.mode !== 'volumetric') {
                this.budgetFallback = true;
            }
            this.gpuSamples = [];
            this.version++;
        } else if (
            this.reduced &&
            this.gpuSamples.length >= b.recoverSamples &&
            median < tier.budgetMs * b.recoverBelow
        ) {
            this.reduced = false;
            this.gpuSamples = [];
            this.version++;
        }
    }

    /**
     * Advance the field one frame. Call every frame from `WeatherEffects.update`.
     * @param {{past: WeatherSnapshot, current: WeatherSnapshot, forecast: WeatherSnapshot, delta: number,
     *   narrative?: import('../../temporal-narrative.js').TemporalNarrative|null}} input
     */
    update({ past, current, forecast, delta, narrative = null }) {
        const dt = Math.min(Math.max(delta || 0, 0), 0.25);
        const cfg = CLOUD_VOLUME_CONFIG;
        const target = this.wanted && this.backendReady && !!this.noiseTexture ? 1 : 0;
        const step = dt / cfg.transitionSeconds;
        this.opacity =
            target > this.opacity ? Math.min(target, this.opacity + step) : Math.max(target, this.opacity - step);
        this.uniforms.uOpacity.value = this.opacity;
        if (!this.wanted && this.opacity === 0) return;

        const field = buildCloudField(past, current, forecast);
        this.field = field;
        this._lowBaseMetres = getCloudBaseMetres(current);
        const blend = this._hasField ? 1 - Math.exp(-dt / cfg.smoothingSeconds) : 1;
        this._hasField = true;
        const u = this.uniforms;
        /** @param {THREE.Vector3} v @param {number[]} values */
        const ease = (v, values) =>
            v.set(v.x + (values[0] - v.x) * blend, v.y + (values[1] - v.y) * blend, v.z + (values[2] - v.z) * blend);
        ease(u.uLowCoverage.value, field.low.coverage);
        ease(u.uLowBase.value, field.low.base);
        ease(u.uLowTop.value, field.low.top);
        ease(u.uLowConvective.value, field.low.convective);
        ease(u.uLowIce.value, field.low.ice);
        ease(u.uMidCoverage.value, field.mid.coverage);
        ease(u.uMidConvective.value, field.mid.convective);
        ease(u.uHighCoverage.value, field.high.coverage);
        u.uLowSigma.value = field.low.sigma;
        u.uMidSigma.value = field.mid.sigma;
        u.uHighSigma.value = field.high.sigma;

        // Drift: each layer on its own wind aloft, always toward −X.
        const baseDrift = narrative?.current?.drift ?? 0;
        const low = layerDrift(field.winds.low, baseDrift, 'low');
        const mid = layerDrift(field.winds.mid, baseDrift, 'mid');
        const high = layerDrift(field.winds.high, baseDrift, 'high');
        const wrap = (/** @type {number} */ v, /** @type {number} */ period) => v - period * Math.floor(v / period);
        const lowPeriod = CLOUD_SHADING.lowTile * 64;
        const midPeriod = CLOUD_SHADING.midTile * 64;
        u.uLowOffset.value.set(
            wrap(u.uLowOffset.value.x - low.x * dt, lowPeriod),
            wrap(u.uLowOffset.value.y + cfg.boil * dt, lowPeriod),
            wrap(u.uLowOffset.value.z - low.z * dt, lowPeriod)
        );
        u.uMidOffset.value.set(
            wrap(u.uMidOffset.value.x - mid.x * dt, midPeriod),
            wrap(u.uMidOffset.value.y + cfg.boil * 0.5 * dt, midPeriod),
            wrap(u.uMidOffset.value.z - mid.z * dt, midPeriod)
        );
        u.uHighOffset.value.set(
            wrap(u.uHighOffset.value.x - high.x * dt, CLOUD_SHADING.highAlongTile * 64),
            wrap(u.uHighOffset.value.y - high.z * dt, CLOUD_SHADING.highAlongTile * 64)
        );
        // Cirrus streak along the jet (the direction the 250 hPa wind blows toward).
        const jetRad = (field.winds.high.direction * Math.PI) / 180;
        u.uJetDir.value.set(-Math.sin(jetRad), -Math.cos(jetRad));
        if (u.uJetDir.value.lengthSq() < 1e-6) u.uJetDir.value.set(1, 0);

        // Narrative tint: temperature as colour, per zone.
        if (narrative) {
            u.uTintPast.value.fromArray(narrative.past.tint);
            u.uTintCurrent.value.fromArray(narrative.current.tint);
            u.uTintFuture.value.fromArray(narrative.future.tint);
        } else {
            u.uTintPast.value.set(1, 1, 1);
            u.uTintCurrent.value.set(1, 1, 1);
            u.uTintFuture.value.set(1, 1, 1);
        }

        this._updateLighting();
        this._updateCamera();
        this.frame++;
        u.uFrameJitter.value = (this.frame * 0.6180339887498949) % 1;
        const tier = this.tier;
        u.uFogDensity.value = 0;
        if (tier?.aerial) {
            const aerial = this.sky?.userData?.atmosphereController?.getAerialPerspective?.();
            if (aerial) {
                u.uFogColor.value.set(aerial.color.r, aerial.color.g, aerial.color.b);
                u.uFogDensity.value = Math.min(0.02, aerial.density);
            } else {
                u.uFogDensity.value = cfg.fogDensity;
            }
        }
        u.uShadowStrength.value = this.opacity;
    }

    /** Direct light per layer (through the atmosphere at its altitude) and ambient. */
    _updateLighting() {
        const cfg = CLOUD_VOLUME_CONFIG;
        const u = this.uniforms;
        const sunDir = this.sunLight.position.clone().normalize();
        const moonDir = this.moonLight.position.clone().normalize();
        const sunAlt = Math.asin(THREE.MathUtils.clamp(sunDir.y, -1, 1));
        const useSun = sunAlt > THREE.MathUtils.degToRad(cfg.moonSwitchAltitudeDeg) || moonDir.y < -0.05;
        this.lightSource = useSun ? 'sun' : 'moon';
        const dir = useSun ? sunDir : moonDir;
        u.uLightDir.value.copy(dir);
        const alt = Math.asin(THREE.MathUtils.clamp(dir.y, -1, 1));
        const radiance = useSun ? cfg.sunRadiance : cfg.moonRadiance * Math.min(1, this.moonLight.intensity / 0.35);
        const controller = this.sky?.userData?.atmosphereController ?? null;
        const lowKm = this._lowBaseMetres / 1000 + 0.5;
        /**
         * @param {THREE.Vector3} out
         * @param {number} km
         */
        const lightAt = (out, km) => {
            const effective = alt + horizonDipRad(km);
            // Below the cloud's own horizon the Earth shadows it.
            const visible = smoothstep(THREE.MathUtils.degToRad(-1.5), THREE.MathUtils.degToRad(0.8), effective);
            const lut = controller?.getBodyTransmittance?.(Math.max(effective, 0.002)) ?? null;
            if (lut) {
                out.set(lut.tint[0], lut.tint[1], lut.tint[2]).multiplyScalar(lut.transmission * radiance * visible);
            } else {
                const transmission = getAtmosphericTransmission(Math.max(effective, 0.002));
                const red = getHorizonReddening(Math.max(effective, 0.002));
                out.set(1, 1 - 0.5 * red, 1 - 0.78 * red).multiplyScalar(transmission * radiance * visible);
            }
            // Moonlight reads cool once the eye is dark-adapted.
            if (!useSun) out.set(out.x * 0.78, out.y * 0.86, out.z);
        };
        lightAt(u.uLightLow.value, lowKm);
        lightAt(u.uLightMid.value, cfg.midAltitudeKm);
        lightAt(u.uLightHigh.value, cfg.highAltitudeKm);

        const amb = this.ambientLight;
        const light = useSun ? this.sunLight : this.moonLight;
        u.uShadowDirect.value = directLightShare({
            directIntensity: light.intensity * luminance(light.color),
            ambientIntensity: amb.intensity * luminance(amb.color),
            lightY: dir.y
        });
        const k = amb.intensity * cfg.ambientScale;
        u.uAmbient.value.set(
            amb.color.r * k + cfg.nightAmbient[0],
            amb.color.g * k + cfg.nightAmbient[1],
            amb.color.b * k + cfg.nightAmbient[2]
        );
    }

    /** Near fade follows how far the camera orbits from the dial. */
    _updateCamera() {
        const cfg = CLOUD_VOLUME_CONFIG;
        const shells = SCENE_LAYOUT.clouds;
        const target = this.controls?.target ?? new THREE.Vector3();
        const distance = this.camera.position.distanceTo(target);
        this.uniforms.uNearStart.value = Math.max(shells.nearFade.start, distance * cfg.nearFadeStartFactor);
        this.uniforms.uNearEnd.value = Math.max(shells.nearFade.end, distance * cfg.nearFadeEndFactor);
    }

    /**
     * Debug/telemetry snapshot (`aetherDebug.getCloudState()`).
     */
    getState() {
        const u = this.uniforms;
        const decision = this.decision;
        const tier = this.tier;
        const v3 = (/** @type {THREE.Vector3} */ v) => [round(v.x), round(v.y), round(v.z)];
        return {
            renderer: this.active ? 'volumetric' : 'billboard',
            mode: this.mode,
            reason: decision.reason,
            quality: this.quality,
            software: this.software,
            backend: this.isWebGPU ? 'webgpu' : 'webgl',
            backendReady: this.backendReady,
            backendError: this.backendError,
            opacity: round(this.opacity),
            noise: this.noiseInfo,
            tier: tier ? { ...tier, scale: this.renderScale } : null,
            source: this.field?.source ?? null,
            layers: {
                low: {
                    coverage: v3(u.uLowCoverage.value),
                    base: v3(u.uLowBase.value),
                    top: v3(u.uLowTop.value),
                    convective: v3(u.uLowConvective.value),
                    ice: v3(u.uLowIce.value)
                },
                mid: { coverage: v3(u.uMidCoverage.value), base: u.uMidBase.value, top: u.uMidTop.value },
                high: { coverage: v3(u.uHighCoverage.value), base: u.uHighBase.value, top: u.uHighTop.value }
            },
            winds: this.field?.winds ?? null,
            light: {
                source: this.lightSource,
                shadowDirect: round(u.uShadowDirect.value),
                low: v3(u.uLightLow.value),
                mid: v3(u.uLightMid.value),
                high: v3(u.uLightHigh.value)
            },
            gpu: {
                budgetMs: tier?.budgetMs ?? null,
                medianMs: quantile(this.gpuSamples, 0.5),
                samples: this.gpuSamples.length,
                reduced: this.reduced,
                fallback: this.budgetFallback,
                timer: this.timer?.supported ? 'timer-query' : this.isWebGPU ? 'frame-governor' : null
            }
        };
    }

    dispose() {
        this.noiseTexture?.dispose();
        this.blueNoiseTexture?.dispose();
        this.noiseTexture = null;
        this.blueNoiseTexture = null;
        this.uniforms.uNoise.value = null;
        this.uniforms.uBlueNoise.value = null;
        this.backendReady = false;
    }
}

/** @param {number} v */
function round(v) {
    return Math.round(v * 1000) / 1000;
}
