/**
 * weather.js - `WeatherService`: the one object the app talks to for weather
 * data, location, units, and the localStorage-backed cache.
 *
 * The class holds the state (location, units, cache store, timeouts) and keeps
 * the public API; the work lives in focused modules under `src/weather/`:
 *  - `weather/fetch.js`     Open-Meteo forecast + archive requests, timeline, retry schedule
 *  - `weather/cache.js`     cache keys / constants, stale and last-known-good fallback
 *  - `weather/geocode.js`   geolocation, Nominatim search and reverse geocoding
 *  - `weather/analytics.js` year-ago, nearby, and forecast-accuracy analytics
 *  - `weather/feeds.js`     air quality, NWS alerts, and the daily forecast
 *  - `weather/conditions.js` weather-code descriptions and nearest-hour lookup
 */

import { WeatherServiceError, fetchJSON, isRetryableError, isOffline, alertsUrl } from './net/openMeteoClient.js';
import { getRepresentativeTimeForDay } from './dailyForecast.js';
import { getWeatherDescription, findClosestHourIndex } from './weather/conditions.js';
import {
    DEFAULT_CACHE_TTL_MS,
    createWeatherCacheStore,
    buildCacheKey,
    loadStaleWeather,
    rememberLastGood
} from './weather/cache.js';
import { fetchWeatherSnapshot, fetchWithRetry, parseHourlyPoint } from './weather/fetch.js';
import {
    DEFAULT_LOCATION,
    DEFAULT_LOCATION_NAME,
    searchPlaces,
    reverseGeocodePlace,
    locateUser
} from './weather/geocode.js';
import { fetchHistoricalYearAgo, fetchRegionalWeather, getPredictionAccuracy } from './weather/analytics.js';
import { fetchAirQuality, fetchAlerts, fetchDailyForecast } from './weather/feeds.js';
import { fetchNowcast } from './net/nowcast.js';

export { WeatherServiceError, DEFAULT_LOCATION_NAME };

export class WeatherService {
    /**
     * @param {{ timeoutMs?: number, retryDelaysMs?: number[] }} [options]
     */
    constructor({ timeoutMs = 10000, retryDelaysMs = [2000, 4000, 8000] } = {}) {
        /** @type {number|null} */
        this.latitude = null;
        /** @type {number|null} */
        this.longitude = null;
        /** @type {string|null} */
        this.location = null;
        /** @type {'metric'|'imperial'} */
        this.unit = 'imperial'; // Default to Fahrenheit
        /** @type {'metric'|'imperial'} */
        this.windUnit = 'metric'; // 'metric' = km/h, 'imperial' = mph
        /** @type {string|null} ISO 3166-1 alpha-2 of the active location; picks the AQI scale. */
        this.countryCode = null;
        /** @type {LocationStatus|null} How the active location was last resolved; null before the first getLocation(). */
        this.locationStatus = null;
        /** @type {import('./net/weatherCache.js').TTLCache} */
        this._cacheStore = createWeatherCacheStore();
        this.cache = this._cacheStore.memory;
        this.timeoutMs = timeoutMs;
        this.retryDelaysMs = retryDelaysMs;
        /** @type {AbortController|null} */
        this.searchController = null;
    }

    /**
     * Request JSON with this service's timeout.
     * @param {string|URL} url
     * @param {{timeoutMs?: number, signal?: AbortSignal}} [options]
     * @returns {Promise<any>}
     */
    async fetchJSON(url, { timeoutMs = this.timeoutMs, signal } = {}) {
        return fetchJSON(url, { timeoutMs, signal });
    }

    /**
     * @param {FetchWeatherOptions} [options]
     * @returns {Promise<WeatherData>}
     */
    async initialize(options) {
        await this.getLocation();
        return await this.fetchWeather(options);
    }

    /** @returns {'metric'|'imperial'} */
    toggleUnit() {
        this.unit = this.unit === 'metric' ? 'imperial' : 'metric';
        return this.unit;
    }

    /**
     * @param {number} celsius
     * @returns {number}
     */
    convertTemp(celsius) {
        if (this.unit === 'metric') return celsius;
        return (celsius * 9) / 5 + 32;
    }

    /** @param {'metric'|'imperial'} unit */
    setWindUnit(unit) {
        this.windUnit = unit; // 'metric' or 'imperial'
    }

    /**
     * @param {number} kmh
     * @returns {{value: number, unit: string}}
     */
    convertWind(kmh) {
        if (this.windUnit === 'imperial') {
            return { value: Math.round(kmh * 0.621371), unit: 'mph' };
        }
        return { value: Math.round(kmh), unit: 'km/h' };
    }

    // ── Location (weather/geocode.js) ──────────────────────────────────

    /**
     * @param {string} query
     * @returns {Promise<import('./weather/geocode.js').GeocodeResult[]>}
     */
    async searchLocation(query) {
        this.searchController?.abort();
        const controller = new AbortController();
        this.searchController = controller;

        try {
            return await searchPlaces((url, options) => this.fetchJSON(url, options), query, controller.signal);
        } finally {
            if (this.searchController === controller) this.searchController = null;
        }
    }

    /**
     * @param {number|string} lat
     * @param {number|string} lon
     * @param {string} name
     */
    setManualLocation(lat, lon, name) {
        this.latitude = Number(lat);
        this.longitude = Number(lon);
        this.location = name;
    }

    /**
     * Resolve lat/lon via geolocation. Never throws: when the browser can't (or
     * won't) say where the user is, the current location is kept (or New York
     * on a cold start) and `locationStatus` records why, so the UI can explain.
     *
     * Unless `userInitiated`, a still-undecided permission is not requested —
     * a prompt nobody asked for reads as a hang. The UI offers a "Use my
     * location" button instead, and the click passes `userInitiated`.
     * @param {{ userInitiated?: boolean }} [options]
     * @returns {Promise<LocationStatus>}
     */
    async getLocation({ userInitiated = false } = {}) {
        const fix = await locateUser({ userInitiated });
        if (!fix.ok) return this.#useFallbackLocation(fix.reason);

        this.latitude = fix.latitude;
        this.longitude = fix.longitude;
        try {
            this.location = await this.reverseGeocode(this.latitude, this.longitude);
        } catch {
            this.location = `${this.latitude.toFixed(2)}, ${this.longitude.toFixed(2)}`;
        }
        this.locationStatus = { source: 'geolocation', reason: null, name: this.location };
        return this.locationStatus;
    }

    /**
     * Keep whatever location is already set (a previous fix, a saved or searched
     * city) and only fall to New York when there is none.
     * @param {LocationFallbackReason} reason
     * @returns {LocationStatus}
     */
    #useFallbackLocation(reason) {
        if (this.latitude == null || this.longitude == null) this.setDefaultLocation();
        this.locationStatus = { source: 'fallback', reason, name: this.location };
        return this.locationStatus;
    }

    /** NYC fallback used when there is no location at all. */
    setDefaultLocation() {
        this.latitude = DEFAULT_LOCATION.latitude;
        this.longitude = DEFAULT_LOCATION.longitude;
        this.location = DEFAULT_LOCATION.name;
        this.windUnit = DEFAULT_LOCATION.windUnit;
        this.countryCode = DEFAULT_LOCATION.countryCode;
    }

    /**
     * @param {number} lat
     * @param {number} lon
     * @returns {Promise<string>}
     */
    async reverseGeocode(lat, lon) {
        const place = await reverseGeocodePlace((url) => this.fetchJSON(url), lat, lon);
        if (place.region) {
            // Auto-detect wind unit: mph for US, km/h everywhere else
            this.countryCode = place.region.countryCode;
            this.windUnit = place.region.countryCode === 'us' ? 'imperial' : 'metric';
        }
        return place.name;
    }

    // ── Live weather (weather/fetch.js, weather/cache.js) ──────────────

    /**
     * Parse a single hourly data point including all new fields.
     * @param {Record<string, any[]>} hourly
     * @param {number} i
     * @returns {WeatherSnapshot}
     */
    _parseHourlyPoint(hourly, i) {
        return parseHourlyPoint(hourly, i);
    }

    /**
     * Fetch live weather, retrying transient failures. When every attempt fails
     * this serves the best stale payload instead (see {@link getStaleWeather}) and
     * only throws if there is nothing at all to show.
     *
     * `onFirstFailure` fires once, as soon as the first attempt fails and a retry
     * is about to start. The retries can take most of a minute, so it is the UI's
     * cue to stop spinning and show what it has (or an error) while they run.
     * @param {FetchWeatherOptions} [options]
     * @returns {Promise<WeatherData>}
     */
    async fetchWeather({ onFirstFailure } = {}) {
        let lastError;

        try {
            const live = await fetchWithRetry(() => this._fetchWeatherOnce(), {
                retryDelaysMs: this.retryDelaysMs,
                onFirstFailure
            });
            rememberLastGood(this, live);
            return live;
        } catch (error) {
            lastError = error;
        }

        console.error('Weather fetch failed, attempting cache fallback:', lastError);
        const stale = this.getStaleWeather(lastError);
        if (stale) {
            console.warn('Serving cached weather data due to fetch error');
            return stale;
        }
        throw lastError;
    }

    /**
     * The best payload to show when live weather is unavailable, or null.
     * Prefers the cache entry for the active location (any age); otherwise falls
     * back to the last-known-good snapshot, which may be for a different place —
     * `data.location` always names the place the numbers are for.
     * @param {unknown} [liveError] why the live fetch failed, kept on the result as `liveError`
     * @returns {WeatherData|null}
     */
    getStaleWeather(liveError) {
        return loadStaleWeather(this, liveError);
    }

    /**
     * @param {unknown} error
     * @returns {boolean}
     */
    _isRetryable(error) {
        return isRetryableError(error);
    }

    _isOffline() {
        return isOffline();
    }

    /** @returns {Promise<WeatherData>} one live attempt: forecast, archive, analytics, then the cache write */
    async _fetchWeatherOnce() {
        if (!this.latitude || !this.longitude) {
            throw new Error('Location not available');
        }

        const cacheKey = this.getCacheKey(this.latitude, this.longitude);

        const now = new Date();
        const snapshot = await fetchWeatherSnapshot((url) => this.fetchJSON(url), this.latitude, this.longitude, now);

        // Advanced data
        const historicalYearAgo = await this.fetchHistoricalYearAgo(now);
        const regional = null; // Lazy loaded on Nearby tab open
        const accuracy = await this.getPredictionAccuracy();

        /** @type {WeatherData} */
        const result = {
            location: this.location,
            ...snapshot,
            historicalYearAgo,
            regional,
            accuracy
        };

        this.setCache(cacheKey, result);

        return result;
    }

    // ── Analytics (weather/analytics.js) ───────────────────────────────

    /**
     * The observation one year before `now`, or null without a location or on failure.
     * @param {Date} now
     * @returns {Promise<{temp: number, weatherCode: number, description: string, date: string}|null>}
     */
    fetchHistoricalYearAgo(now) {
        return fetchHistoricalYearAgo(this, now);
    }

    /** @returns {Promise<Array<{name: string, temp: number, weatherCode: number, description: string}>>} */
    fetchRegionalWeather() {
        return fetchRegionalWeather(this);
    }

    /**
     * Recent forecast accuracy from the Open-Meteo Previous Runs API, cached once
     * per day per location; null when there is no data or on failure.
     * @returns {Promise<ClockForecastAccuracy|null>}
     */
    getPredictionAccuracy() {
        return getPredictionAccuracy(this);
    }

    // ── Side feeds (weather/feeds.js) ──────────────────────────────────

    /**
     * Current air quality (PM2.5/PM10, ozone, AQI, aerosol, pollen) for the active location.
     * @returns {Promise<import('./weather/feeds.js').AirQualityReading|null>}
     */
    fetchAirQuality() {
        return fetchAirQuality(this);
    }

    /**
     * Build the NWS active-alerts URL for a point. Coordinates are rounded to 4
     * decimal places (~11 m), matching NWS's own precision and keeping the cache
     * key stable across tiny GPS jitter.
     * @param {number} lat
     * @param {number} lon
     * @returns {string}
     */
    buildAlertsUrl(lat, lon) {
        return alertsUrl(lat, lon);
    }

    /**
     * Active severe-weather alerts from the US National Weather Service; any
     * failure (including "no coverage here") yields no alerts.
     * @returns {Promise<import('./weather/feeds.js').WeatherAlert[]>}
     */
    fetchAlerts() {
        return fetchAlerts(this);
    }

    /**
     * Minute-resolution precipitation for the active location (`net/nowcast.js`).
     * Best-effort and never cached here: a failure yields null and the hourly
     * timeline carries on alone.
     * @returns {Promise<Nowcast|null>}
     */
    async fetchNowcast() {
        if (this.latitude == null || this.longitude == null) return null;
        try {
            return await fetchNowcast((url) => this.fetchJSON(url), this.latitude, this.longitude);
        } catch (error) {
            console.warn('Failed to load precipitation nowcast:', error);
            return null;
        }
    }

    /**
     * Fetch a clean, normalized daily forecast for the current or provided location.
     * Results are cached with the same memory + localStorage TTL as fetchWeather.
     *
     * @param {number|null|undefined} lat - Latitude
     * @param {number|null|undefined} lon - Longitude
     * @param {number} [days] - Number of forecast days (default 10, max 16)
     * @returns {Promise<DailyForecastDay[]>} Normalized daily forecast array
     */
    getDailyForecast(lat, lon, days = 10) {
        return fetchDailyForecast(this, lat, lon, days);
    }

    /**
     * Get a representative Date for a daily forecast day (solar noon preferred).
     * @param {DailyForecastDay} day - Normalized daily forecast object
     * @param {number} lat - Latitude
     * @param {number} lon - Longitude
     * @returns {Date|null}
     */
    getDailyForecastRepresentativeTime(day, lat, lon) {
        if (!day || !day.date) return null;
        return getRepresentativeTimeForDay(day.date, lat ?? this.latitude, lon ?? this.longitude);
    }

    // ── Cache (weather/cache.js) ───────────────────────────────────────

    /**
     * @param {number|null} lat
     * @param {number|null} lon
     * @param {string} [type]
     * @returns {string}
     */
    getCacheKey(lat, lon, type = 'weather') {
        return buildCacheKey(lat, lon, type);
    }

    /**
     * @param {string} key
     * @param {boolean} [allowExpired]
     * @param {number} [ttlMs]
     * @returns {import('./net/weatherCache.js').CacheEntry|null}
     */
    getFromCache(key, allowExpired = false, ttlMs = DEFAULT_CACHE_TTL_MS) {
        return this._cacheStore.get(key, { allowExpired, ttlMs });
    }

    /**
     * @param {string} key
     * @param {any} data
     * @returns {import('./net/weatherCache.js').CacheEntry}
     */
    setCache(key, data) {
        return this._cacheStore.set(key, data, { lat: this.latitude, lon: this.longitude });
    }

    /** @param {string} key */
    deleteFromCache(key) {
        this._cacheStore.delete(key);
    }

    // ── Conditions (weather/conditions.js) ─────────────────────────────

    /**
     * @param {ArrayLike<string|number|Date>} timeArray
     * @param {Date} targetDate
     * @returns {number}
     */
    findClosestHourIndex(timeArray, targetDate) {
        return findClosestHourIndex(timeArray, targetDate);
    }

    /**
     * @param {number|null|undefined} code WMO weather code
     * @returns {string}
     */
    getWeatherDescription(code) {
        return getWeatherDescription(code);
    }
}
