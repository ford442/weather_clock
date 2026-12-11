// Physically based atmosphere parameters (Hillaire 2020) and the map from
// Open-Meteo Air Quality readings to them.
//
// Pure math: no Three.js, no DOM. Every length is in kilometres and every
// coefficient is per kilometre, so the same numbers drive the GLSL passes,
// the TSL compute passes, and the CPU transmittance table the lights read.
//
// Reference: S. Hillaire, "A Scalable and Production Ready Sky and Atmosphere
// Rendering Technique", EGSR 2020, Table 1 (Earth defaults).

/**
 * @typedef {[number, number, number]} Rgb
 * @typedef {Object} AtmosphereParams
 * @property {number} bottomRadius Planet radius, km.
 * @property {number} topRadius Top of the atmosphere, km.
 * @property {Rgb} rayleighScattering Per km at sea level.
 * @property {number} rayleighScaleHeight km.
 * @property {Rgb} mieScattering Per km at sea level.
 * @property {Rgb} mieAbsorption Per km at sea level.
 * @property {number} mieScaleHeight km.
 * @property {number} mieG Henyey–Greenstein asymmetry.
 * @property {Rgb} ozoneAbsorption Per km at the tent's peak.
 * @property {number} ozoneCenter km.
 * @property {number} ozoneHalfWidth km.
 * @property {Rgb} groundAlbedo
 *
 * @typedef {Object} AerosolInputs
 * @property {number|null} [aerosolOpticalDepth] Open-Meteo `aerosol_optical_depth` (550 nm, column).
 * @property {number|null} [dust] Open-Meteo `dust`, µg/m³ near the surface.
 * @property {number|null} [ozone] Open-Meteo `ozone`, µg/m³ near the surface.
 * @property {number} [weatherHaze] 0..1 extra low-level haze from cloud/humidity/severity.
 */

/** Hillaire 2020 Earth defaults, converted to km⁻¹. */
export const HILLAIRE_EARTH = Object.freeze({
    bottomRadius: 6360,
    topRadius: 6460,
    rayleighScattering: /** @type {Rgb} */ (Object.freeze([5.802e-3, 13.558e-3, 33.1e-3])),
    rayleighScaleHeight: 8,
    mieScattering: /** @type {Rgb} */ (Object.freeze([3.996e-3, 3.996e-3, 3.996e-3])),
    mieAbsorption: /** @type {Rgb} */ (Object.freeze([4.4e-3, 4.4e-3, 4.4e-3])),
    mieScaleHeight: 1.2,
    mieG: 0.8,
    ozoneAbsorption: /** @type {Rgb} */ (Object.freeze([0.65e-3, 1.881e-3, 0.085e-3])),
    ozoneCenter: 25,
    ozoneHalfWidth: 15,
    groundAlbedo: /** @type {Rgb} */ (Object.freeze([0.3, 0.3, 0.3]))
});

export const AEROSOL_CONFIG = Object.freeze({
    /** AOD used when the air-quality feed has no reading: a clean continental day. */
    defaultAod: 0.08,
    minAod: 0.01,
    maxAod: 3,
    /** Surface dust (µg/m³) at which the aerosol is treated as all mineral dust. */
    dustSaturation: 200,
    /** Ångström exponent: fine smoke/pollution scatters blue, coarse dust is grey. */
    angstromFine: 1.4,
    angstromDust: 0.2,
    /** Single-scattering albedo at 550 nm. */
    albedoFine: 0.92,
    albedoDust: 0.9,
    /** Extra blue absorption of mineral dust (haematite), relative. */
    dustBlueAbsorption: 1.6,
    /** HG asymmetry of fine and coarse aerosol. */
    gFine: 0.7,
    gDust: 0.82,
    /** Dust is lofted higher than boundary-layer haze. */
    scaleHeightFine: 1.2,
    scaleHeightDust: 2.5,
    /** Surface ozone climatology, µg/m³; the column scales gently around it. */
    ozoneReference: 60,
    ozoneScaleRange: [0.8, 1.25],
    /** AOD the weather haze term adds at full strength. */
    weatherHazeAod: 0.9,
    /** Water haze: near-conservative, forward-scattering, no spectral slope. */
    hazeAlbedo: 0.99,
    hazeG: 0.8,
    /** Effective wavelengths (nm) of the R, G, B channels. */
    wavelengths: /** @type {Rgb} */ ([680, 550, 440])
});

const clamp = (/** @type {number} */ v, /** @type {number} */ lo, /** @type {number} */ hi) =>
    Math.max(lo, Math.min(hi, v));
const lerp = (/** @type {number} */ a, /** @type {number} */ b, /** @type {number} */ t) => a + (b - a) * t;
/** @param {unknown} v */
const finite = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/**
 * Column Mie optical depth (extinction, 550 nm) of a parameter set.
 * @param {AtmosphereParams} params
 * @returns {number}
 */
export function getMieOpticalDepth(params) {
    return (params.mieScattering[1] + params.mieAbsorption[1]) * params.mieScaleHeight;
}

/**
 * Map Open-Meteo air-quality readings to Mie density, colour, and asymmetry.
 * AOD sets the column extinction directly (σ·H = AOD); the dust fraction picks
 * between fine haze (blue-scattering, Ångström ~1.4, g 0.7) and coarse
 * mineral dust (grey, absorbs blue, g 0.82, lofted higher); surface ozone
 * scales the ozone column a little.
 * @param {AerosolInputs|null|undefined} inputs
 * @param {AtmosphereParams} [base]
 * @returns {AtmosphereParams & {aod: number, dustFraction: number}}
 */
export function getAtmosphereParams(inputs, base = HILLAIRE_EARTH) {
    const cfg = AEROSOL_CONFIG;
    const aerosolAod = clamp(finite(inputs?.aerosolOpticalDepth) ?? cfg.defaultAod, cfg.minAod, cfg.maxAod);
    const haze = clamp(finite(inputs?.weatherHaze) ?? 0, 0, 1);
    // Weather haze is water: cloud droplets and swollen humid aerosol. It is
    // spectrally flat, barely absorbs, and scatters forward, so it greys the
    // sky where smoke would redden it and dust yellow it.
    const hazeAod = Math.min(cfg.maxAod - aerosolAod, haze * cfg.weatherHazeAod);
    const aod = aerosolAod + hazeAod;
    const dustFraction = clamp((finite(inputs?.dust) ?? 0) / cfg.dustSaturation, 0, 1);

    const angstrom = lerp(cfg.angstromFine, cfg.angstromDust, dustFraction);
    const albedo = lerp(cfg.albedoFine, cfg.albedoDust, dustFraction);
    const aerosolHeight = lerp(cfg.scaleHeightFine, cfg.scaleHeightDust, dustFraction);
    const aerosolG = lerp(cfg.gFine, cfg.gDust, dustFraction);
    // One exponential layer carries both; its height and g are the
    // optical-depth-weighted blend.
    const hazeWeight = hazeAod / aod;
    const scaleHeight = lerp(aerosolHeight, cfg.scaleHeightFine, hazeWeight);
    const aerosolExtinction550 = aerosolAod / scaleHeight;
    const hazeExtinction = hazeAod / scaleHeight;

    /** @type {Rgb} */
    const mieScattering = [0, 0, 0];
    /** @type {Rgb} */
    const mieAbsorption = [0, 0, 0];
    for (let i = 0; i < 3; i++) {
        const spectral = Math.pow(cfg.wavelengths[i] / 550, -angstrom);
        const extinction = aerosolExtinction550 * spectral;
        // Dust's iron oxides absorb toward the blue, which is what turns a
        // dusty sky ochre rather than white.
        const blueTilt = i === 2 ? lerp(1, cfg.dustBlueAbsorption, dustFraction) : 1;
        mieScattering[i] = extinction * albedo + hazeExtinction * cfg.hazeAlbedo;
        mieAbsorption[i] = extinction * (1 - albedo) * blueTilt + hazeExtinction * (1 - cfg.hazeAlbedo);
    }

    const ozone = finite(inputs?.ozone);
    const [lo, hi] = cfg.ozoneScaleRange;
    const ozoneScale = ozone == null ? 1 : clamp(1 + (ozone - cfg.ozoneReference) / 400, lo, hi);

    return {
        ...base,
        mieScattering,
        mieAbsorption,
        mieScaleHeight: scaleHeight,
        mieG: lerp(aerosolG, cfg.hazeG, hazeWeight),
        ozoneAbsorption: /** @type {Rgb} */ (base.ozoneAbsorption.map((v) => v * ozoneScale)),
        aod,
        dustFraction
    };
}

/**
 * Stable key for change detection, quantised so tiny drifts do not trigger a
 * LUT recompute.
 * @param {AtmosphereParams} params
 * @returns {string}
 */
export function getAtmosphereParamsKey(params) {
    const q = (/** @type {number} */ v) => Math.round(v * 1e5);
    return [
        ...params.mieScattering,
        ...params.mieAbsorption,
        params.mieScaleHeight,
        params.mieG,
        ...params.ozoneAbsorption,
        ...params.rayleighScattering
    ]
        .map(q)
        .join(',');
}

/**
 * Extinction coefficient (km⁻¹) at an altitude.
 * @param {AtmosphereParams} params
 * @param {number} altitudeKm
 * @returns {Rgb}
 */
export function getExtinctionAt(params, altitudeKm) {
    const h = Math.max(0, altitudeKm);
    const rayleigh = Math.exp(-h / params.rayleighScaleHeight);
    const mie = Math.exp(-h / params.mieScaleHeight);
    const ozone = Math.max(0, 1 - Math.abs(h - params.ozoneCenter) / params.ozoneHalfWidth);
    return /** @type {Rgb} */ (
        [0, 1, 2].map(
            (i) =>
                params.rayleighScattering[i] * rayleigh +
                (params.mieScattering[i] + params.mieAbsorption[i]) * mie +
                params.ozoneAbsorption[i] * ozone
        )
    );
}

/**
 * Distance to the top of the atmosphere along a ray, or -1 if the ray hits the
 * ground first.
 * @param {AtmosphereParams} params
 * @param {number} r Distance from the planet centre, km.
 * @param {number} mu Cosine of the view zenith angle.
 * @returns {number}
 */
function distanceToBoundary(params, r, mu) {
    const groundDisc = r * r * (mu * mu - 1) + params.bottomRadius * params.bottomRadius;
    if (mu < 0 && groundDisc >= 0) return -1;
    const topDisc = r * r * (mu * mu - 1) + params.topRadius * params.topRadius;
    return Math.max(0, -r * mu + Math.sqrt(Math.max(0, topDisc)));
}

/**
 * Transmittance from a point to the top of the atmosphere, integrated
 * numerically (the CPU twin of the GPU transmittance pass). Steps are spaced
 * quadratically so grazing rays resolve the dense lower layers.
 * @param {AtmosphereParams} params
 * @param {number} altitudeKm
 * @param {number} mu Cosine of the zenith angle (1 = straight up).
 * @param {number} [steps]
 * @returns {Rgb} 0 when the ray hits the ground.
 */
export function computeTransmittance(params, altitudeKm, mu, steps = 64) {
    const r = params.bottomRadius + Math.max(0, altitudeKm);
    const length = distanceToBoundary(params, r, mu);
    if (length < 0) return [0, 0, 0];
    const depth = [0, 0, 0];
    let previous = 0;
    for (let i = 1; i <= steps; i++) {
        const t = length * (i / steps) ** 2;
        const mid = (previous + t) / 2;
        const ds = t - previous;
        previous = t;
        const height = Math.sqrt(r * r + mid * mid + 2 * r * mu * mid) - params.bottomRadius;
        const ext = getExtinctionAt(params, height);
        for (let c = 0; c < 3; c++) depth[c] += ext[c] * ds;
    }
    return /** @type {Rgb} */ (depth.map((d) => Math.exp(-d)));
}

export const TRANSMITTANCE_TABLE_SIZE = Object.freeze({ width: 64, height: 16 });

/**
 * Bruneton/Hillaire transmittance-LUT parametrisation, shared with the GPU
 * passes so a CPU lookup and a texel fetch land on the same sample.
 * @param {AtmosphereParams} params
 * @param {number} u 0..1
 * @param {number} v 0..1
 * @returns {{r: number, mu: number}}
 */
export function transmittanceUvToRMu(params, u, v) {
    const R0 = params.bottomRadius;
    const R1 = params.topRadius;
    const H = Math.sqrt(R1 * R1 - R0 * R0);
    const rho = H * v;
    const r = Math.sqrt(rho * rho + R0 * R0);
    const dMin = R1 - r;
    const dMax = rho + H;
    const d = dMin + u * (dMax - dMin);
    const mu = d === 0 ? 1 : clamp((H * H - rho * rho - d * d) / (2 * r * d), -1, 1);
    return { r, mu };
}

/**
 * @param {AtmosphereParams} params
 * @param {number} r
 * @param {number} mu
 * @returns {{u: number, v: number}}
 */
export function rMuToTransmittanceUv(params, r, mu) {
    const R0 = params.bottomRadius;
    const R1 = params.topRadius;
    const H = Math.sqrt(R1 * R1 - R0 * R0);
    const rho = Math.sqrt(Math.max(0, r * r - R0 * R0));
    const disc = r * r * (mu * mu - 1) + R1 * R1;
    const d = Math.max(0, -r * mu + Math.sqrt(Math.max(0, disc)));
    const dMin = R1 - r;
    const dMax = rho + H;
    return { u: dMax > dMin ? (d - dMin) / (dMax - dMin) : 0, v: rho / H };
}

/**
 * @typedef {Object} TransmittanceTable
 * @property {AtmosphereParams} params
 * @property {number} width
 * @property {number} height
 * @property {Float32Array} data RGB triplets, row-major, v rows.
 */

/**
 * Bake the CPU transmittance table (the lights' copy of the GPU LUT).
 * @param {AtmosphereParams} params
 * @param {{width: number, height: number}} [size]
 * @returns {TransmittanceTable}
 */
export function buildTransmittanceTable(params, size = TRANSMITTANCE_TABLE_SIZE) {
    const { width, height } = size;
    const data = new Float32Array(width * height * 3);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const { r, mu } = transmittanceUvToRMu(params, x / (width - 1), y / (height - 1));
            const t = computeTransmittance(params, r - params.bottomRadius, mu, 48);
            data.set(t, (y * width + x) * 3);
        }
    }
    return { params, width, height, data };
}

/**
 * Bilinear lookup in a baked table.
 * @param {TransmittanceTable} table
 * @param {number} altitudeKm
 * @param {number} mu
 * @returns {Rgb}
 */
export function lookupTransmittance(table, altitudeKm, mu) {
    const { params, width, height, data } = table;
    const r = params.bottomRadius + clamp(altitudeKm, 0, params.topRadius - params.bottomRadius);
    // Below the geometric horizon the ray meets the ground.
    const horizonMu = -Math.sqrt(Math.max(0, 1 - (params.bottomRadius / r) ** 2));
    if (mu < horizonMu) return [0, 0, 0];
    const { u, v } = rMuToTransmittanceUv(params, r, mu);
    const fx = clamp(u, 0, 1) * (width - 1);
    const fy = clamp(v, 0, 1) * (height - 1);
    const x0 = Math.floor(fx);
    const y0 = Math.floor(fy);
    const x1 = Math.min(width - 1, x0 + 1);
    const y1 = Math.min(height - 1, y0 + 1);
    const tx = fx - x0;
    const ty = fy - y0;
    /** @type {Rgb} */
    const out = [0, 0, 0];
    for (let c = 0; c < 3; c++) {
        const a = lerp(data[(y0 * width + x0) * 3 + c], data[(y0 * width + x1) * 3 + c], tx);
        const b = lerp(data[(y1 * width + x0) * 3 + c], data[(y1 * width + x1) * 3 + c], tx);
        out[c] = lerp(a, b, ty);
    }
    return out;
}

/** Observer altitude used by every pass: just above the ground. */
export const OBSERVER_ALTITUDE_KM = 0.2;

/** Rec. 709 luminance. @param {Rgb} rgb */
export const luminance = (rgb) => 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];

/**
 * What the lights need from the transmittance LUT for a body at an altitude:
 * luminance transmission normalised to 1 at the zenith (the same contract as
 * `celestialLighting.getAtmosphericTransmission`) and a tint whose brightest
 * channel is 1, so colour and intensity stay separate.
 * @param {TransmittanceTable} table
 * @param {number} altitudeRad
 * @returns {{transmission: number, tint: Rgb, rgb: Rgb}}
 */
export function getBodyTransmittance(table, altitudeRad) {
    const rgb = lookupTransmittance(table, OBSERVER_ALTITUDE_KM, Math.sin(altitudeRad));
    const zenith = lookupTransmittance(table, OBSERVER_ALTITUDE_KM, 1);
    const transmission = clamp(luminance(rgb) / Math.max(1e-6, luminance(zenith)), 0, 1);
    const peak = Math.max(rgb[0], rgb[1], rgb[2]);
    /** @type {Rgb} */
    const tint = peak > 1e-30 ? [rgb[0] / peak, rgb[1] / peak, rgb[2] / peak] : [1, 0.4, 0.2];
    return { transmission, tint, rgb };
}

/**
 * Henyey–Greenstein phase function.
 * @param {number} cosTheta
 * @param {number} g
 */
export function hgPhase(cosTheta, g) {
    const g2 = g * g;
    return (1 - g2) / (4 * Math.PI * Math.pow(1 + g2 - 2 * g * cosTheta, 1.5));
}

/**
 * Single-scattered radiance toward the horizon, averaged over azimuth relative
 * to the sun (the CPU twin of a sky-view row at the horizon). Drives the
 * aerial-perspective fog colour, so the far clouds haze in the sky's own
 * colour. Sun illuminance is 1.
 * @param {TransmittanceTable} table
 * @param {number} sunMu Cosine of the sun's zenith angle.
 * @param {number} [steps]
 * @returns {Rgb}
 */
export function computeHorizonInscatter(table, sunMu, steps = 16) {
    const { params } = table;
    const r0 = params.bottomRadius + OBSERVER_ALTITUDE_KM;
    const length = 120;
    /** @type {Rgb} */
    const out = [0, 0, 0];
    const azimuths = 6;
    for (let a = 0; a < azimuths; a++) {
        const cosTheta = Math.cos(((a + 0.5) / azimuths) * Math.PI) * Math.sqrt(1 - sunMu * sunMu);
        const phaseR = (3 / (16 * Math.PI)) * (1 + cosTheta * cosTheta);
        const phaseM = hgPhase(cosTheta, params.mieG);
        /** @type {Rgb} */
        const throughput = [1, 1, 1];
        for (let i = 0; i < steps; i++) {
            const ds = length / steps;
            const s = (i + 0.5) * ds;
            const r = Math.sqrt(r0 * r0 + s * s);
            const h = r - params.bottomRadius;
            const sunMuHere = (r0 * sunMu) / r;
            const sunT = lookupTransmittance(table, h, sunMuHere);
            const ext = getExtinctionAt(params, h);
            const rayleigh = Math.exp(-h / params.rayleighScaleHeight);
            const mie = Math.exp(-h / params.mieScaleHeight);
            for (let c = 0; c < 3; c++) {
                const scatter =
                    params.rayleighScattering[c] * rayleigh * phaseR + params.mieScattering[c] * mie * phaseM;
                const stepT = Math.exp(-ext[c] * ds);
                const integral = ext[c] > 0 ? (scatter * sunT[c] * (1 - stepT)) / ext[c] : 0;
                out[c] += (throughput[c] * integral) / azimuths;
                throughput[c] *= stepT;
            }
        }
    }
    return out;
}
