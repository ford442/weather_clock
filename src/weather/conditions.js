/**
 * conditions.js - Small pure helpers shared by the weather fetchers: the WMO
 * weather-code vocabulary and nearest-hour lookup over an Open-Meteo time axis.
 */

/** @type {Record<number, string>} WMO weather interpretation codes -> short description. */
const WEATHER_CODE_DESCRIPTIONS = {
    0: 'Clear sky',
    1: 'Mainly clear',
    2: 'Partly cloudy',
    3: 'Overcast',
    45: 'Foggy',
    48: 'Depositing rime fog',
    51: 'Light drizzle',
    53: 'Moderate drizzle',
    55: 'Dense drizzle',
    61: 'Slight rain',
    63: 'Moderate rain',
    65: 'Heavy rain',
    71: 'Slight snow',
    73: 'Moderate snow',
    75: 'Heavy snow',
    77: 'Snow grains',
    80: 'Slight rain showers',
    81: 'Moderate rain showers',
    82: 'Violent rain showers',
    85: 'Slight snow showers',
    86: 'Heavy snow showers',
    95: 'Thunderstorm',
    96: 'Thunderstorm with hail',
    99: 'Thunderstorm with heavy hail'
};

/**
 * @param {number|null|undefined} code WMO weather code
 * @returns {string} description, or 'Unknown' for codes we do not name
 */
export function getWeatherDescription(code) {
    if (code == null) return 'Unknown';
    return WEATHER_CODE_DESCRIPTIONS[code] || 'Unknown';
}

/**
 * Index of the entry in `timeArray` closest in time to `targetDate`.
 * @param {ArrayLike<string|number|Date>} timeArray Open-Meteo hourly time axis (ISO strings)
 * @param {Date} targetDate
 * @returns {number} 0 for an empty axis
 */
export function findClosestHourIndex(timeArray, targetDate) {
    const targetTime = targetDate.getTime();
    let closestIndex = 0;
    let closestDiff = Infinity;

    for (let i = 0; i < timeArray.length; i++) {
        const diff = Math.abs(new Date(timeArray[i]).getTime() - targetTime);
        if (diff < closestDiff) {
            closestDiff = diff;
            closestIndex = i;
        }
    }

    return closestIndex;
}
