/**
 * lightning-activity.js - How often lightning strikes, and how far away each
 * strike is taken to be. Pure: no Three.js, no DOM.
 */

export const LIGHTNING_CONFIG = Object.freeze({
    /** Strikes per second at full activity. */
    maxRatePerSecond: 0.6,
    /** A thunderstorm code with data saying "quiet" still flashes now and then. */
    stormFloorPerSecond: 0.08,
    /** `lightning_potential` (J/kg) at which activity saturates. */
    potentialSaturation: 20,
    /** CAPE (J/kg) below which convection is too weak to spark, and where it saturates. */
    capeOnset: 500,
    capeSaturation: 2500,
    /** Rain intensity (0..1) needed before CAPE alone may spark. */
    capeRainGate: 0.1,
    /** Notional distance of the nearest and farthest strike, km. */
    minDistanceKm: 0.5,
    maxDistanceKm: 5
});

/** @param {number} v */
const clamp01 = (v) => Math.max(0, Math.min(1, v));

/**
 * Lightning from the data: `lightning_potential` where the model has it, else
 * CAPE, else the weather code alone. CAPE is only fuel, so without a
 * thunderstorm code it needs rain to be falling before it counts.
 * @param {WeatherSnapshot|null|undefined} snapshot
 * @returns {number} strikes per second
 */
export function lightningRatePerSecond(snapshot) {
    if (!snapshot) return 0;
    const cfg = LIGHTNING_CONFIG;
    const storm = (snapshot.weatherCode ?? 0) >= 95;
    const { lightningPotential, cape } = snapshot;

    let activity;
    if (lightningPotential != null) {
        activity = clamp01(lightningPotential / cfg.potentialSaturation);
    } else if (cape != null) {
        const convecting = storm || (snapshot.rainIntensity ?? 0) >= cfg.capeRainGate;
        activity = convecting ? clamp01((cape - cfg.capeOnset) / (cfg.capeSaturation - cfg.capeOnset)) : 0;
    } else {
        activity = storm ? 1 : 0;
    }

    const rate = activity * cfg.maxRatePerSecond;
    return storm ? Math.max(rate, cfg.stormFloorPerSecond) : rate;
}

/**
 * The scene is a few metres deep; a strike's depth in it stands for how far away
 * it is, farthest at the back.
 * @param {number} depth01 0 (nearest) .. 1 (farthest)
 * @returns {number} km
 */
export function strikeDistanceKm(depth01) {
    const { minDistanceKm, maxDistanceKm } = LIGHTNING_CONFIG;
    return minDistanceKm + clamp01(depth01) * (maxDistanceKm - minDistanceKm);
}
