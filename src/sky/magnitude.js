/**
 * Magnitude → drawing helpers shared by the main-thread point batches and the
 * ephemeris worker. Pure: no Three.js, no DOM, so the worker can import it.
 */

/**
 * Point size in pixels for an apparent magnitude. Linear in magnitude rather
 * than in flux: real flux ratios (Sirius is ~100× Vega's faintest neighbours)
 * would make bright stars into blobs.
 * @param {number} magnitude
 * @returns {number}
 */
export function magnitudeToPointSize(magnitude) {
    return Math.max(1, Math.min(9, 6.5 - 1.25 * magnitude));
}

/**
 * Relative brightness 0…1 for an apparent magnitude, used to scale star colour.
 * @param {number} magnitude
 * @returns {number}
 */
export function magnitudeToBrightness(magnitude) {
    return Math.max(0.25, Math.min(1, 1 - (magnitude + 1.5) / 7));
}
