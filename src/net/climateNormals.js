/**
 * climateNormals.js - 30-year (1991-2020) daily temperature normals for a place,
 * from the Open-Meteo Archive API (ERA5).
 *
 * One request covers ~11,000 days, which Open-Meteo counts as many calls, so the
 * processed result is kept in localStorage for months and coordinates are rounded
 * to 0.1 degrees: a climate does not change across a city.
 */

import { archiveUrl } from './openMeteoClient.js';
import { TTLCache } from './weatherCache.js';

export const NORMALS_CONFIG = Object.freeze({
    startDate: '1991-01-01',
    endDate: '2020-12-31',
    ttlMs: 180 * 24 * 60 * 60 * 1000,
    storagePrefix: 'weatherclock_normals_v1_',
    maxStorageEntries: 6,
    /** Each calendar day pools its neighbours, ±this many days, across all years. */
    windowDays: 7,
    /** Fewer days with data than this and the answer is not a climate normal. */
    minDays: 3650,
    timeoutMs: 20000
});

const DAYS = 366;

/**
 * Position of a calendar date in a leap year, so 1 March is the same slot every year.
 * @param {string} date `YYYY-MM-DD`
 * @returns {number} 0 (1 Jan) .. 365 (31 Dec)
 */
export function calendarDayIndex(date) {
    const month = Number(date.slice(5, 7));
    const day = Number(date.slice(8, 10));
    return Math.round((Date.UTC(2000, month - 1, day) - Date.UTC(2000, 0, 1)) / 86400000);
}

/**
 * @param {number|string} lat
 * @param {number|string} lon
 * @returns {URL}
 */
export function normalsUrl(lat, lon) {
    return archiveUrl(lat, lon, {
        start_date: NORMALS_CONFIG.startDate,
        end_date: NORMALS_CONFIG.endDate,
        daily: 'temperature_2m_mean,temperature_2m_max,temperature_2m_min',
        timezone: 'auto'
    });
}

/**
 * @param {OpenMeteoTimelineResponse} data archive response with daily temperatures
 * @returns {Climatology|null} keyed 1..366 (`calendarDayIndex + 1`); null without enough data
 */
export function processNormals(data) {
    const daily = data?.daily;
    if (!daily?.time) return null;

    const sums = Array.from({ length: DAYS }, () => ({ n: 0, mean: 0, sq: 0, max: 0, min: 0 }));
    let days = 0;
    for (let i = 0; i < daily.time.length; i++) {
        const mean = daily.temperature_2m_mean?.[i];
        const max = daily.temperature_2m_max?.[i];
        const min = daily.temperature_2m_min?.[i];
        if (mean == null || max == null || min == null) continue;
        const s = sums[calendarDayIndex(daily.time[i])];
        s.n++;
        s.mean += mean;
        s.sq += mean * mean;
        s.max += max;
        s.min += min;
        days++;
    }
    if (days < NORMALS_CONFIG.minDays) return null;

    /** @type {Record<number, ClimatologyDayNormal>} */
    const out = {};
    const { windowDays } = NORMALS_CONFIG;
    for (let d = 0; d < DAYS; d++) {
        const total = { n: 0, mean: 0, sq: 0, max: 0, min: 0 };
        for (let k = -windowDays; k <= windowDays; k++) {
            const s = sums[(d + k + DAYS) % DAYS];
            total.n += s.n;
            total.mean += s.mean;
            total.sq += s.sq;
            total.max += s.max;
            total.min += s.min;
        }
        if (total.n < 2) return null;
        const mean = total.mean / total.n;
        out[d + 1] = {
            mean,
            max: total.max / total.n,
            min: total.min / total.n,
            stdDev: Math.sqrt(Math.max(0, total.sq - total.n * mean * mean) / (total.n - 1))
        };
    }
    return { daily: out, isFallback: false };
}

/** @returns {TTLCache} */
export function createNormalsCache() {
    return new TTLCache({
        storagePrefix: NORMALS_CONFIG.storagePrefix,
        maxStorageEntries: NORMALS_CONFIG.maxStorageEntries,
        defaultTtlMs: NORMALS_CONFIG.ttlMs
    });
}

/** @param {number} v */
const tenth = (v) => Math.round(v * 10) / 10;

/**
 * Cached normals for a place, fetching them on a miss. An expired entry is still
 * served when the refresh fails.
 * @param {(url: string|URL, options?: {timeoutMs?: number}) => Promise<any>} fetchJSON
 * @param {number} lat
 * @param {number} lon
 * @param {TTLCache} cache
 * @returns {Promise<Climatology|null>} null when there is nothing to serve
 */
export async function loadClimateNormals(fetchJSON, lat, lon, cache) {
    const key = `${tenth(lat)}_${tenth(lon)}`;
    const cached = cache.get(key, { allowExpired: true });
    if (cached && Date.now() - cached.timestamp <= NORMALS_CONFIG.ttlMs) return cached.data;

    try {
        const data = await fetchJSON(normalsUrl(tenth(lat), tenth(lon)), { timeoutMs: NORMALS_CONFIG.timeoutMs });
        const normals = processNormals(data);
        if (normals) {
            cache.set(key, normals);
            return normals;
        }
    } catch (error) {
        console.warn('Climate normals fetch failed:', error);
    }
    return cached?.data ?? null;
}
