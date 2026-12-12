/**
 * Shareable sky state: one moment of the scene, encoded in the URL hash.
 *
 *   #sky=1;40.71,-74.01;1765497600000;1.0.0;clock
 *         v  lat,lon    simulationTime  C.Z.S  mode
 *
 * The location is rounded to 0.01° (≈1.1 km of latitude) before it is ever
 * encoded, so a shared link never carries a more precise position than that.
 * A hash, not a query string: it never reaches a server, not even ours.
 * Opening the link restores the place, the instant (held still, so an
 * eclipse or a meteor peak stays on screen), the sky layers and the mode.
 */

/** @typedef {'clock'|'timeline'|'forecast'} ShareMode */

/**
 * @typedef {{
 *   latitude: number,
 *   longitude: number,
 *   time: number,
 *   layers: {nightSky: number, zodiac: number, satellites: boolean},
 *   mode: ShareMode
 * }} SkyShareState
 */

export const SHARE_STATE_CONFIG = Object.freeze({
    version: 1,
    key: 'sky',
    /** Decimal places kept on lat/lon: 2 ≈ 1.1 km. */
    locationDecimals: 2,
    levels: { nightSky: 3, zodiac: 3 },
    modes: /** @type {readonly ShareMode[]} */ (['clock', 'timeline', 'forecast'])
});

/**
 * Round a coordinate to the shared precision (~1 km).
 * @param {number} value
 * @returns {number}
 */
export function roundForSharing(value) {
    const f = 10 ** SHARE_STATE_CONFIG.locationDecimals;
    const rounded = Math.round(value * f) / f;
    return Object.is(rounded, -0) ? 0 : rounded;
}

/**
 * @param {SkyShareState} state
 * @returns {string} The hash fragment, including the leading `#`.
 */
export function encodeSkyState(state) {
    const lat = roundForSharing(state.latitude).toFixed(SHARE_STATE_CONFIG.locationDecimals);
    const lon = roundForSharing(state.longitude).toFixed(SHARE_STATE_CONFIG.locationDecimals);
    const { nightSky, zodiac, satellites } = state.layers;
    const layers = `${nightSky | 0}.${zodiac | 0}.${satellites ? 1 : 0}`;
    const mode = SHARE_STATE_CONFIG.modes.includes(state.mode) ? state.mode : 'clock';
    return `#${SHARE_STATE_CONFIG.key}=${SHARE_STATE_CONFIG.version};${lat},${lon};${Math.round(state.time)};${layers};${mode}`;
}

/**
 * Parse a hash produced by {@link encodeSkyState}. Anything malformed or out
 * of range yields null, so a mangled link just opens the app normally.
 * @param {string} hash
 * @returns {SkyShareState|null}
 */
export function decodeSkyState(hash) {
    const raw = String(hash || '').replace(/^#/, '');
    const entry = raw.split('&').find((part) => part.startsWith(`${SHARE_STATE_CONFIG.key}=`));
    if (!entry) return null;
    const fields = decodeURIComponent(entry.slice(SHARE_STATE_CONFIG.key.length + 1)).split(';');
    if (fields.length !== 5 || Number(fields[0]) !== SHARE_STATE_CONFIG.version) return null;

    const [latText, lonText] = fields[1].split(',');
    const latitude = Number(latText);
    const longitude = Number(lonText);
    const time = Number(fields[2]);
    if (!Number.isFinite(latitude) || Math.abs(latitude) > 90) return null;
    if (!Number.isFinite(longitude) || Math.abs(longitude) > 180) return null;
    if (!Number.isFinite(time) || Math.abs(time) > 8.64e15) return null;

    const levels = fields[3].split('.').map(Number);
    if (levels.length !== 3 || levels.some((n) => !Number.isInteger(n) || n < 0)) return null;
    const [nightSky, zodiac, satellites] = levels;
    if (
        nightSky >= SHARE_STATE_CONFIG.levels.nightSky ||
        zodiac >= SHARE_STATE_CONFIG.levels.zodiac ||
        satellites > 1
    ) {
        return null;
    }

    const mode = /** @type {ShareMode} */ (fields[4]);
    if (!SHARE_STATE_CONFIG.modes.includes(mode)) return null;

    return {
        latitude: roundForSharing(latitude),
        longitude: roundForSharing(longitude),
        time,
        layers: { nightSky, zodiac, satellites: satellites === 1 },
        mode
    };
}

/**
 * The full link for a moment, on the current page's origin and path.
 * @param {SkyShareState} state
 * @param {{origin: string, pathname: string, search?: string}} [where]
 * @returns {string}
 */
export function buildShareUrl(state, where = globalThis.location) {
    // Keep only the parameters that change the page itself (not the mode,
    // which the hash carries, nor a test flag).
    const search = new URLSearchParams(where.search || '');
    search.delete('mode');
    const query = search.toString();
    return `${where.origin}${where.pathname}${query ? `?${query}` : ''}${encodeSkyState(state)}`;
}

/**
 * A display name for a shared place that reveals nothing beyond the
 * rounded coordinates themselves.
 * @param {number} latitude
 * @param {number} longitude
 * @returns {string}
 */
export function sharedPlaceName(latitude, longitude) {
    const ns = latitude >= 0 ? 'N' : 'S';
    const ew = longitude >= 0 ? 'E' : 'W';
    return `${Math.abs(latitude).toFixed(2)}°${ns}, ${Math.abs(longitude).toFixed(2)}°${ew}`;
}
