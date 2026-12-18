import { SCENE_LAYOUT } from '../../scene-layout.js';
import { CATALOG_LAYER_CONFIG } from './catalog-layer.js';
import { PLANET_LAYER_CONFIG } from './planet-layer.js';
import { SATELLITES_HOST_CONFIG } from './satellites-layer.js';

export const STAR_FIELD_CONFIG = Object.freeze({
    radius: SCENE_LAYOUT.starSphere.radius,
    /** Procedural filler stars, so the catalog's ~190 real ones sit in a believable field. */
    faintStarCount: 2200,
    /** Rebuild catalog positions when precession has moved more than about a year. */
    precessionRebuildCenturies: CATALOG_LAYER_CONFIG.precessionRebuildCenturies,
    /** Planets barely move in a minute of simulated time. */
    planetRecomputeMs: PLANET_LAYER_CONFIG.recomputeMs,
    /** Pull live satellite elements at most this often (wall clock); matches the service-worker TTL. */
    satelliteRefreshMs: SATELLITES_HOST_CONFIG.refreshMs,
    /** Default location when the app has no fix yet (New York, matching AstronomyService). */
    defaultLatitude: 40.7128,
    defaultLongitude: -74.006
});

/**
 * How much sky each quality tier can afford.
 *
 * The ~190-star catalog is never trimmed: it is what makes the sky *true*, and
 * 190 points cost nothing. What scales is the procedural filler field — the
 * expensive part — and the constellation scaffolding, which is a second draw
 * call plus a per-frame line rebuild for something that is deliberately drawn
 * at very low opacity anyway. A low-tier machine therefore still gets real
 * stars and real planets in real places, just a thinner sky behind them.
 * The Milky Way band goes with the constellations: it is one draw call, but a
 * large translucent one, and it is never built on a tier that drops it.
 * The aurora curtain follows the same rule.
 *
 * @typedef {{faintStars: number, constellations: boolean, labels: boolean, milkyWay: boolean, aurora: boolean}} SkyQualityTier
 * @type {Readonly<Record<string, SkyQualityTier>>}
 */
export const SKY_QUALITY_TIERS = Object.freeze({
    high: {
        faintStars: STAR_FIELD_CONFIG.faintStarCount,
        constellations: true,
        labels: true,
        milkyWay: true,
        aurora: true
    },
    focused: {
        faintStars: STAR_FIELD_CONFIG.faintStarCount,
        constellations: true,
        labels: true,
        milkyWay: true,
        aurora: true
    },
    medium: { faintStars: 1100, constellations: true, labels: true, milkyWay: true, aurora: true },
    low: { faintStars: 450, constellations: false, labels: false, milkyWay: false, aurora: false },
    thumbnail: { faintStars: 200, constellations: false, labels: false, milkyWay: false, aurora: false }
});

/**
 * @param {string|null|undefined} quality
 * @returns {SkyQualityTier}
 */
export function getSkyQualityTier(quality) {
    return SKY_QUALITY_TIERS[String(quality)] ?? SKY_QUALITY_TIERS.high;
}
