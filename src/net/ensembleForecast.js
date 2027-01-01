/**
 * ensembleForecast.js - How sure the forecast is: the ECMWF ensemble's 51 members
 * from the Open-Meteo Ensemble API, reduced to a median and a 10-90 % range.
 *
 * Source evaluation, limits and the data contract: docs/ENSEMBLE_FORECAST.md.
 *
 * Everything here is best-effort. Anything missing, stale or malformed becomes
 * `null`, which the timeline draws as no band at all, never as a narrow one.
 */

import { ensembleUrl } from './openMeteoClient.js';
import { TTLCache } from './weatherCache.js';

const HOUR_MS = 60 * 60 * 1000;

export const ENSEMBLE_CONFIG = Object.freeze({
    model: 'ecmwf_ifs025_ensemble',
    lowQuantile: 0.1,
    highQuantile: 0.9,
    /** Fewer members than this cannot support a 10th and a 90th percentile. */
    minMembers: 20,
    /** Hours a local day needs before its highs and lows mean anything (23 = a DST day). */
    minDayHours: 23,
    /** Anything outside is a broken value, not weather (°C). */
    minTempC: -95,
    maxTempC: 65,
    /** The model runs every 6 h. */
    ttlMs: 3 * HOUR_MS,
    /** A failed refresh may reuse a copy up to this old. Older is dropped. */
    maxStaleMs: 12 * HOUR_MS,
    /** The timeline waits for this request, so it gives up early. */
    timeoutMs: 5000
});

const MEMBER_KEY = /^temperature_2m(_member\d+)?$/;
const LOCAL_HOUR = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;

/** @returns {TTLCache} Memory only, and holding the reduced ranges rather than the 51 series. */
export function createEnsembleCache() {
    return new TTLCache({ defaultTtlMs: ENSEMBLE_CONFIG.ttlMs });
}

/**
 * Linear-interpolation quantile of an ascending array.
 * @param {number[]} sorted non-empty, ascending
 * @param {number} q 0..1
 */
export function quantile(sorted, q) {
    const at = (sorted.length - 1) * q;
    const i = Math.floor(at);
    const next = sorted[Math.min(i + 1, sorted.length - 1)];
    return sorted[i] + (next - sorted[i]) * (at - i);
}

/**
 * @param {number[]} values one value per member
 * @returns {EnsembleRange|null} null with too few members
 */
export function summarizeMembers(values) {
    if (values.length < ENSEMBLE_CONFIG.minMembers) return null;
    const sorted = [...values].sort((a, b) => a - b);
    return {
        low: quantile(sorted, ENSEMBLE_CONFIG.lowQuantile),
        median: quantile(sorted, 0.5),
        high: quantile(sorted, ENSEMBLE_CONFIG.highQuantile),
        members: sorted.length
    };
}

/** @param {unknown} v */
const plausible = (v) =>
    typeof v === 'number' && v >= ENSEMBLE_CONFIG.minTempC && v <= ENSEMBLE_CONFIG.maxTempC ? v : null;

/**
 * Validate an Ensemble API payload and reduce it to ranges per hour and per day.
 *
 * Times stay the location-local strings Open-Meteo sends, the same ones the
 * timeline is keyed by, so no `Date` (and no browser time zone) is involved.
 * A day's range is taken over each member's own high and low. The quantiles of
 * the hours would understate it, since members peak at different hours.
 *
 * @param {any} payload
 * @returns {EnsembleRanges|null} null when the payload cannot be trusted
 */
export function processEnsemble(payload) {
    const hourly = payload?.hourly;
    const times = hourly?.time;
    const offset = payload?.utc_offset_seconds;
    if (!Array.isArray(times) || times.length === 0 || !Number.isFinite(offset)) return null;
    if (payload.hourly_units?.temperature_2m !== '°C') return null;
    for (let i = 0; i < times.length; i++) {
        if (typeof times[i] !== 'string' || !LOCAL_HOUR.test(times[i])) return null;
        if (i > 0 && times[i] <= times[i - 1]) return null;
    }

    /** @type {(number|null)[][]} */
    const members = Object.keys(hourly)
        .filter((key) => MEMBER_KEY.test(key) && Array.isArray(hourly[key]) && hourly[key].length === times.length)
        .map((key) => hourly[key].map(plausible));
    if (members.length < ENSEMBLE_CONFIG.minMembers) return null;

    /** @type {Record<string, EnsembleRange>} */
    const byHour = {};
    /** @type {Map<string, number[]>} */
    const rowsByDay = new Map();
    let membersDiffer = false;
    times.forEach((/** @type {string} */ time, /** @type {number} */ i) => {
        const values = /** @type {number[]} */ (members.map((m) => m[i]).filter((v) => v !== null));
        membersDiffer ||= values.some((v) => v !== values[0]);
        const range = summarizeMembers(values);
        if (range) byHour[time] = range;

        const date = time.slice(0, 10);
        const rows = rowsByDay.get(date);
        if (rows) rows.push(i);
        else rowsByDay.set(date, [i]);
    });
    // One run repeated under 51 names is not certainty.
    if (!membersDiffer) return null;

    /** @type {Record<string, {max: EnsembleRange, min: EnsembleRange}>} */
    const byDay = {};
    for (const [date, rows] of rowsByDay) {
        if (rows.length < ENSEMBLE_CONFIG.minDayHours) continue;
        const highs = [];
        const lows = [];
        for (const member of members) {
            const day = rows.map((i) => member[i]);
            // A member missing hours may be missing its peak.
            if (day.includes(null)) continue;
            const complete = /** @type {number[]} */ (day);
            highs.push(Math.max(...complete));
            lows.push(Math.min(...complete));
        }
        const max = summarizeMembers(highs);
        const min = summarizeMembers(lows);
        if (max && min) byDay[date] = { max, min };
    }

    return { utcOffsetSeconds: offset, hourly: byHour, daily: byDay };
}

/**
 * Cached ranges for a place and date range, fetching on a miss.
 * @param {(url: string|URL, options?: {timeoutMs?: number}) => Promise<any>} fetchJSON
 * @param {number} lat
 * @param {number} lon
 * @param {{start: string, end: string}} dates inclusive, `YYYY-MM-DD` in the location's time zone
 * @param {TTLCache} cache
 * @returns {Promise<EnsembleRanges|null>} null when there is nothing fit to draw
 */
export async function loadEnsembleRanges(fetchJSON, lat, lon, { start, end }, cache) {
    const key = `${Number(lat).toFixed(2)}_${Number(lon).toFixed(2)}_${start}_${end}`;
    const cached = cache.get(key, { allowExpired: true });
    const age = cached ? Date.now() - cached.timestamp : Infinity;
    if (cached && age <= ENSEMBLE_CONFIG.ttlMs) return cached.data;

    try {
        const url = ensembleUrl(lat, lon, {
            models: ENSEMBLE_CONFIG.model,
            hourly: 'temperature_2m',
            start_date: start,
            end_date: end,
            timezone: 'auto'
        });
        const ranges = processEnsemble(await fetchJSON(url, { timeoutMs: ENSEMBLE_CONFIG.timeoutMs }));
        if (ranges) {
            cache.set(key, ranges);
            return ranges;
        }
        console.warn('Ensemble forecast ignored: unusable payload');
    } catch (error) {
        console.warn('Ensemble forecast fetch failed:', error);
    }
    return cached && age <= ENSEMBLE_CONFIG.maxStaleMs ? cached.data : null;
}

/** @param {number[]} values non-empty */
const median = (values) =>
    quantile(
        [...values].sort((a, b) => a - b),
        0.5
    );

/**
 * Attach the ranges to forecast days: `hourly[].tempRange` is the ensemble as it
 * came, `uncertainty` is the day's high and low range in the app's own forecast terms.
 *
 * The two models differ by a local offset (a 25 km cell against a downscaled
 * forecast, several degrees on a coast). The typical offset over the days is
 * removed, for highs and lows separately. What is left is real disagreement, so
 * the range is then widened to reach the forecast the column shows.
 *
 * @param {TimelineDayData[]} days mutated in place
 * @param {EnsembleRanges} ranges
 */
export function applyEnsembleRanges(days, ranges) {
    const matched = [];
    for (const day of days) {
        if (day.type !== 'forecast') continue;
        for (const hour of day.hourly ?? []) {
            const range = ranges.hourly[hour.time];
            if (range) hour.tempRange = range;
        }
        const ensemble = ranges.daily[day.date];
        if (!ensemble || !Number.isFinite(day.tempMax) || !Number.isFinite(day.tempMin)) continue;
        const high = /** @type {number} */ (day.tempMax);
        const low = /** @type {number} */ (day.tempMin);
        matched.push({ day, high, low, ensemble });
    }
    if (matched.length === 0) return;

    const highOffset = median(matched.map((m) => m.high - m.ensemble.max.median));
    const lowOffset = median(matched.map((m) => m.low - m.ensemble.min.median));

    /**
     * @param {EnsembleRange} range
     * @param {number} offset
     * @param {number} forecast
     * @returns {EnsembleRange}
     */
    const inForecastTerms = (range, offset, forecast) => ({
        low: Math.min(range.low + offset, forecast),
        median: range.median + offset,
        high: Math.max(range.high + offset, forecast),
        members: range.members
    });
    for (const { day, high, low, ensemble } of matched) {
        day.uncertainty = {
            max: inForecastTerms(ensemble.max, highOffset, high),
            min: inForecastTerms(ensemble.min, lowOffset, low)
        };
    }
}
