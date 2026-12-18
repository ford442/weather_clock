// Weather simulation: interpolation and data management
import { getSeverity } from './weatherLighting.js';
import { getPollenIntensity } from './air-quality.js';
import { STANDARD_PRESSURE_HPA } from './moisture-pressure.js';

/**
 * Ensure weather data object has rainIntensity, snowIntensity, and fogIntensity
 * @param {WeatherSnapshot|null|undefined} data - Weather data point
 * @returns {WeatherSnapshotWithIntensities|null} Data point with intensities populated
 */
export function ensureIntensities(data) {
    if (!data) return null;
    if (data.rainIntensity !== undefined && data.snowIntensity !== undefined && data.fogIntensity !== undefined) {
        return /** @type {WeatherSnapshotWithIntensities} */ (data);
    }

    let rainVal = (data.rain || 0) + (data.showers || 0);
    let rainIntensity = 0;
    if (rainVal > 0) {
        rainIntensity = Math.min(1.0, rainVal / 5.0);
    } else {
        const code = data.weatherCode || 0;
        if (code === 51) rainIntensity = 0.2;
        else if (code === 53) rainIntensity = 0.4;
        else if (code === 55) rainIntensity = 0.6;
        else if (code === 61) rainIntensity = 0.3;
        else if (code === 63) rainIntensity = 0.6;
        else if (code === 65) rainIntensity = 1.0;
        else if (code === 80) rainIntensity = 0.4;
        else if (code === 81) rainIntensity = 0.7;
        else if (code === 82) rainIntensity = 1.0;
        else if (code === 95 || code === 96 || code === 99) rainIntensity = 0.8;
    }

    let snowVal = data.snowfall || 0;
    let snowIntensity = 0;
    if (snowVal > 0) {
        snowIntensity = Math.min(1.0, snowVal / 3.0);
    } else {
        const code = data.weatherCode || 0;
        if (code === 71) snowIntensity = 0.3;
        else if (code === 73) snowIntensity = 0.6;
        else if (code === 75) snowIntensity = 1.0;
        else if (code === 77) snowIntensity = 0.4;
        else if (code === 85) snowIntensity = 0.4;
        else if (code === 86) snowIntensity = 1.0;
    }

    let fogIntensity = 0;
    const code = data.weatherCode || 0;
    if (code === 45 || code === 48) {
        fogIntensity = 1.0;
    } else {
        const vis = data.visibility ?? 10000;
        if (vis < 10000) {
            fogIntensity = Math.max(0.0, Math.min(1.0, (10000 - vis) / 9000));
        }
    }

    return {
        ...data,
        rainIntensity,
        snowIntensity,
        fogIntensity
    };
}

/**
 * Interpolate weather data from a timeline at a specific time
 * @param {Date} time - The time to get weather for
 * @param {WeatherSnapshot[]} timeline - Array of weather data points
 * @returns {WeatherSnapshot|null} Interpolated weather data
 */
export function getWeatherAtTime(time, timeline) {
    if (!timeline || timeline.length === 0) return null;

    // Every hourly point on this timeline is built with `time` set (see
    // weather.js's hourly-point construction), so it's safe to narrow the
    // otherwise-optional WeatherSnapshot.time to non-null for this function.
    const points = /** @type {Array<WeatherSnapshot & {time: Date}>} */ (timeline);

    const t = time.getTime();

    // Find surrounding data points
    let prev = points[0];
    let next = points[points.length - 1];

    for (let i = 0; i < points.length - 1; i++) {
        const t1 = points[i].time.getTime();
        const t2 = points[i + 1].time.getTime();
        if (t >= t1 && t <= t2) {
            prev = points[i];
            next = points[i + 1];
            break;
        }
    }

    // Interpolation factor
    const range = next.time.getTime() - prev.time.getTime();
    let factor = 0;
    if (range > 0) {
        factor = (t - prev.time.getTime()) / range;
    }

    // If outside range, clamp factor
    if (t < prev.time.getTime()) {
        factor = 0;
    } else if (t > next.time.getTime()) {
        factor = 1;
    }

    // prev/next always come from the timeline array (never null), so
    // ensureIntensities() — which only returns null for a null/undefined input — can't
    // actually return null here.
    const prevInt = /** @type {WeatherSnapshotWithIntensities} */ (ensureIntensities(prev));
    const nextInt = /** @type {WeatherSnapshotWithIntensities} */ (ensureIntensities(next));

    // Interpolate simple values, pick discrete for codes
    const weatherCode = factor < 0.5 ? prevInt.weatherCode : nextInt.weatherCode;
    const description = factor < 0.5 ? prevInt.description : nextInt.description;

    // Calculate interpolated severity for smooth lighting transitions
    const prevSev = getSeverity(prevInt.weatherCode);
    const nextSev = getSeverity(nextInt.weatherCode);
    const severity = prevSev + (nextSev - prevSev) * factor;

    const windDir = lerpAngle(prevInt.windDirection || 0, nextInt.windDirection || 0, factor);

    const lerp = (/** @type {number|null|undefined} */ a, /** @type {number|null|undefined} */ b) =>
        (a || 0) + ((b || 0) - (a || 0)) * factor;

    return {
        temp: lerp(prevInt.temp, nextInt.temp),
        apparentTemp: lerp(prevInt.apparentTemp ?? prevInt.temp, nextInt.apparentTemp ?? nextInt.temp),
        humidity: lerp(prevInt.humidity, nextInt.humidity),
        pressure: lerp(prevInt.pressure ?? STANDARD_PRESSURE_HPA, nextInt.pressure ?? STANDARD_PRESSURE_HPA),
        uvIndex: lerp(prevInt.uvIndex, nextInt.uvIndex),
        precipProb: lerp(prevInt.precipProb, nextInt.precipProb),
        weatherCode: weatherCode,
        description: description,
        cloudCover: lerp(prevInt.cloudCover, nextInt.cloudCover),
        windSpeed: lerp(prevInt.windSpeed, nextInt.windSpeed),
        windDirection: windDir,
        visibility: lerp(prevInt.visibility ?? 10000, nextInt.visibility ?? 10000),
        rain: lerp(prevInt.rain, nextInt.rain),
        showers: lerp(prevInt.showers, nextInt.showers),
        snowfall: lerp(prevInt.snowfall, nextInt.snowfall),
        severity: severity,
        rainIntensity: prevInt.rainIntensity + (nextInt.rainIntensity - prevInt.rainIntensity) * factor,
        snowIntensity: prevInt.snowIntensity + (nextInt.snowIntensity - prevInt.snowIntensity) * factor,
        fogIntensity: prevInt.fogIntensity + (nextInt.fogIntensity - prevInt.fogIntensity) * factor,
        ...interpolateCloudFields(prevInt, nextInt, factor)
    };
}

/**
 * Interpolate between two compass bearings the short way round.
 * @param {number} a degrees
 * @param {number} b degrees
 * @param {number} t 0..1
 * @returns {number} degrees in [0, 360)
 */
export function lerpAngle(a, b, t) {
    let diff = b - a;
    if (diff > 180) diff -= 360;
    if (diff < -180) diff += 360;
    let out = a + diff * t;
    if (out < 0) out += 360;
    if (out >= 360) out -= 360;
    return out;
}

/** Cloud-layer / upper-air scalars that interpolate linearly (see `WeatherSnapshot`). */
const CLOUD_SCALAR_FIELDS = /** @type {const} */ ([
    'cloudCoverLow',
    'cloudCoverMid',
    'cloudCoverHigh',
    'dewPoint',
    'freezingLevel',
    'windSpeed850',
    'windSpeed500',
    'windSpeed250'
]);
/** …and the bearings, which go the short way round. */
const CLOUD_ANGLE_FIELDS = /** @type {const} */ (['windDirection850', 'windDirection500', 'windDirection250']);

/**
 * The optional volumetric-cloud inputs between two hourly points. A field
 * present on only one side is held; absent on both, it stays absent (so the
 * layer mapping can fall back to the weather code instead of reading 0 %).
 * @param {WeatherSnapshot} prev
 * @param {WeatherSnapshot} next
 * @param {number} factor 0..1
 * @returns {Partial<WeatherSnapshot>}
 */
export function interpolateCloudFields(prev, next, factor) {
    /** @type {Record<string, number>} */
    const out = {};
    for (const field of CLOUD_SCALAR_FIELDS) {
        const a = prev[field];
        const b = next[field];
        if (a == null && b == null) continue;
        out[field] = a == null ? /** @type {number} */ (b) : b == null ? a : a + (b - a) * factor;
    }
    for (const field of CLOUD_ANGLE_FIELDS) {
        const a = prev[field];
        const b = next[field];
        if (a == null && b == null) continue;
        out[field] = a == null ? /** @type {number} */ (b) : b == null ? a : lerpAngle(a, b, factor);
    }
    return out;
}

/**
 * Get weather data for current, past, and forecast times
 * @param {Date} simulationTime - Current simulation time
 * @param {WeatherData|null} weatherData
 * @returns {{current: WeatherSnapshot, past: WeatherSnapshot|null, forecast: WeatherSnapshot|null}|null}
 */
export function getActiveWeatherData(simulationTime, weatherData) {
    if (!weatherData) return null;

    /** @type {WeatherSnapshot|null} */
    let simWeather = null;
    if (weatherData.timeline) {
        simWeather = getWeatherAtTime(simulationTime, weatherData.timeline);
    }

    // Fallback if no timeline
    if (!simWeather && weatherData) {
        simWeather = weatherData.current ?? null;
    }

    if (!simWeather) return null;

    const simPast = weatherData.timeline
        ? getWeatherAtTime(new Date(simulationTime.getTime() - 3 * 3600 * 1000), weatherData.timeline)
        : weatherData.past || simWeather;

    const simForecast = weatherData.timeline
        ? getWeatherAtTime(new Date(simulationTime.getTime() + 3 * 3600 * 1000), weatherData.timeline)
        : weatherData.forecast || simWeather;

    // simWeather is guaranteed non-null past the `if (!simWeather) return null;` above,
    // and ensureIntensities() only returns null for a null/undefined input.
    const current = /** @type {WeatherSnapshot} */ (ensureIntensities(simWeather));
    // Air quality is only ever "current" (no hourly/forecast timeline for it), so it's
    // attached directly rather than interpolated like the rest of `current`.
    current.aqi = weatherData.airQuality?.usAqi ?? null;
    // Aerosol and ozone drive the atmosphere's colour, never a readout.
    current.aerosol = weatherData.airQuality
        ? {
              aerosolOpticalDepth: weatherData.airQuality.aerosolOpticalDepth ?? null,
              dust: weatherData.airQuality.dust ?? null,
              ozone: weatherData.airQuality.ozone ?? null
          }
        : null;
    current.europeanAqi = weatherData.airQuality?.europeanAqi ?? null;
    current.pollenIntensity = getPollenIntensity(weatherData.airQuality?.pollen);

    return {
        current,
        past: ensureIntensities(simPast),
        forecast: ensureIntensities(simForecast)
    };
}
