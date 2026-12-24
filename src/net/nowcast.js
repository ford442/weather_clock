/**
 * nowcast.js - Short-range precipitation at minute resolution, from Open-Meteo
 * `minutely_15`.
 *
 * Pure apart from the injected `fetchJSON`: no DOM, no Three.js.
 *
 * Each `minutely_15` precipitation value is the sum over the 15 minutes ending
 * at its timestamp. A bucket on the edge of a wet spell that holds less than its
 * wetter neighbour is read as partly wet: it rained at the neighbour's rate for
 * the matching share of the quarter hour. That puts an onset or a stop on a
 * minute (amounts are conserved) instead of on the quarter hour. It is an
 * estimate, and only native 15-minute model regions resolve it; elsewhere
 * Open-Meteo interpolates the hourly series.
 *
 * The request reaches further than the 2 h arrival cue because the future zone
 * samples the weather 3 h ahead of the simulation time.
 */

import { forecastUrl } from './openMeteoClient.js';

const MINUTE_MS = 60 * 1000;

export const NOWCAST_CONFIG = Object.freeze({
    stepMinutes: 15,
    /** 3 h back: the past zone. */
    pastSteps: 12,
    /** 6 h ahead: the future zone's +3 h, with room for the page to sit between refreshes. */
    forecastSteps: 24,
    /** The arrival cue starts building this long before an onset. */
    arrivalLeadMs: 2 * 60 * MINUTE_MS,
    /** ...and lets go over this long once the rain has arrived. */
    arrivalReleaseMs: 15 * MINUTE_MS,
    /** How far into an arriving wet spell to look for its strength. */
    arrivalPeakWindowMs: 30 * MINUTE_MS,
    variables: 'precipitation,rain,showers,snowfall,lightning_potential,cape'
});

/**
 * @param {number|string} lat
 * @param {number|string} lon
 * @returns {URL}
 */
export function nowcastUrl(lat, lon) {
    return forecastUrl(lat, lon, {
        minutely_15: NOWCAST_CONFIG.variables,
        past_minutely_15: NOWCAST_CONFIG.pastSteps,
        forecast_minutely_15: NOWCAST_CONFIG.forecastSteps,
        // Same convention as the hourly timeline, so the two line up.
        timezone: 'auto'
    });
}

/**
 * @typedef {Object} Bucket
 * @property {number} end epoch ms
 * @property {number} rain mm in the 15 minutes before `end`
 * @property {number} snow cm in the 15 minutes before `end`
 */

/** @param {unknown} v @returns {v is number} */
const isNumber = (v) => typeof v === 'number' && Number.isFinite(v);

/**
 * @param {Record<string, any[]>} block the `minutely_15` block
 * @returns {Bucket[]} buckets that carry a precipitation reading, in time order
 */
function readBuckets(block) {
    /** @type {Bucket[]} */
    const buckets = [];
    for (let i = 0; i < block.time.length; i++) {
        const end = new Date(block.time[i]).getTime();
        const rain = block.rain?.[i];
        const showers = block.showers?.[i];
        const snow = block.snowfall?.[i];
        const total = block.precipitation?.[i];
        if (!Number.isFinite(end) || ![rain, showers, snow, total].some(isNumber)) continue;
        const snowCm = isNumber(snow) ? Math.max(0, snow) : 0;
        // Some models carry only the total; with no snow that total is rain.
        let rainMm = (isNumber(rain) ? rain : 0) + (isNumber(showers) ? showers : 0);
        if (!isNumber(rain) && !isNumber(showers) && snowCm === 0 && isNumber(total)) rainMm = total;
        buckets.push({ end, rain: Math.max(0, rainMm), snow: snowCm });
    }
    return buckets;
}

/**
 * Buckets → spans of constant rate, with onset and stop buckets split at the
 * estimated minute.
 * @param {Bucket[]} buckets
 * @returns {NowcastPiece[]}
 */
export function buildPieces(buckets) {
    const stepMs = NOWCAST_CONFIG.stepMinutes * MINUTE_MS;
    const perHour = 60 / NOWCAST_CONFIG.stepMinutes;
    /** @type {NowcastPiece[]} */
    const pieces = [];
    /** @param {Bucket|undefined} b */
    const amount = (b) => (b ? b.rain + b.snow : 0);

    for (let i = 0; i < buckets.length; i++) {
        const bucket = buckets[i];
        const start = bucket.end - stepMs;
        const prev = buckets[i - 1]?.end === start ? buckets[i - 1] : undefined;
        const next = buckets[i + 1]?.end === bucket.end + stepMs ? buckets[i + 1] : undefined;
        const here = amount(bucket);

        if (here <= 0) {
            pieces.push({ start, end: bucket.end, rain: 0, snow: 0 });
            continue;
        }

        const onset = prev !== undefined && amount(prev) <= 0 && amount(next) > here;
        const stop = next !== undefined && amount(next) <= 0 && amount(prev) > here;
        /** @type {number} */
        let minutes = NOWCAST_CONFIG.stepMinutes;
        if (onset || stop) {
            const share = here / amount(onset ? next : prev);
            minutes = Math.min(NOWCAST_CONFIG.stepMinutes, Math.max(1, Math.round(share * NOWCAST_CONFIG.stepMinutes)));
        }
        const scale = (perHour * NOWCAST_CONFIG.stepMinutes) / minutes;
        const wet = { rain: bucket.rain * scale, snow: bucket.snow * scale };
        const span = minutes * MINUTE_MS;

        if (onset && span < stepMs) {
            pieces.push({ start, end: bucket.end - span, rain: 0, snow: 0 });
            pieces.push({ start: bucket.end - span, end: bucket.end, ...wet });
        } else if (stop && span < stepMs) {
            pieces.push({ start, end: start + span, ...wet });
            pieces.push({ start: start + span, end: bucket.end, rain: 0, snow: 0 });
        } else {
            pieces.push({ start, end: bucket.end, ...wet });
        }
    }
    return pieces;
}

/**
 * @param {any} data Open-Meteo forecast response with a `minutely_15` block
 * @param {number} latitude
 * @param {number} longitude
 * @returns {Nowcast|null} null when the response has no usable precipitation
 */
export function parseNowcast(data, latitude, longitude) {
    const block = data?.minutely_15;
    if (!Array.isArray(block?.time)) return null;
    const pieces = buildPieces(readBuckets(block));
    if (pieces.length === 0) return null;

    /** @type {Nowcast['instants']} */
    const instants = [];
    for (let i = 0; i < block.time.length; i++) {
        const time = new Date(block.time[i]).getTime();
        const potential = block.lightning_potential?.[i];
        const cape = block.cape?.[i];
        if (!Number.isFinite(time) || (!isNumber(potential) && !isNumber(cape))) continue;
        instants.push({
            time,
            lightningPotential: isNumber(potential) ? potential : null,
            cape: isNumber(cape) ? cape : null
        });
    }

    return { latitude, longitude, pieces, instants };
}

/**
 * @param {(url: string|URL) => Promise<any>} fetchJSON
 * @param {number} latitude
 * @param {number} longitude
 * @returns {Promise<Nowcast|null>}
 */
export async function fetchNowcast(fetchJSON, latitude, longitude) {
    return parseNowcast(await fetchJSON(nowcastUrl(latitude, longitude)), latitude, longitude);
}

/** @param {NowcastPiece|undefined} p */
const isWet = (p) => p !== undefined && p.rain + p.snow > 0;

/**
 * Precipitation rate at an instant. Onsets and stops are sharp; inside a wet
 * spell the rate eases from one piece's midpoint to the next.
 * @param {Nowcast} nowcast
 * @param {number} t epoch ms
 * @returns {{rain: number, snow: number}|null} mm/h and cm/h; null outside the covered span
 */
export function sampleRates(nowcast, t) {
    const { pieces } = nowcast;
    const i = pieces.findIndex((p) => t >= p.start && t < p.end);
    if (i < 0) return null;
    const piece = pieces[i];
    if (!isWet(piece)) return { rain: 0, snow: 0 };

    const mid = (piece.start + piece.end) / 2;
    const other = pieces[t < mid ? i - 1 : i + 1];
    const contiguous = other && (t < mid ? other.end === piece.start : other.start === piece.end);
    if (!contiguous || !isWet(other)) return { rain: piece.rain, snow: piece.snow };

    const k = (t - mid) / ((other.start + other.end) / 2 - mid);
    return {
        rain: piece.rain + (other.rain - piece.rain) * k,
        snow: piece.snow + (other.snow - piece.snow) * k
    };
}

/**
 * Lightning inputs at an instant, linearly interpolated between readings.
 * @param {Nowcast} nowcast
 * @param {number} t epoch ms
 * @returns {{lightningPotential: number|null, cape: number|null}}
 */
export function sampleInstability(nowcast, t) {
    const { instants } = nowcast;
    for (let i = 0; i < instants.length - 1; i++) {
        const a = instants[i];
        const b = instants[i + 1];
        if (t < a.time || t > b.time) continue;
        const k = (t - a.time) / (b.time - a.time || 1);
        /** @param {number|null} x @param {number|null} y */
        const mix = (x, y) => (x == null ? y : y == null ? x : x + (y - x) * k);
        return { lightningPotential: mix(a.lightningPotential, b.lightningPotential), cape: mix(a.cape, b.cape) };
    }
    return { lightningPotential: null, cape: null };
}

/**
 * Precipitation that is on its way (or has just arrived) at `t`.
 * @param {Nowcast} nowcast
 * @param {number} t epoch ms
 * @returns {{strength: number, rain: number, snow: number, onset: number}|null}
 *   strength 0..1 builds over `arrivalLeadMs` and releases after the onset;
 *   rain (mm/h) and snow (cm/h) are the arriving spell's peak.
 */
export function getArrival(nowcast, t) {
    const { pieces } = nowcast;
    const { arrivalLeadMs, arrivalReleaseMs, arrivalPeakWindowMs } = NOWCAST_CONFIG;
    const dryNow = !isWet(pieces.find((p) => t >= p.start && t < p.end));
    /** @type {{strength: number, rain: number, snow: number, onset: number}|null} */
    let best = null;

    for (let i = 1; i < pieces.length; i++) {
        const piece = pieces[i];
        const prev = pieces[i - 1];
        if (!isWet(piece) || isWet(prev) || prev.end !== piece.start) continue;

        const lead = piece.start - t;
        let strength = 0;
        if (lead > 0 && lead < arrivalLeadMs && dryNow) {
            const x = 1 - lead / arrivalLeadMs;
            strength = x * x * (3 - 2 * x);
        } else if (lead <= 0 && -lead < arrivalReleaseMs) {
            strength = 1 + lead / arrivalReleaseMs;
        }
        if (strength <= (best?.strength ?? 0)) continue;

        let rain = 0;
        let snow = 0;
        for (let j = i; j < pieces.length && isWet(pieces[j]); j++) {
            if (pieces[j].start - piece.start >= arrivalPeakWindowMs) break;
            rain = Math.max(rain, pieces[j].rain);
            snow = Math.max(snow, pieces[j].snow);
        }
        best = { strength, rain, snow, onset: piece.start };
    }
    return best;
}
