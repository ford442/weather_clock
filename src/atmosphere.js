import * as THREE from 'three';
import {
    buildTransmittanceTable,
    computeHorizonInscatter,
    getAtmosphereParams,
    getAtmosphereParamsKey,
    getBodyTransmittance,
    OBSERVER_ALTITUDE_KM,
    lookupTransmittance
} from './sky/atmosphere-params.js';
import { AtmosphereLUT, ATMOSPHERE_LUT_CONFIG } from './webgpu/materials/AtmosphereLUT.js';

/**
 * Which sky each render tier gets. Low keeps the analytic Preetham
 * `SkyMaterial` and Kasten–Young extinction; medium draws the Hillaire LUT
 * sky and lights the sun/moon through its transmittance; high also hazes the
 * scene (aerial perspective) in the same atmosphere's colour.
 * @type {Record<QualityTier, {sky: 'analytic'|'lut', aerialPerspective: boolean}>}
 */
export const ATMOSPHERE_TIERS = Object.freeze({
    low: { sky: 'analytic', aerialPerspective: false },
    medium: { sky: 'lut', aerialPerspective: false },
    high: { sky: 'lut', aerialPerspective: true }
});

export const ATMOSPHERE_CONTROLLER_CONFIG = Object.freeze({
    /** Below this sun altitude the moon becomes the scattering source. */
    moonSourceBelowDeg: -10,
    /** Illuminance of a full moon relative to the sun, stylised so the night sky stays readable. */
    moonIlluminance: 0.035,
    /** Scene fog density added per km⁻¹ of ground-level extinction (aerial perspective). */
    aerialDensityPerExtinction: 0.02,
    aerialDensityMax: 0.01,
    /** How much of the fog colour the atmosphere's horizon colour replaces. */
    aerialColorBlend: 0.75
});

/**
 * @typedef {Object} AtmosphereFrameInputs
 * @property {{x: number, y: number, z: number}} sunPosition
 * @property {{x: number, y: number, z: number}|null} [moonPosition]
 * @property {number} [moonBrightness] 0..1, the moon model's intensity factor.
 * @property {import('./sky/atmosphere-params.js').AerosolInputs|null} [aerosol]
 * @property {number} [weatherHaze] 0..1
 */

/**
 * Owns the physically based atmosphere for one sky mesh: which material the
 * dome draws, the GPU LUTs, and the CPU copy of the transmittance LUT that the
 * lights read. Attached as `sky.userData.atmosphereController`, so
 * `weatherLighting.js` (the one lighting formula every mode shares) finds it
 * without new plumbing; a sky without one (forecast vignettes, unit tests)
 * keeps the analytic path.
 */
export class AtmosphereController {
    /**
     * @param {THREE.Mesh & {material: any}} sky
     * @param {any} renderer
     * @param {{isWebGPU?: boolean, tier?: QualityTier}} [options]
     */
    constructor(sky, renderer, { isWebGPU = false, tier = 'medium' } = {}) {
        this.sky = sky;
        this.renderer = renderer;
        this.isWebGPU = isWebGPU;
        this.analyticMaterial = sky.material;
        sky.userData.analyticMaterial = sky.material;
        sky.userData.atmosphereController = this;
        /** @type {AtmosphereLUT|null} */
        this.lut = null;
        /** @type {QualityTier} */
        this.tier = tier;
        /** @type {import('./sky/atmosphere-params.js').TransmittanceTable|null} */
        this.table = null;
        /** @type {(import('./sky/atmosphere-params.js').AtmosphereParams & {aod: number, dustFraction: number})|null} */
        this.params = null;
        this._paramsKey = '';
        /** @type {[number, number, number]} */
        this._horizonColor = [0, 0, 0];
        this._horizonForRun = -1;
        this.source = /** @type {'sun'|'moon'} */ ('sun');
    }

    /** True when the LUT sky (and its transmittance) is the one in use. */
    get active() {
        return ATMOSPHERE_TIERS[this.tier].sky === 'lut' && !!this.lut && this.sky.material === this.lut.material;
    }

    get aerialPerspective() {
        return this.active && ATMOSPHERE_TIERS[this.tier].aerialPerspective;
    }

    /**
     * Swap the dome's material for the tier. The LUTs are built lazily the
     * first time a LUT tier is chosen.
     * @param {QualityTier} tier
     */
    async setQuality(tier) {
        this.tier = ATMOSPHERE_TIERS[tier] ? tier : 'medium';
        if (ATMOSPHERE_TIERS[this.tier].sky === 'lut') {
            if (!this.lut) {
                const lut = new AtmosphereLUT(this.renderer, { isWebGPU: this.isWebGPU });
                await lut.init();
                this.lut = lut;
                this._ensureParams(null, 0);
            }
            this.sky.material = this.lut.material;
        } else {
            this.sky.material = this.analyticMaterial;
        }
    }

    /**
     * @param {import('./sky/atmosphere-params.js').AerosolInputs|null|undefined} aerosol
     * @param {number} weatherHaze
     */
    _ensureParams(aerosol, weatherHaze) {
        const params = getAtmosphereParams({ ...(aerosol ?? {}), weatherHaze });
        const key = getAtmosphereParamsKey(params);
        if (key === this._paramsKey && this.table) return;
        this._paramsKey = key;
        this.params = params;
        this.table = buildTransmittanceTable(params);
        this.lut?.setParams(params);
        this._horizonForRun = -1;
    }

    /**
     * Per-frame entry point from `weatherLighting.js`. Recomputes nothing
     * unless the inputs or the source moved enough to matter.
     * @param {AtmosphereFrameInputs} inputs
     */
    update(inputs) {
        if (!this.active || !this.lut) return;
        this._ensureParams(inputs.aerosol, inputs.weatherHaze ?? 0);
        const cfg = ATMOSPHERE_CONTROLLER_CONFIG;
        const sun = new THREE.Vector3(inputs.sunPosition.x, inputs.sunPosition.y, inputs.sunPosition.z);
        const sunAltDeg = THREE.MathUtils.radToDeg(Math.asin(THREE.MathUtils.clamp(sun.clone().normalize().y, -1, 1)));
        const moon = inputs.moonPosition;
        if (sunAltDeg < cfg.moonSourceBelowDeg && moon && moon.y > 0) {
            this.source = 'moon';
            this.lut.setSource(moon, cfg.moonIlluminance * THREE.MathUtils.clamp(inputs.moonBrightness ?? 0.5, 0, 1));
        } else {
            this.source = 'sun';
            this.lut.setSource(sun, 1);
        }
        this.lut.update();
    }

    /**
     * A restored WebGL context comes back with blank LUT textures while the
     * inputs look unchanged, so redraw them now. Also covers a LUT built
     * earlier and idle on the low tier.
     */
    handleContextRestored() {
        this.lut?.invalidate();
        this.lut?.update();
    }

    /**
     * Sun/moon transmission from the LUT for a body at an altitude, or null on
     * the analytic tier (callers then use Kasten–Young).
     * @param {number} altitudeRad
     * @returns {{transmission: number, tint: [number, number, number], rgb: [number, number, number]}|null}
     */
    getBodyTransmittance(altitudeRad) {
        if (!this.active || !this.table) return null;
        return getBodyTransmittance(this.table, altitudeRad);
    }

    /**
     * Aerial-perspective fog for the high tier: the atmosphere's own horizon
     * colour and a density from its ground-level extinction. Recomputed only
     * when the sky view was.
     * @returns {{color: THREE.Color, density: number}|null}
     */
    getAerialPerspective() {
        if (!this.aerialPerspective || !this.table || !this.params || !this.lut) return null;
        const runs = this.lut.stats.skyViewRuns;
        if (runs !== this._horizonForRun) {
            const mu = this.lut.sunDirection.y;
            const scatter = computeHorizonInscatter(this.table, mu);
            const illuminance = this.lut.illuminance;
            const exposure = ATMOSPHERE_LUT_CONFIG.exposure;
            this._horizonColor = [
                Math.min(1, scatter[0] * illuminance.x * exposure),
                Math.min(1, scatter[1] * illuminance.y * exposure),
                Math.min(1, scatter[2] * illuminance.z * exposure)
            ];
            this._horizonForRun = runs;
        }
        const p = this.params;
        const groundExtinction = p.rayleighScattering[1] + p.mieScattering[1] + p.mieAbsorption[1];
        const cfg = ATMOSPHERE_CONTROLLER_CONFIG;
        return {
            color: new THREE.Color(...this._horizonColor),
            density: Math.min(cfg.aerialDensityMax, groundExtinction * cfg.aerialDensityPerExtinction)
        };
    }

    getState() {
        const zenith = this.table ? lookupTransmittance(this.table, OBSERVER_ALTITUDE_KM, 1) : null;
        return {
            tier: this.tier,
            sky: this.active ? 'lut' : 'analytic',
            aerialPerspective: this.aerialPerspective,
            source: this.source,
            aod: this.params?.aod ?? null,
            dustFraction: this.params?.dustFraction ?? null,
            mieG: this.params?.mieG ?? null,
            zenithTransmittance: zenith,
            lut: this.lut?.getState() ?? null
        };
    }

    dispose() {
        this.sky.material = this.analyticMaterial;
        this.lut?.dispose();
        this.lut = null;
    }
}
