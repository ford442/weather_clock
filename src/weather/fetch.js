/**
 * fetch.js - Open-Meteo forecast + archive requests and the hourly timeline
 * they are folded into, plus the retry wrapper around one whole attempt.
 *
 * Pure of service state: `fetchWeatherSnapshot()` takes a `fetchJSON` and a
 * place, and returns the fields of `WeatherData` that come from the forecast
 * and archive endpoints. `WeatherService._fetchWeatherOnce()` adds the advanced
 * analytics (`analytics.js`) and the cache write.
 */

import SunCalc from 'suncalc';
import { forecastUrl, archiveUrl, withRetry } from '../net/openMeteoClient.js';
import { getWeatherDescription, findClosestHourIndex } from './conditions.js';

/** An Open-Meteo `hourly` block: parallel arrays keyed by variable name, `time` first. */
/** @typedef {Record<string, any[]>} HourlyColumns */

const FORECAST_VARIABLES =
    'temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,cloud_cover,wind_speed_10m,wind_direction_10m,visibility,rain,showers,snowfall,pressure_msl,uv_index';
/**
 * The volumetric clouds' inputs (#194): Open-Meteo's layer split (low < 3 km
 * including fog, mid 3–8 km, high > 8 km) and the 2 m dew point, which with the
 * temperature puts the cumulus base at the lifting condensation level. There is
 * no `cloud_base` variable; the LCL is the physical stand-in.
 */
export const CLOUD_LAYER_VARIABLES = 'cloud_cover_low,cloud_cover_mid,cloud_cover_high,dew_point_2m';
/**
 * Upper air, forecast endpoint only: the 0 °C level and the winds each cloud
 * layer actually rides — 850 hPa (~1.5 km, low), 500 hPa (~5.5 km, mid) and
 * 250 hPa (~10 km, the jet level where cirrus lives).
 */
export const UPPER_AIR_VARIABLES =
    'freezing_level_height,wind_speed_850hPa,wind_direction_850hPa,wind_speed_500hPa,wind_direction_500hPa,wind_speed_250hPa,wind_direction_250hPa';
const FORECAST_HOURLY_VARIABLES = `${FORECAST_VARIABLES},precipitation_probability,cape,${CLOUD_LAYER_VARIABLES},${UPPER_AIR_VARIABLES}`;
// The archive has no UV / precipitation probability / visibility, and ERA5 on
// Open-Meteo serves no pressure levels; it does carry the layer split.
export const ARCHIVE_HOURLY_VARIABLES = `temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,cloud_cover,wind_speed_10m,wind_direction_10m,rain,showers,snowfall,pressure_msl,${CLOUD_LAYER_VARIABLES}`;

/**
 * Hourly column → snapshot field for the optional cloud-layer / upper-air
 * inputs. A missing column or a null hour leaves the field out, so consumers
 * can tell "no data" (fall back to the weather code) from a real 0 %.
 * @type {ReadonlyArray<[string, keyof WeatherSnapshot]>}
 */
const CLOUD_FIELD_COLUMNS = Object.freeze([
    ['cloud_cover_low', 'cloudCoverLow'],
    ['cloud_cover_mid', 'cloudCoverMid'],
    ['cloud_cover_high', 'cloudCoverHigh'],
    ['dew_point_2m', 'dewPoint'],
    ['freezing_level_height', 'freezingLevel'],
    ['wind_speed_850hPa', 'windSpeed850'],
    ['wind_direction_850hPa', 'windDirection850'],
    ['wind_speed_500hPa', 'windSpeed500'],
    ['wind_direction_500hPa', 'windDirection500'],
    ['wind_speed_250hPa', 'windSpeed250'],
    ['wind_direction_250hPa', 'windDirection250']
]);

/**
 * The cloud-layer and upper-air fields present at hour `i` (absent columns and
 * null hours are skipped, never written as 0).
 * @param {HourlyColumns|null|undefined} hourly
 * @param {number} i
 * @returns {Partial<WeatherSnapshot>}
 */
export function parseCloudFields(hourly, i) {
    /** @type {Record<string, number>} */
    const out = {};
    if (!hourly || i < 0) return out;
    for (const [column, field] of CLOUD_FIELD_COLUMNS) {
        const value = hourly[column]?.[i];
        if (typeof value === 'number' && Number.isFinite(value)) out[field] = value;
    }
    return out;
}

/** The past and forecast snapshots sit this far either side of now. */
const SNAPSHOT_OFFSET_MS = 3 * 60 * 60 * 1000;

/**
 * Parse a single hourly data point including all optional fields.
 * @param {HourlyColumns} hourly
 * @param {number} i index into every column
 * @returns {WeatherSnapshot}
 */
export function parseHourlyPoint(hourly, i) {
    return {
        temp: hourly.temperature_2m[i],
        apparentTemp: hourly.apparent_temperature ? hourly.apparent_temperature[i] : hourly.temperature_2m[i],
        humidity: hourly.relative_humidity_2m ? hourly.relative_humidity_2m[i] : 0,
        uvIndex: hourly.uv_index ? hourly.uv_index[i] : 0,
        precipProb: hourly.precipitation_probability ? hourly.precipitation_probability[i] : 0,
        weatherCode: hourly.weather_code[i],
        description: getWeatherDescription(hourly.weather_code[i]),
        cloudCover: hourly.cloud_cover[i],
        windSpeed: hourly.wind_speed_10m[i],
        windDirection: hourly.wind_direction_10m ? hourly.wind_direction_10m[i] : 0,
        visibility: hourly.visibility ? hourly.visibility[i] : 10000,
        rain: hourly.rain ? hourly.rain[i] : 0,
        showers: hourly.showers ? hourly.showers[i] : 0,
        snowfall: hourly.snowfall ? hourly.snowfall[i] : 0,
        pressure: hourly.pressure_msl ? hourly.pressure_msl[i] : 1013.25,
        ...(typeof hourly.cape?.[i] === 'number' ? { cape: hourly.cape[i] } : {}),
        ...parseCloudFields(hourly, i)
    };
}

/**
 * @typedef {Object} ForecastSnapshot
 * @property {WeatherSnapshot} current Conditions now (Open-Meteo `current`).
 * @property {WeatherSnapshot} past Conditions 3 h ago, from the archive.
 * @property {WeatherSnapshot} forecast Conditions 3 h ahead, from the forecast's hourly series.
 * @property {WeatherSnapshot[]} timeline Hourly points: yesterday through the forecast horizon.
 * @property {Date} sunrise
 * @property {Date} sunset
 */

/**
 * One pass over the forecast and archive endpoints for a place.
 * @param {(url: string|URL) => Promise<any>} fetchJSON
 * @param {number} latitude
 * @param {number} longitude
 * @param {Date} [now]
 * @returns {Promise<ForecastSnapshot>}
 */
export async function fetchWeatherSnapshot(fetchJSON, latitude, longitude, now = new Date()) {
    // Using Open-Meteo API (free, no key required)
    // Request past_days=1 to ensure we have historical hourly data for the "Past" zone interpolation
    // even if the current time is just after midnight.
    const currentData = await fetchJSON(
        forecastUrl(latitude, longitude, {
            current: FORECAST_VARIABLES,
            hourly: FORECAST_HOURLY_VARIABLES,
            timezone: 'auto',
            past_days: 1
        })
    );

    // Archive API — no UV/precipProb in archive, use apparent_temp + humidity
    const pastDate = new Date(now.getTime() - SNAPSHOT_OFFSET_MS);
    const pastDateStr = pastDate.toISOString().split('T')[0];
    const todayStr = now.toISOString().split('T')[0];

    const historicalData = await fetchJSON(
        archiveUrl(latitude, longitude, {
            start_date: pastDateStr,
            end_date: todayStr,
            hourly: ARCHIVE_HOURLY_VARIABLES,
            timezone: 'auto'
        })
    );

    // Build hourly timeline
    /** @type {WeatherSnapshot[]} */
    const timeline = [];
    const hourly = currentData.hourly;
    if (hourly && hourly.time) {
        for (let i = 0; i < hourly.time.length; i++) {
            timeline.push({
                time: new Date(hourly.time[i]),
                ...parseHourlyPoint(hourly, i)
            });
        }
    }

    // Current conditions
    const cur = currentData.current;
    const current = {
        temp: cur.temperature_2m,
        feelsLike: currentData.current.apparent_temperature ?? currentData.current.temperature_2m,
        apparentTemp: cur.apparent_temperature ?? cur.temperature_2m,
        humidity: cur.relative_humidity_2m ?? 0,
        uvIndex: cur.uv_index ?? 0,
        precipProb: cur.precipitation_probability ?? 0,
        weatherCode: cur.weather_code,
        description: getWeatherDescription(cur.weather_code),
        cloudCover: cur.cloud_cover,
        windSpeed: cur.wind_speed_10m,
        windDirection: cur.wind_direction_10m ?? 0,
        visibility: cur.visibility,
        rain: cur.rain,
        showers: cur.showers,
        snowfall: cur.snowfall,
        pressure: cur.pressure_msl ?? 1013.25,
        // `current=` stays on the surface variables; the layer split and the
        // winds aloft come from the forecast hour nearest now.
        ...(hourly?.time ? parseCloudFields(hourly, findClosestHourIndex(hourly.time, now)) : {})
    };

    // Past conditions (3 h ago, from archive)
    const hist = historicalData.hourly;
    const pastIdx = findClosestHourIndex(hist.time, pastDate);
    const past = {
        temp: hist.temperature_2m[pastIdx] ?? current.temp,
        feelsLike: historicalData.hourly.apparent_temperature
            ? (historicalData.hourly.apparent_temperature[pastIdx] ?? current.feelsLike)
            : current.feelsLike,
        apparentTemp: hist.apparent_temperature
            ? (hist.apparent_temperature[pastIdx] ?? current.apparentTemp)
            : current.apparentTemp,
        humidity: hist.relative_humidity_2m
            ? (hist.relative_humidity_2m[pastIdx] ?? current.humidity)
            : current.humidity,
        uvIndex: 0, // Not available in archive
        precipProb: 0, // Not available in archive
        weatherCode: hist.weather_code[pastIdx] ?? current.weatherCode,
        description: getWeatherDescription(hist.weather_code[pastIdx] ?? current.weatherCode),
        cloudCover: hist.cloud_cover[pastIdx] ?? current.cloudCover,
        windSpeed: hist.wind_speed_10m[pastIdx] ?? current.windSpeed,
        windDirection: hist.wind_direction_10m
            ? (hist.wind_direction_10m[pastIdx] ?? current.windDirection)
            : current.windDirection,
        rain: hist.rain ? (hist.rain[pastIdx] ?? 0) : 0,
        showers: hist.showers ? (hist.showers[pastIdx] ?? 0) : 0,
        snowfall: hist.snowfall ? (hist.snowfall[pastIdx] ?? 0) : 0,
        pressure: hist.pressure_msl ? (hist.pressure_msl[pastIdx] ?? current.pressure) : current.pressure,
        ...parseCloudFields(hist, pastIdx)
    };

    // Forecast conditions (+3 h)
    const futureDate = new Date(now.getTime() + SNAPSHOT_OFFSET_MS);
    const futureIdx = findClosestHourIndex(currentData.hourly.time, futureDate);
    const fc = currentData.hourly;
    const forecast = {
        temp: fc.temperature_2m[futureIdx] ?? current.temp,
        apparentTemp: fc.apparent_temperature
            ? (fc.apparent_temperature[futureIdx] ?? current.apparentTemp)
            : current.apparentTemp,
        feelsLike: currentData.hourly.apparent_temperature
            ? (currentData.hourly.apparent_temperature[futureIdx] ?? current.feelsLike)
            : current.feelsLike,
        humidity: fc.relative_humidity_2m ? (fc.relative_humidity_2m[futureIdx] ?? current.humidity) : current.humidity,
        uvIndex: fc.uv_index ? (fc.uv_index[futureIdx] ?? 0) : 0,
        precipProb: fc.precipitation_probability ? (fc.precipitation_probability[futureIdx] ?? 0) : 0,
        weatherCode: fc.weather_code[futureIdx] ?? current.weatherCode,
        description: getWeatherDescription(fc.weather_code[futureIdx] ?? current.weatherCode),
        cloudCover: fc.cloud_cover[futureIdx] ?? current.cloudCover,
        windSpeed: fc.wind_speed_10m[futureIdx] ?? current.windSpeed,
        windDirection: fc.wind_direction_10m
            ? (fc.wind_direction_10m[futureIdx] ?? current.windDirection)
            : current.windDirection,
        rain: fc.rain ? (fc.rain[futureIdx] ?? 0) : 0,
        showers: fc.showers ? (fc.showers[futureIdx] ?? 0) : 0,
        snowfall: fc.snowfall ? (fc.snowfall[futureIdx] ?? 0) : 0,
        pressure: fc.pressure_msl ? (fc.pressure_msl[futureIdx] ?? current.pressure) : current.pressure,
        ...parseCloudFields(fc, futureIdx)
    };

    // Sunrise/sunset via SunCalc
    const sunTimes = SunCalc.getTimes(now, latitude, longitude);

    return { current, past, forecast, timeline, sunrise: sunTimes.sunrise, sunset: sunTimes.sunset };
}

/**
 * Run one whole fetch attempt with the retry schedule, telling the UI after the
 * first failure.
 *
 * `onFirstFailure` fires once, as soon as the first attempt fails and a retry
 * is about to start. The retries can take most of a minute, so it is the UI's
 * cue to stop spinning and show what it has (or an error) while they run.
 * @template T
 * @param {() => Promise<T>} attempt
 * @param {{ retryDelaysMs: number[], onFirstFailure?: (error: unknown) => void }} options
 * @returns {Promise<T>} rejects with the last error once the schedule is exhausted
 */
export function fetchWithRetry(attempt, { retryDelaysMs, onFirstFailure }) {
    return withRetry(attempt, {
        retryDelaysMs,
        onRetry: (error, attemptIndex, delayMs) => {
            console.warn(
                `Weather fetch failed. Retrying in ${delayMs}ms (attempt ${attemptIndex + 1}/${retryDelaysMs.length})...`
            );
            if (attemptIndex !== 0 || !onFirstFailure) return;
            try {
                onFirstFailure(error);
            } catch (callbackError) {
                console.error('onFirstFailure callback threw:', callbackError);
            }
        }
    });
}
