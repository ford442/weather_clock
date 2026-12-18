/**
 * analytics.js - The advanced analytics behind the history, nearby, and
 * accuracy views: the observation one year ago, the four-point regional spread,
 * and the Previous Runs forecast-accuracy score.
 *
 * Each function takes the `WeatherHost` (the service) first. They never throw
 * for a missing location or a failed request; the caller gets null / [] instead.
 */

import { forecastUrl, archiveUrl, previousRunsUrl } from '../net/openMeteoClient.js';
import { meanAbsoluteError, meanAbsoluteErrorGated, accuracyCacheSuffix, ACCURACY_CACHE_TTL_MS } from '../accuracy.js';
import { buildCacheKey } from './cache.js';
import { getWeatherDescription, findClosestHourIndex } from './conditions.js';

/** Hours of valid comparison pairs required before an accuracy score is shown. */
const MIN_ACCURACY_SAMPLE_SIZE = 12;

/**
 * The observation one year before `now`, or null without a location or on failure.
 * @param {import('./host.js').WeatherHost} host
 * @param {Date} now
 * @returns {Promise<{temp: number, weatherCode: number, description: string, date: string}|null>}
 */
export async function fetchHistoricalYearAgo(host, now) {
    const { latitude, longitude } = host;
    if (latitude === null || longitude === null) return null;

    const lastYear = new Date(now.getTime());
    lastYear.setFullYear(now.getFullYear() - 1);
    const dateStr = lastYear.toISOString().split('T')[0];

    try {
        const data = await host.fetchJSON(
            archiveUrl(latitude, longitude, {
                start_date: dateStr,
                end_date: dateStr,
                hourly: 'temperature_2m,weather_code,cloud_cover,wind_speed_10m',
                timezone: 'auto'
            })
        );
        const index = findClosestHourIndex(data.hourly.time, lastYear);
        return {
            temp: data.hourly.temperature_2m[index],
            weatherCode: data.hourly.weather_code[index],
            description: getWeatherDescription(data.hourly.weather_code[index]),
            date: dateStr
        };
    } catch (e) {
        console.error('Failed to fetch historical year ago', e);
        return null;
    }
}

/**
 * Current temperature 0.1 degrees north, east, south, and west of the active location.
 * @param {import('./host.js').WeatherHost} host
 * @returns {Promise<Array<{name: string, temp: number, weatherCode: number, description: string}>>}
 */
export async function fetchRegionalWeather(host) {
    const offsets = [
        { name: 'North', lat: 0.1, lon: 0 },
        { name: 'East', lat: 0, lon: 0.1 },
        { name: 'South', lat: -0.1, lon: 0 },
        { name: 'West', lat: 0, lon: -0.1 }
    ];

    const promises = offsets.map(async (offset) => {
        // Only called after the Nearby tab is opened, by which point a location fetch has run.
        const rLat = /** @type {number} */ (host.latitude) + offset.lat;
        const rLon = /** @type {number} */ (host.longitude) + offset.lon;
        try {
            const data = await host.fetchJSON(
                forecastUrl(rLat, rLon, { current: 'temperature_2m,weather_code', timezone: 'auto' })
            );
            return {
                name: offset.name,
                temp: data.current.temperature_2m,
                weatherCode: data.current.weather_code,
                description: getWeatherDescription(data.current.weather_code)
            };
        } catch (e) {
            console.error(`Failed to fetch regional weather for ${offset.name}:`, e);
            return null;
        }
    });

    const results = await Promise.all(promises);
    return /** @type {Array<{name: string, temp: number, weatherCode: number, description: string}>} */ (
        results.filter((r) => r !== null)
    );
}

/**
 * Compute recent forecast accuracy by comparing past model runs against
 * observed temperatures, via the Open-Meteo Previous Runs API.
 *
 * `temperature_2m_previous_dayN` is a continuous hourly series where each value
 * was predicted N days before valid time; plain `temperature_2m` (current run)
 * is the best-estimate actual for past hours. A single request therefore
 * provides both the predictions and the verifying observations.
 *
 * Cached once per day per location. Returns null when the endpoint lacks data
 * for the location (e.g. remote areas) or on any failure.
 *
 * @param {import('./host.js').WeatherHost} host
 * @returns {Promise<ClockForecastAccuracy|null>}
 *   mae/maeDay3 are mean absolute errors in °C over the last 24 observed hours;
 *   score is 0–100 (100 minus 10 points per °C of day-1 MAE).
 */
export async function getPredictionAccuracy(host) {
    // No location yet: there is nothing to score, and the URL would say "latitude=null".
    const { latitude, longitude } = host;
    if (latitude === null || longitude === null) return null;

    const now = new Date();
    const cacheKey = buildCacheKey(latitude, longitude, accuracyCacheSuffix('accuracy', now));

    try {
        const cached = host.getFromCache(cacheKey, false, ACCURACY_CACHE_TTL_MS);
        if (cached) return cached.data;

        const data = await host.fetchJSON(
            previousRunsUrl(latitude, longitude, {
                hourly: 'temperature_2m,temperature_2m_previous_day1,temperature_2m_previous_day3',
                past_days: 2,
                forecast_days: 0,
                timezone: 'auto'
            })
        );

        const hourly = data?.hourly;
        const times = hourly?.time;
        const actual = hourly?.temperature_2m;
        const day1 = hourly?.temperature_2m_previous_day1;
        const day3 = hourly?.temperature_2m_previous_day3;
        if (!Array.isArray(times) || !Array.isArray(actual) || !Array.isArray(day1)) {
            return null; // Endpoint has no data for this location
        }

        // Trailing 24 fully-observed hours
        const nowMs = now.getTime();
        /** @type {number[]} */
        const observedIndices = [];
        for (let i = 0; i < times.length; i++) {
            if (new Date(times[i]).getTime() < nowMs) observedIndices.push(i);
        }
        const sample = observedIndices.slice(-24);

        const day1Stats = meanAbsoluteErrorGated(actual, day1, MIN_ACCURACY_SAMPLE_SIZE, sample);
        if (!day1Stats) return null;
        const day3Stats = meanAbsoluteError(actual, day3, sample);

        /** @type {ClockForecastAccuracy} */
        const result = {
            mae: Math.round(day1Stats.value * 10) / 10,
            maeDay3: day3Stats ? Math.round(day3Stats.value * 10) / 10 : null,
            // 100% = perfect forecast; lose 10 points per °C of mean absolute error
            score: Math.max(0, Math.min(100, Math.round(100 - day1Stats.value * 10))),
            sampleSize: day1Stats.n,
            updatedAt: Date.now()
        };

        host.setCache(cacheKey, result);
        return result;
    } catch (e) {
        console.error('Failed to compute prediction accuracy:', e);
        const stale = host.getFromCache(cacheKey, true);
        return stale ? stale.data : null;
    }
}
