/**
 * Layered clouds from data (#194): Open-Meteo's low / mid / high cover, the
 * lifting condensation level, the freezing level, and the winds aloft,
 * mapped onto the scene's three cloud shells and three temporal zones.
 *
 * Pure: no Three.js, no DOM. The cloud volume (`effects/clouds/`) turns the
 * `CloudField` this module builds into uniforms; the billboard fallback,
 * timeline columns, and forecast vignettes read the same fractions, so every
 * view agrees on what the sky holds.
 */

import { SCENE_LAYOUT } from '../scene-layout.js';
import { createJSOps } from '../webgpu/kernel-ops.js';
import { zoneCoordinateKernel, zoneWeightsKernel } from '../webgpu/materials/cloud-kernels.js';

const SHELLS = SCENE_LAYOUT.clouds;

export const CLOUD_LAYER_CONFIG = Object.freeze({
    /** Espy: the cloud base rises ~125 m per °C of dew-point depression. */
    lclMetresPerDegree: 125,
    /** LCLs below / above these map onto the lowest / highest scene base. */
    lclMin: 200,
    lclMax: 2600,
    /** Base when neither dew point nor humidity is known. */
    defaultBaseMetres: 1000,
    /** Cloud depth of a stratiform vs. a convective low layer, metres. */
    stratusDepth: 650,
    cumulusDepth: 2000,
    /** Precipitating decks, showers, and thunderstorms are deeper. */
    nimbostratusDepth: 1600,
    showerDepth: 3600,
    cumulonimbusDepth: 9500,
    /** Lapse rate (surface → freezing level, °C/km) from stable to unstable. */
    lapseStable: 5.5,
    lapseUnstable: 8.5,
    /** How far the lapse rate may move the code-based convective fraction. */
    lapseInfluence: 0.25,
    /** Winds aloft when the pressure-level fields are missing: × the 10 m wind. */
    windAloftFactor: Object.freeze({ low: 1.8, mid: 2.6, high: 3.4 }),
    /** Drift in scene units/s: base + per km/h, then × the layer factor. */
    driftBase: 0.035,
    driftPerKmh: 0.0026,
    driftLayerFactor: Object.freeze({ low: 1, mid: 1.3, high: 1.7 }),
    /** Extinction per scene unit at density 1. */
    sigma: Object.freeze({ low: 3.2, mid: 1.4, high: 0.6 })
});

/** @typedef {'low'|'mid'|'high'} CloudLayerName */

/**
 * @typedef {Object} CloudLayerWind
 * @property {number} speed  km/h
 * @property {number} direction  Degrees the wind blows *from* (meteorological).
 * @property {boolean} measured  False when estimated from the 10 m wind.
 */

/**
 * Per-zone values are `[past, current, future]`.
 * @typedef {Object} CloudField
 * @property {'layers'|'derived'} source  'layers' when any zone carried Open-Meteo's split.
 * @property {{coverage: number[], base: number[], top: number[], convective: number[], ice: number[], sigma: number}} low
 * @property {{coverage: number[], base: number, top: number, convective: number[], sigma: number}} mid
 * @property {{coverage: number[], base: number, top: number, sigma: number}} high
 * @property {{low: CloudLayerWind, mid: CloudLayerWind, high: CloudLayerWind}} winds  From the present zone.
 */

/**
 * @param {number} v
 * @param {number} lo
 * @param {number} hi
 */
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
/** @param {unknown} v @returns {v is number} */
const finite = (v) => typeof v === 'number' && Number.isFinite(v);
/**
 * @param {number} e0
 * @param {number} e1
 * @param {number} x
 */
const smoothstep = (e0, e1, x) => {
    const t = clamp((x - e0) / (e1 - e0), 0, 1);
    return t * t * (3 - 2 * t);
};

/** @param {number} code */
const isThunder = (code) => code >= 95;
/** @param {number} code */
const isShower = (code) => code >= 80 && code <= 86;
/** @param {number} code */
const isFog = (code) => code === 45 || code === 48;
/** @param {number} code */
const isSteadyPrecip = (code) => code >= 51 && code <= 77;

/**
 * True when the snapshot carries any of Open-Meteo's layer cover fields.
 * @param {WeatherSnapshot|null|undefined} snap
 */
export function hasLayerData(snap) {
    return !!snap && (finite(snap.cloudCoverLow) || finite(snap.cloudCoverMid) || finite(snap.cloudCoverHigh));
}

/**
 * A plausible low / mid / high split from the weather code and total cover,
 * for archive rows, debug weather, and anything else without the layer fields.
 * @param {number} code
 * @param {number} cover 0–1
 * @returns {CloudLayerFractions}
 */
export function deriveLayerFractions(code, cover) {
    const c = clamp(cover, 0, 1);
    if (isFog(code)) return { low: Math.max(c, 0.9), mid: 0, high: 0 };
    if (isThunder(code)) return { low: c * 0.9, mid: c * 0.6, high: c * 0.65 };
    if (isShower(code)) return { low: c * 0.85, mid: c * 0.4, high: c * 0.3 };
    if (isSteadyPrecip(code)) return { low: c, mid: c * 0.8, high: c * 0.3 };
    if (code === 3) return { low: c, mid: c * 0.6, high: c * 0.2 };
    if (code === 2) return { low: c * 0.7, mid: c * 0.25, high: c * 0.3 };
    if (code === 1) return { low: c * 0.45, mid: 0, high: c * 0.55 };
    return { low: c * 0.25, mid: 0, high: c * 0.5 };
}

/**
 * Low / mid / high cover as 0–1 fractions: Open-Meteo's own split when the
 * snapshot has it (a missing layer then means none), otherwise derived.
 * @param {WeatherSnapshot|null|undefined} snap
 * @returns {CloudLayerFractions}
 */
export function getLayerFractions(snap) {
    if (!snap) return { low: 0, mid: 0, high: 0 };
    if (hasLayerData(snap)) {
        return {
            low: clamp((snap.cloudCoverLow ?? 0) / 100, 0, 1),
            mid: clamp((snap.cloudCoverMid ?? 0) / 100, 0, 1),
            high: clamp((snap.cloudCoverHigh ?? 0) / 100, 0, 1)
        };
    }
    return deriveLayerFractions(snap.weatherCode ?? 0, (snap.cloudCover ?? 0) / 100);
}

/**
 * How convective (heaped, towering) the low layer is, 0–1: from the weather
 * code, damped when a full low deck has capped it, and nudged by the lapse
 * rate between the surface and the freezing level when both are known.
 * @param {WeatherSnapshot|null|undefined} snap
 * @param {CloudLayerFractions} [fractions]
 */
export function getConvectiveFraction(snap, fractions = getLayerFractions(snap)) {
    if (!snap) return 0.5;
    const code = snap.weatherCode ?? 0;
    let convective;
    if (isThunder(code)) convective = 1;
    else if (isShower(code)) convective = 0.8;
    else if (isFog(code)) convective = 0;
    else if (code === 3 || isSteadyPrecip(code)) convective = 0.15;
    else convective = 0.7; // fair-weather cumulus
    convective *= 1 - 0.6 * smoothstep(0.75, 1, fractions.low) * (isThunder(code) ? 0 : 1);
    const { lapseStable, lapseUnstable, lapseInfluence } = CLOUD_LAYER_CONFIG;
    if (finite(snap.temp) && finite(snap.freezingLevel) && snap.freezingLevel > 100 && !isFog(code)) {
        const lapse = snap.temp / (snap.freezingLevel / 1000);
        convective += lapseInfluence * (2 * smoothstep(lapseStable, lapseUnstable, lapse) - 1);
    }
    return clamp(convective, 0, 1);
}

/**
 * Height of the cloud base above ground, metres: the lifting condensation
 * level from the dew-point depression, else a humidity rule of thumb
 * (1 °C of depression per 5 % below saturation), else a default.
 * @param {WeatherSnapshot|null|undefined} snap
 */
export function getCloudBaseMetres(snap) {
    const { lclMetresPerDegree, lclMin, lclMax, defaultBaseMetres } = CLOUD_LAYER_CONFIG;
    if (!snap) return defaultBaseMetres;
    if (isFog(snap.weatherCode ?? 0)) return lclMin;
    let depression = null;
    if (finite(snap.temp) && finite(snap.dewPoint)) depression = snap.temp - snap.dewPoint;
    else if (finite(snap.humidity)) depression = (100 - snap.humidity) / 5;
    if (depression === null) return defaultBaseMetres;
    return clamp(lclMetresPerDegree * Math.max(0, depression), lclMin, lclMax);
}

/**
 * The low layer's depth in metres, from how convective it is and what the
 * weather code says is falling out of it.
 * @param {number} code
 * @param {number} convective
 */
export function getLowLayerDepthMetres(code, convective) {
    const c = CLOUD_LAYER_CONFIG;
    let depth = c.stratusDepth + (c.cumulusDepth - c.stratusDepth) * convective;
    if (isSteadyPrecip(code)) depth = Math.max(depth, c.nimbostratusDepth);
    if (isShower(code)) depth = Math.max(depth, c.showerDepth * Math.max(convective, 0.5));
    if (isThunder(code)) depth = Math.max(depth, c.cumulonimbusDepth * Math.max(convective, 0.6));
    return depth;
}

/**
 * One zone's low layer in scene units (`h` of the curved shells).
 * @param {WeatherSnapshot|null|undefined} snap
 * @returns {{coverage: number, base: number, top: number, convective: number, ice: number, fractions: CloudLayerFractions}}
 */
export function getLowLayerGeometry(snap) {
    const fractions = getLayerFractions(snap);
    const convective = getConvectiveFraction(snap, fractions);
    const code = snap?.weatherCode ?? 0;
    const baseMetres = getCloudBaseMetres(snap);
    const { lclMin, lclMax } = CLOUD_LAYER_CONFIG;
    const { baseMin, baseMax, unitsPerMetre, towerTop } = SHELLS.low;
    const base = baseMin + (baseMax - baseMin) * clamp((baseMetres - lclMin) / (lclMax - lclMin), 0, 1);
    const depthMetres = getLowLayerDepthMetres(code, convective);
    const top = Math.min(towerTop, base + depthMetres * unitsPerMetre);
    // The part of the cloud above the freezing level glaciates: fibrous, less eroded.
    let ice = isThunder(code) ? 0.5 : 0;
    if (finite(snap?.freezingLevel)) {
        const topMetres = baseMetres + depthMetres;
        ice = clamp((topMetres - /** @type {number} */ (snap?.freezingLevel)) / Math.max(depthMetres, 1), 0, 1);
    }
    return { coverage: fractions.low, base, top, convective, ice, fractions };
}

/**
 * Winds driving each layer: 850 / 500 / 250 hPa when Open-Meteo sent them,
 * else the 10 m wind scaled up the way wind usually strengthens with height.
 * @param {WeatherSnapshot|null|undefined} snap
 * @returns {{low: CloudLayerWind, mid: CloudLayerWind, high: CloudLayerWind}}
 */
export function getLayerWinds(snap) {
    const surfaceSpeed = finite(snap?.windSpeed) ? /** @type {number} */ (snap?.windSpeed) : 0;
    const surfaceDir = finite(snap?.windDirection) ? /** @type {number} */ (snap?.windDirection) : 270;
    const factor = CLOUD_LAYER_CONFIG.windAloftFactor;
    /**
     * @param {number|undefined} speed
     * @param {number|undefined} direction
     * @param {number} scale
     * @returns {CloudLayerWind}
     */
    const pick = (speed, direction, scale) => ({
        speed: finite(speed) ? speed : surfaceSpeed * scale,
        direction: finite(direction) ? direction : surfaceDir,
        measured: finite(speed)
    });
    return {
        low: pick(snap?.windSpeed850, snap?.windDirection850, factor.low),
        mid: pick(snap?.windSpeed500, snap?.windDirection500, factor.mid),
        high: pick(snap?.windSpeed250, snap?.windDirection250, factor.high)
    };
}

/**
 * Drift velocity of a layer's noise, scene units/s. The wind sets the speed
 * and the cross-scene (z) heading, but x always runs toward −X: time flows
 * leftward, so a layer can be pushed along faster or slower by its wind and
 * never backward. `narrativeDrift` (≤ 0) is the temporal narrative's baseline.
 * @param {CloudLayerWind} wind
 * @param {number} narrativeDrift
 * @param {CloudLayerName} layer
 * @returns {{x: number, z: number}}
 */
export function layerDrift(wind, narrativeDrift, layer) {
    const c = CLOUD_LAYER_CONFIG;
    const rate = (c.driftBase + c.driftPerKmh * Math.max(0, wind.speed)) * c.driftLayerFactor[layer];
    const rad = (wind.direction * Math.PI) / 180;
    // Blowing *from* `direction`: toward (east, north) = (−sin, −cos); scene x = east, z = north.
    const towardX = -Math.sin(rad);
    const towardZ = -Math.cos(rad);
    return { x: Math.min(0, narrativeDrift) - Math.abs(towardX) * rate, z: towardZ * rate };
}

const JS_OPS = createJSOps();

/**
 * Past / present / future weights at a world point (the cloud volume's
 * weather map, run on the CPU): the zone coordinate fans out behind the dial
 * and the blend straddles each boundary by `CLOUD_ZONE_OVERLAP`.
 * @param {number} x
 * @param {number} [z]
 * @param {number} [overlap]
 * @returns {[number, number, number]}
 */
export function zoneWeightsAt(x, z = 0, overlap = SHELLS.zoneOverlap) {
    const zx = zoneCoordinateKernel(JS_OPS, [x, 0, z]);
    return /** @type {[number, number, number]} */ (zoneWeightsKernel(JS_OPS, zx, overlap));
}

/**
 * Build the whole cloud field from the three zone snapshots.
 * @param {WeatherSnapshot|null|undefined} past
 * @param {WeatherSnapshot|null|undefined} current
 * @param {WeatherSnapshot|null|undefined} forecast
 * @returns {CloudField}
 */
export function buildCloudField(past, current, forecast) {
    const zones = [past, current, forecast];
    const lows = zones.map(getLowLayerGeometry);
    const sigma = CLOUD_LAYER_CONFIG.sigma;
    return {
        source: zones.some(hasLayerData) ? 'layers' : 'derived',
        low: {
            coverage: lows.map((l) => l.coverage),
            base: lows.map((l) => l.base),
            top: lows.map((l) => l.top),
            convective: lows.map((l) => l.convective),
            ice: lows.map((l) => l.ice),
            sigma: sigma.low
        },
        mid: {
            coverage: lows.map((l) => l.fractions.mid),
            base: SHELLS.mid.base,
            top: SHELLS.mid.base + SHELLS.mid.thickness,
            // Altocumulus when the air below is convective, altostratus otherwise.
            convective: lows.map((l) => l.convective * 0.55),
            sigma: sigma.mid
        },
        high: {
            coverage: lows.map((l) => l.fractions.high),
            base: SHELLS.high.base,
            top: SHELLS.high.base + SHELLS.high.thickness,
            sigma: sigma.high
        },
        winds: getLayerWinds(current)
    };
}

/**
 * Coverage of one layer at a world point, through the zone weights — what the
 * shader's weather map computes.
 * @param {CloudField} field
 * @param {CloudLayerName} layer
 * @param {number} x
 * @param {number} [z]
 */
export function coverageAt(field, layer, x, z = 0) {
    const w = zoneWeightsAt(x, z);
    const cov = field[layer].coverage;
    return w[0] * cov[0] + w[1] * cov[1] + w[2] * cov[2];
}

/**
 * Mean layer fractions over a set of hourly points (a day in the timeline or
 * the forecast strip). Points without the layer fields are skipped; null
 * when none had them.
 * @param {Array<{cloudCoverLow?: number|null, cloudCoverMid?: number|null, cloudCoverHigh?: number|null}>} points
 * @returns {CloudLayerFractions|null}
 */
export function meanCloudLayers(points) {
    let n = 0;
    let low = 0;
    let mid = 0;
    let high = 0;
    for (const p of points || []) {
        if (!p || !(finite(p.cloudCoverLow) || finite(p.cloudCoverMid) || finite(p.cloudCoverHigh))) continue;
        n++;
        low += p.cloudCoverLow ?? 0;
        mid += p.cloudCoverMid ?? 0;
        high += p.cloudCoverHigh ?? 0;
    }
    if (!n) return null;
    return { low: clamp(low / n / 100, 0, 1), mid: clamp(mid / n / 100, 0, 1), high: clamp(high / n / 100, 0, 1) };
}

/**
 * The billboard fallback's cumulus / stratus / cirrus cover (0–100) from the
 * layer split: cumulus is the convective part of the low layer, stratus the
 * rest of it plus the mid deck, cirrus the high layer.
 * @param {CloudLayerFractions} fractions
 * @param {number} convective
 * @returns {{cumulus: number, stratus: number, cirrus: number}}
 */
export function billboardCoversFromLayers(fractions, convective) {
    const c = clamp(convective, 0, 1);
    return {
        cumulus: clamp(fractions.low * c * 100, 0, 100),
        stratus: clamp((fractions.low * (1 - c) + fractions.mid * 0.8) * 100, 0, 100),
        cirrus: clamp(fractions.high * 100, 0, 100)
    };
}
