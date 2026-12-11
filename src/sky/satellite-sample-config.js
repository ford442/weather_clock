/**
 * Satellite sample constants shared by the ephemeris (worker or inline) and the
 * drawing layer. Its own tiny module so the drawing layer can read them without
 * pulling SGP4 onto the main thread.
 */
export const SATELLITE_SAMPLE_CONFIG = Object.freeze({
    /** ISS trail: samples, and how far back in simulated time they reach. */
    trailSamples: 24,
    trailSpanMs: 90000,
    /** Trail vertices fade in over this band above the horizon, in degrees. */
    trailHorizonFadeDeg: 4,
    /** Brightness kept by an eclipsed ISS trail. */
    eclipsedTrailFactor: 0.25,
    /** The ISS stays findable among the other points. */
    issSizeBoost: 1.5
});

/** Sunlight off aluminium and solar panels: near-white, the ISS a touch warm. */
export const ISS_COLOR = Object.freeze([1.0, 0.94, 0.82]);
export const SATELLITE_COLOR = Object.freeze([0.86, 0.9, 0.96]);
