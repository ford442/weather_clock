/**
 * geocode.js - Where the user is: browser geolocation and the Nominatim
 * (OpenStreetMap) search / reverse-geocoding requests.
 *
 * Nothing here touches `WeatherService` state. The functions return what they
 * found and `WeatherService` (or its caller) decides what to store, so the
 * failure policy (a `LocationStatus` plus a New York fallback) lives in one place.
 */

import { geocodeSearchUrl, reverseGeocodeUrl } from '../net/openMeteoClient.js';

/** Name given to the New York fallback; also how a persisted fallback is recognised. */
export const DEFAULT_LOCATION_NAME = 'New York, USA (default)';

/** The New York fallback used when there is no location at all. */
export const DEFAULT_LOCATION = Object.freeze({
    latitude: 40.7128,
    longitude: -74.006,
    name: DEFAULT_LOCATION_NAME,
    countryCode: 'us',
    windUnit: /** @type {'imperial'} */ ('imperial') // NYC default is US
});

// `maximumAge` lets a fix from the last 10 minutes answer instantly (Retry
// after a transient failure, reloads) instead of waking the GPS/wifi radio.
const GEOLOCATION_OPTIONS = Object.freeze({ timeout: 10000, maximumAge: 10 * 60 * 1000 });

/**
 * One Nominatim search hit.
 * @typedef {{lat: string, lon: string, display_name: string, address?: {country_code?: string}}} GeocodeResult
 */

/**
 * `navigator` isn't defined in every environment this module can load in
 * (Node's test runner, SSR, older Node versions), so geocoding requests
 * fall back to English rather than throwing a ReferenceError.
 * @returns {string}
 */
export function getBrowserLanguage() {
    return (typeof navigator !== 'undefined' && navigator.language) || 'en';
}

/**
 * @param {unknown} error a GeolocationPositionError (code 1/2/3) or anything else thrown
 * @returns {LocationFallbackReason}
 */
export function geolocationFailureReason(error) {
    const code = /** @type {{code?: number}|null|undefined} */ (error)?.code;
    if (code === 1) return 'denied';
    if (code === 3) return 'timeout';
    return 'unavailable';
}

/**
 * Nominatim place search.
 * @param {(url: string|URL, options?: {signal?: AbortSignal}) => Promise<any>} fetchJSON
 * @param {string} query
 * @param {AbortSignal} [signal] aborting it rejects with an `ABORTED` error (not logged)
 * @returns {Promise<GeocodeResult[]>}
 */
export async function searchPlaces(fetchJSON, query, signal) {
    try {
        return await fetchJSON(geocodeSearchUrl(query, getBrowserLanguage()), { signal });
    } catch (error) {
        if (/** @type {{code?: string}|null|undefined} */ (error)?.code !== 'ABORTED') {
            console.error('Search location failed:', error);
        }
        throw error;
    }
}

/**
 * Reverse-geocode a point. Never throws: on failure the name is "lat, lon".
 * @param {(url: string|URL) => Promise<any>} fetchJSON
 * @param {number} lat
 * @param {number} lon
 * @returns {Promise<{name: string, region: {countryCode: string|null}|null}>}
 *   `region` is null when Nominatim had no address (the caller then keeps its country/unit).
 */
export async function reverseGeocodePlace(fetchJSON, lat, lon) {
    const coordinates = `${lat.toFixed(2)}, ${lon.toFixed(2)}`;
    try {
        const data = await fetchJSON(reverseGeocodeUrl(lat, lon, getBrowserLanguage()));

        if (data.address) {
            const city = data.address.city || data.address.town || data.address.village;
            const country = data.address.country;
            return {
                name: city ? `${city}, ${country}` : country,
                region: { countryCode: data.address.country_code ?? null }
            };
        }
        return { name: coordinates, region: null };
    } catch (error) {
        console.error('Reverse geocoding failed:', error);
        return { name: coordinates, region: null };
    }
}

/** @returns {Promise<PermissionState|null>} null when the Permissions API can't say. */
async function geolocationPermission() {
    try {
        const status = await navigator.permissions?.query({ name: 'geolocation' });
        return status?.state ?? null;
    } catch {
        return null; // Older Safari rejects the 'geolocation' descriptor.
    }
}

/**
 * Ask the browser where the user is. Never throws.
 *
 * Unless `userInitiated`, a still-undecided permission is not requested —
 * a prompt nobody asked for reads as a hang. The UI offers a "Use my
 * location" button instead, and the click passes `userInitiated`.
 * @param {{ userInitiated?: boolean }} [options]
 * @returns {Promise<{ok: true, latitude: number, longitude: number}|{ok: false, reason: LocationFallbackReason}>}
 */
export async function locateUser({ userInitiated = false } = {}) {
    const geolocation = typeof navigator !== 'undefined' ? navigator.geolocation : undefined;
    if (!geolocation) return { ok: false, reason: 'unsupported' };

    if (!userInitiated) {
        const permission = await geolocationPermission();
        if (permission === 'denied') return { ok: false, reason: 'denied' };
        if (permission === 'prompt') return { ok: false, reason: 'prompt' };
    }

    try {
        // The browser's own `timeout` does not run while its permission
        // dialog is open, so a slow human is never reported as a timeout.
        /** @type {GeolocationPosition} */
        const position = await new Promise((resolve, reject) =>
            geolocation.getCurrentPosition(resolve, reject, GEOLOCATION_OPTIONS)
        );
        return { ok: true, latitude: position.coords.latitude, longitude: position.coords.longitude };
    } catch (error) {
        const reason = geolocationFailureReason(error);
        console.warn(
            `Geolocation failed (${reason}), using fallback location:`,
            /** @type {{message?: string}|null|undefined} */ (error)?.message
        );
        return { ok: false, reason };
    }
}
