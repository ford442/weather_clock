/**
 * cache.js - Per-location weather cache policy and the stale / last-known-good
 * fallback glue.
 *
 * The TTL cache itself is `net/weatherCache.js#TTLCache`; this module owns the
 * constants and key format `WeatherService` uses with it, and decides what to
 * show when a live fetch fails: the active location's cache entry (any age),
 * else the last-known-good snapshot of any location (`net/lastKnownGood.js`).
 */

import { TTLCache } from '../net/weatherCache.js';
import { saveLastKnownGood, loadLastKnownGood, reviveWeatherDates } from '../net/lastKnownGood.js';
import { isOffline } from '../net/openMeteoClient.js';

// localStorage is shared by the whole origin (other apps on the same host
// included), so the weather cache must stay bounded rather than growing
// forever as the user visits new locations.
export const CACHE_STORAGE_PREFIX = 'weatherclock_cache_v1_';
export const MAX_CACHE_ENTRIES = 24;
/** Default freshness window for a cache read. */
export const DEFAULT_CACHE_TTL_MS = 60 * 60 * 1000;

/** @returns {TTLCache} the localStorage-backed cache a `WeatherService` owns */
export function createWeatherCacheStore() {
    return new TTLCache({ storagePrefix: CACHE_STORAGE_PREFIX, maxStorageEntries: MAX_CACHE_ENTRIES });
}

/**
 * Cache key for a place and payload type. Coordinates are rounded to 0.01 degrees
 * so GPS jitter does not fragment the cache.
 * @param {number|null} lat
 * @param {number|null} lon
 * @param {string} [type] payload kind, e.g. 'weather', 'alerts', 'daily_10'
 * @returns {string}
 */
export function buildCacheKey(lat, lon, type = 'weather') {
    const roundedLat = Math.round((lat ?? 0) * 100) / 100;
    const roundedLon = Math.round((lon ?? 0) * 100) / 100;
    return `weatherclock_${roundedLat}_${roundedLon}_${type}`;
}

/**
 * The best payload to show when live weather is unavailable, or null.
 * Prefers the cache entry for the active location (any age); otherwise falls
 * back to the last-known-good snapshot, which may be for a different place —
 * `data.location` always names the place the numbers are for.
 * @param {import('./host.js').WeatherHost} host
 * @param {unknown} [liveError] why the live fetch failed, kept on the result as `liveError`
 * @returns {WeatherData|null}
 */
export function loadStaleWeather(host, liveError) {
    /** @type {{data: WeatherData, timestamp: number}|null} */
    let source = host.getFromCache(buildCacheKey(host.latitude, host.longitude), true);
    if (!source) {
        const snapshot = loadLastKnownGood();
        if (snapshot) source = { data: snapshot.data, timestamp: snapshot.savedAt };
    }
    if (!source) return null;

    const failure = /** @type {{isOffline?: boolean}|null|undefined} */ (liveError);
    return {
        ...reviveWeatherDates(source.data),
        isCached: true,
        isOffline: failure?.isOffline === true || isOffline(),
        cachedAt: source.timestamp,
        ...(liveError instanceof Error ? { liveError } : {})
    };
}

/**
 * Record a successful live payload as the any-location backstop.
 * @param {import('./host.js').WeatherHost} host
 * @param {WeatherData} data
 */
export function rememberLastGood(host, data) {
    saveLastKnownGood(data, {
        lat: host.latitude,
        lon: host.longitude,
        location: host.location,
        countryCode: host.countryCode
    });
}
