/**
 * host.js - The slice of `WeatherService` the helpers under `src/weather/`
 * read and write. It exists only as a type: the helpers take the service (or
 * any object of this shape) as their first argument instead of importing the
 * class, so they stay free of `weather.js` and can be tested with a stub.
 *
 * @typedef {Object} WeatherHost
 * @property {number|null} latitude Active latitude, null before a location is resolved.
 * @property {number|null} longitude Active longitude, null before a location is resolved.
 * @property {string|null} location Display name of the active location.
 * @property {string|null} countryCode ISO 3166-1 alpha-2 of the active location.
 * @property {(url: string|URL, options?: {timeoutMs?: number, signal?: AbortSignal}) => Promise<any>} fetchJSON
 *   Request JSON with the service's timeout (see `net/openMeteoClient.js#fetchJSON`).
 * @property {(key: string, allowExpired?: boolean, ttlMs?: number) => import('../net/weatherCache.js').CacheEntry|null} getFromCache
 *   Read the per-location TTL cache.
 * @property {(key: string, data: any) => import('../net/weatherCache.js').CacheEntry} setCache
 *   Write the per-location TTL cache, tagged with the active lat/lon.
 */

export {};
