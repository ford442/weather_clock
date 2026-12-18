/**
 * feeds.js - The best-effort side feeds that ride along with the main weather
 * payload: air quality (+ pollen), NWS severe-weather alerts, and the
 * normalized daily forecast. Each reads the per-location cache before the
 * network and serves a stale entry (or nothing) when the request fails, so
 * none of them can break the clock.
 *
 * Each function takes the `WeatherHost` (the service) first.
 */

import { forecastUrl, airQualityUrl, alertsUrl, WeatherServiceError } from '../net/openMeteoClient.js';
import { DAILY_FORECAST_PARAMS, DAILY_HOURLY_PARAMS, parseDailyForecast } from '../dailyForecast.js';
import { buildCacheKey } from './cache.js';

// Air quality is a slow-moving signal; an hour-old reading is still worth showing.
const AIR_QUALITY_TTL_MS = 60 * 60 * 1000;

/**
 * @typedef {Object} AirQualityReading
 * @property {number|null} pm2_5
 * @property {number|null} pm10
 * @property {number|null} ozone
 * @property {number|null} usAqi
 * @property {number|null} europeanAqi
 * @property {number|null} aerosolOpticalDepth
 * @property {number|null} dust
 * @property {{birch: number|null, grass: number|null, ragweed: number|null}} pollen
 */

/**
 * @typedef {Object} WeatherAlert
 * @property {string} id
 * @property {string} event
 * @property {string} severity
 * @property {string} headline
 * @property {string} description
 * @property {string|null} effective
 * @property {string|null} expires
 */

/**
 * Fetch current air quality (PM2.5/PM10, ozone, US/European AQI, and — where the
 * Open-Meteo model has coverage — pollen) for the active location.
 * Cached the same way as the daily forecast (localStorage, checked before network).
 * @param {import('./host.js').WeatherHost} host
 * @returns {Promise<AirQualityReading|null>}
 */
export async function fetchAirQuality(host) {
    if (host.latitude == null || host.longitude == null) {
        throw new Error('Location not available');
    }

    const cacheKey = buildCacheKey(host.latitude, host.longitude, 'air_quality');

    // Read with allowExpired so an out-of-date entry is not dropped on the way
    // past: it is exactly what the chips fall back to when the network is gone.
    const cached = host.getFromCache(cacheKey, true);
    if (cached && Date.now() - cached.timestamp <= AIR_QUALITY_TTL_MS) return cached.data;

    try {
        const url = airQualityUrl(host.latitude, host.longitude, {
            current:
                'pm10,pm2_5,ozone,us_aqi,european_aqi,birch_pollen,grass_pollen,ragweed_pollen,aerosol_optical_depth,dust',
            timezone: 'auto'
        });
        const data = await host.fetchJSON(url);
        const cur = data.current || {};

        /** @type {AirQualityReading} */
        const result = {
            pm2_5: cur.pm2_5 ?? null,
            pm10: cur.pm10 ?? null,
            ozone: cur.ozone ?? null,
            usAqi: cur.us_aqi ?? null,
            europeanAqi: cur.european_aqi ?? null,
            aerosolOpticalDepth: cur.aerosol_optical_depth ?? null,
            dust: cur.dust ?? null,
            pollen: {
                birch: cur.birch_pollen ?? null,
                grass: cur.grass_pollen ?? null,
                ragweed: cur.ragweed_pollen ?? null
            }
        };

        host.setCache(cacheKey, result);
        return result;
    } catch (error) {
        console.warn('Air quality fetch failed, falling back to last known values:', error);
        return cached ? cached.data : null;
    }
}

/**
 * Fetch active severe-weather alerts from the US National Weather Service.
 * Open-Meteo has no alerts endpoint, and NWS only has US coverage — any
 * failure (including "no coverage here") is treated as "no active alerts"
 * rather than surfaced as an error, so non-US locations silently show nothing.
 * @param {import('./host.js').WeatherHost} host
 * @returns {Promise<WeatherAlert[]>}
 */
export async function fetchAlerts(host) {
    if (host.latitude == null || host.longitude == null) {
        throw new Error('Location not available');
    }

    const cacheKey = buildCacheKey(host.latitude, host.longitude, 'alerts');

    try {
        const cached = host.getFromCache(cacheKey);
        if (cached) return cached.data;

        const url = alertsUrl(host.latitude, host.longitude);
        const data = await host.fetchJSON(url);
        /** @type {WeatherAlert[]} */
        const alerts = (data.features || []).map(
            (/** @type {{id: string, properties?: Record<string, string|undefined>}} */ feature) => ({
                id: feature.id,
                event: feature.properties?.event ?? 'Alert',
                severity: feature.properties?.severity ?? 'Unknown',
                headline: feature.properties?.headline ?? '',
                description: feature.properties?.description ?? '',
                effective: feature.properties?.effective ?? null,
                expires: feature.properties?.expires ?? null
            })
        );

        host.setCache(cacheKey, alerts);
        return alerts;
    } catch (error) {
        console.warn('Alerts fetch failed or unavailable for this location:', error);
        const stale = host.getFromCache(cacheKey, true);
        return stale ? stale.data : [];
    }
}

/**
 * Fetch a clean, normalized daily forecast for the active or provided location.
 * Results are cached with the same memory + localStorage TTL as the main fetch.
 *
 * @param {import('./host.js').WeatherHost} host
 * @param {number|null|undefined} lat - Latitude (defaults to the active location's)
 * @param {number|null|undefined} lon - Longitude (defaults to the active location's)
 * @param {number} [days] - Number of forecast days (default 10, max 16)
 * @returns {Promise<DailyForecastDay[]>} Normalized daily forecast array
 */
export async function fetchDailyForecast(host, lat, lon, days = 10) {
    const latitude = lat ?? host.latitude;
    const longitude = lon ?? host.longitude;

    if (latitude == null || longitude == null) {
        throw new Error('Location not available');
    }

    const clampedDays = Math.max(1, Math.min(16, days));
    const cacheKey = buildCacheKey(latitude, longitude, `daily_${clampedDays}`);

    try {
        const cached = host.getFromCache(cacheKey);
        if (cached) {
            return cached.data;
        }

        const url = forecastUrl(latitude, longitude, {
            forecast_days: clampedDays,
            daily: DAILY_FORECAST_PARAMS,
            hourly: DAILY_HOURLY_PARAMS,
            daily_units: '', // Request units metadata
            timezone: 'auto'
        });

        const data = await host.fetchJSON(url);
        const forecast = parseDailyForecast(data, { expectedDays: clampedDays });

        if (!forecast || forecast.length === 0) {
            throw new WeatherServiceError(
                'Daily forecast response contained no usable days',
                200,
                'open_meteo_daily_forecast'
            );
        }

        host.setCache(cacheKey, forecast);
        return forecast;
    } catch (error) {
        console.error('Daily forecast fetch failed, attempting cache fallback:', error);

        const stale = host.getFromCache(cacheKey, true);
        if (stale) {
            console.warn('Serving cached daily forecast due to fetch error');
            return stale.data;
        }

        throw error;
    }
}
