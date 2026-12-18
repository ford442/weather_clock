/**
 * Sky-layer shading written once (see `../kernel-ops.js`): the horizon fade the
 * star-sphere layers share, the Milky Way band, and the aurora curtain.
 * `src/shaders.js` generates the GLSL `ShaderMaterial` sources from these;
 * `MilkyWayMaterial.js` / `AuroraMaterial.js` build the TSL node materials from
 * the same functions; tests evaluate them with the JS executor.
 *
 * Texture sampling and `discard` stay with the host (they are not arithmetic):
 * the kernels take the sampled band colour/alpha as inputs and return an alpha
 * the GLSL host discards below `SKY_LAYER_SHADING.discardBelow`.
 *
 * Pure: no Three.js import.
 */

/** @typedef {import('../kernel-ops.js').KernelOps} KernelOps */
/** @typedef {import('../kernel-ops.js').KValue} KValue */

export const SKY_LAYER_SHADING = Object.freeze({
    /** Horizon fade on (world y / star-sphere radius): layers sink with the stars. */
    horizonFadeStart: -0.03,
    horizonFadeEnd: 0.04,
    /** Fragments fainter than this are discarded on WebGL (no blend cost, no depth). */
    discardBelow: 0.002
});

export const AURORA_SHADING = Object.freeze({
    /** Two travelling sine trains across the curtain; uv.x frequency, seed phase, time rate. */
    rayFrequencyA: 83.0,
    raySeedA: 13.0,
    rayRateA: 0.55,
    rayFrequencyB: 31.0,
    raySeedB: 5.0,
    rayRateB: 0.23,
    /** Rays modulate between this floor and 1. */
    rayFloor: 0.45,
    /** Lower hem: sharp rise over [0, hemRise], then (1 − v)^hemFalloff. */
    hemRise: 0.07,
    hemFalloff: 1.7,
    /** Ribbon ends fade over this fraction of uv.x at each side. */
    endFade: 0.18,
    /** Oxygen green at the hem, nitrogen/oxygen red-magenta at the top. */
    lowColor: /** @type {[number, number, number]} */ ([0.22, 1.0, 0.52]),
    highColor: /** @type {[number, number, number]} */ ([0.78, 0.22, 0.52]),
    colorShiftStart: 0.35,
    colorShiftEnd: 0.95
});

/**
 * Fade a sky layer out as it sinks under the horizon.
 * @param {KernelOps} k
 * @param {KValue} worldY
 * @param {KValue} horizonRadius  The star sphere's radius (`uHorizonRadius`).
 * @param {typeof SKY_LAYER_SHADING} [s]
 */
export function horizonFadeKernel(k, worldY, horizonRadius, s = SKY_LAYER_SHADING) {
    return k.smoothstep(s.horizonFadeStart, s.horizonFadeEnd, k.div(worldY, k.max(horizonRadius, 1)));
}

/**
 * The Milky Way ribbon: the baked band texture's tint, its surface brightness
 * scaled by the sky's opacity and the layer intensity, faded at the horizon.
 * @param {KernelOps} k
 * @param {{bandColor: KValue, bandAlpha: KValue, uOpacity: KValue, uIntensity: KValue, horizon: KValue}} i
 * @returns {{color: KValue, alpha: KValue}}
 */
export function milkyWayKernel(k, i) {
    return {
        color: i.bandColor,
        alpha: k.mul(k.mul(k.mul(i.bandAlpha, i.uOpacity), i.uIntensity), i.horizon)
    };
}

/**
 * The aurora curtain. uv.x runs along a ribbon, uv.y from its bright lower hem
 * (0) up into the fading red top (1); `seed` decorrelates the ribbons and
 * `uTime` drives the travelling rays (held still under reduced motion).
 * @param {KernelOps} k
 * @param {{u: KValue, v: KValue, seed: KValue, uTime: KValue, uOpacity: KValue, horizon: KValue}} i
 * @param {typeof AURORA_SHADING} [s]
 * @returns {{color: KValue, alpha: KValue}}
 */
export function auroraKernel(k, i, s = AURORA_SHADING) {
    const waveA = k.sin(
        k.add(k.add(k.mul(i.u, s.rayFrequencyA), k.mul(i.seed, s.raySeedA)), k.mul(i.uTime, s.rayRateA))
    );
    const waveB = k.sin(
        k.add(k.sub(k.mul(i.u, s.rayFrequencyB), k.mul(i.uTime, s.rayRateB)), k.mul(i.seed, s.raySeedB))
    );
    const rays = k.add(s.rayFloor, k.mul(1 - s.rayFloor, k.clamp(k.add(k.mul(k.mul(waveA, waveB), 0.5), 0.5), 0, 1)));
    const hem = k.mul(k.smoothstep(0, s.hemRise, i.v), k.pow(k.sub(1, i.v), s.hemFalloff));
    const ends = k.mul(k.smoothstep(0, s.endFade, i.u), k.smoothstep(0, s.endFade, k.sub(1, i.u)));
    const low = k.vec3(s.lowColor[0], s.lowColor[1], s.lowColor[2]);
    const high = k.vec3(s.highColor[0], s.highColor[1], s.highColor[2]);
    return {
        color: k.mix(low, high, k.smoothstep(s.colorShiftStart, s.colorShiftEnd, i.v)),
        alpha: k.mul(k.mul(k.mul(k.mul(i.uOpacity, hem), ends), rays), i.horizon)
    };
}
