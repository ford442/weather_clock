import { DEFAULT_LOCATION_NAME } from '../weather.js';

/** localStorage keys for every persisted preference. */
export const PREF_KEYS = Object.freeze({
    lat: 'weatherclock_lat',
    lon: 'weatherclock_lon',
    location: 'weatherclock_location',
    unit: 'weatherclock_unit',
    windUnit: 'weatherclock_wind_unit',
    ambienceMuted: 'weatherclock_ambience_muted',
    nightSky: 'weatherclock_night_sky',
    zodiac: 'weatherclock_zodiac',
    satellites: 'weatherclock_satellites'
});

// localStorage can throw (quota exceeded, private browsing, blocked storage)
// on either the origin's own weather cache or another app sharing the
// origin's quota. Preference persistence should never break the weather
// display over that, so every access goes through these safe wrappers.

/**
 * @param {string} key
 * @returns {string|null}
 */
export function readPref(key) {
    try {
        return localStorage.getItem(key);
    } catch (e) {
        console.warn(`Failed to read preference "${key}":`, e);
        return null;
    }
}

/**
 * @param {string} key
 * @param {string} value
 */
export function writePref(key, value) {
    try {
        localStorage.setItem(key, value);
    } catch (e) {
        console.warn(`Failed to save preference "${key}":`, e);
    }
}

/**
 * Restore the saved location and units onto the weather service.
 * @param {import('../weather.js').WeatherService} weatherService
 * @returns {boolean} Whether a real saved location was restored.
 */
export function loadPreferences(weatherService) {
    const lat = readPref(PREF_KEYS.lat);
    const lon = readPref(PREF_KEYS.lon);
    const location = readPref(PREF_KEYS.location);
    const unit = readPref(PREF_KEYS.unit);
    const windUnit = readPref(PREF_KEYS.windUnit);

    // Older builds persisted the New York fallback as if the user had chosen
    // it, which froze them there; treat it as "no saved location" so
    // geolocation gets another chance.
    const hasSavedLocation = !!(lat && lon && location) && location !== DEFAULT_LOCATION_NAME;
    if (hasSavedLocation) {
        weatherService.setManualLocation(lat, lon, location);
    }
    if (unit === 'metric' || unit === 'imperial') {
        weatherService.unit = unit;
    }
    if (windUnit === 'metric' || windUnit === 'imperial') {
        weatherService.windUnit = windUnit;
    }
    return hasSavedLocation;
}

/** @param {import('../weather.js').WeatherService} weatherService */
export function savePreferences(weatherService) {
    // The New York fallback is a placeholder, not a choice worth remembering.
    if (weatherService.latitude && weatherService.location && weatherService.location !== DEFAULT_LOCATION_NAME) {
        writePref(PREF_KEYS.lat, String(weatherService.latitude));
        writePref(PREF_KEYS.lon, String(weatherService.longitude));
        writePref(PREF_KEYS.location, weatherService.location);
    }
    writePref(PREF_KEYS.unit, weatherService.unit);
    writePref(PREF_KEYS.windUnit, weatherService.windUnit);
}
