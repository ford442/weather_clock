/**
 * The moon disk's shading, written once (see `../kernel-ops.js`).
 *
 * `moonSurfaceKernel` is the single description of the terminator,
 * Lommel–Seeliger photometry, earthshine, horizon warmth, crater grain, and
 * Earth's shadow during a lunar eclipse. `MoonMaterial.js` runs it through the
 * GLSL executor for the WebGL `ShaderMaterial` and through the TSL executor
 * for the WebGPU node material; `shadeMoonReference()` runs it through the JS
 * executor so tests (and the e2e parity harness) have a number to compare the
 * GPUs against. There is no other copy of this math.
 *
 * Pure: no Three.js import.
 */

import { createJSOps } from '../kernel-ops.js';

/**
 * Every tuning constant of the disk's look. Passed explicitly to the kernel so
 * a caller (the parity harness) can, e.g., zero the crater grain on both
 * backends at once.
 */
export const MOON_SHADING = Object.freeze({
    /** nDotL range over which the terminator ramps (the Moon has no atmosphere: sharp, but not a step). */
    terminatorStart: -0.04,
    terminatorEnd: 0.05,
    /** Lommel–Seeliger term gain, and how much of it replaces the Lambert term. */
    scatterGain: 1.35,
    scatterMix: 0.85,
    /** Albedo at the zenith and fully reddened near the horizon. */
    litColor: /** @type {[number, number, number]} */ ([0.8, 0.8, 0.75]),
    horizonColor: /** @type {[number, number, number]} */ ([0.86, 0.7, 0.52]),
    /** Night side with no earthshine, and with full earthshine (faint by design). */
    darkColor: /** @type {[number, number, number]} */ ([0.015, 0.015, 0.022]),
    earthshineColor: /** @type {[number, number, number]} */ ([0.045, 0.06, 0.105]),
    /** Crater grain: amplitude and world-space frequency of the hash noise. */
    craterNoise: 0.1,
    craterNoiseScale: 2.0,
    /** The shadow branch only runs within penumbra + this many moon radii of the axis. */
    shadowReach: 1.0,
    /** Half-width (moon radii) of the umbra's edge, and how far the penumbra greys the face. */
    umbraEdge: 0.06,
    penumbraDarkening: 0.55,
    /** Umbra colour at Danjon L = 0 (dark brick) and L = 4 (bright copper). */
    copperDark: /** @type {[number, number, number]} */ ([0.16, 0.035, 0.02]),
    copperBright: /** @type {[number, number, number]} */ ([0.78, 0.36, 0.14]),
    /** Umbra brightness at L = 0 relative to L = 4. */
    copperFloor: 0.25,
    /** The umbra keeps some of the disk's photometry: max(scatter · gain, floor). */
    umbraScatterGain: 1.6,
    umbraScatterFloor: 0.5,
    /** Top of the Danjon scale. */
    danjonMax: 4
});

/** @typedef {typeof MOON_SHADING} MoonShading */

/**
 * Uniforms both materials expose, with their defaults. `updateMoonVisuals()`
 * drives them by name on either backend. `uShadowOffset = 1e3` means "no shadow".
 */
export const MOON_UNIFORMS = Object.freeze({
    uSunPosition: { type: /** @type {'vec3'} */ ('vec3'), value: /** @type {number[]} */ ([0, 0, 100]) },
    uBrightness: { type: /** @type {'float'} */ ('float'), value: 1 },
    uEarthshine: { type: /** @type {'float'} */ ('float'), value: 0 },
    uWarmth: { type: /** @type {'float'} */ ('float'), value: 0 },
    uShadowDir: { type: /** @type {'vec3'} */ ('vec3'), value: /** @type {number[]} */ ([0, 1, 0]) },
    uShadowOffset: { type: /** @type {'float'} */ ('float'), value: 1e3 },
    uUmbraRadius: { type: /** @type {'float'} */ ('float'), value: 2.6 },
    uPenumbraRadius: { type: /** @type {'float'} */ ('float'), value: 4.8 },
    uDanjon: { type: /** @type {'float'} */ ('float'), value: 2 }
});

/** @typedef {keyof typeof MOON_UNIFORMS} MoonUniformName */

/**
 * Per-fragment geometry the host supplies: world-space normal and position,
 * and the camera position. GLSL names them `vNormal` / `vWorldPosition` /
 * `cameraPosition`; TSL uses `normalWorld` / `positionWorld` / `cameraPosition`.
 * @typedef {{normal: import('../kernel-ops.js').KValue, worldPosition: import('../kernel-ops.js').KValue, cameraPosition: import('../kernel-ops.js').KValue}} MoonGeometryInputs
 */

/**
 * @param {import('../kernel-ops.js').KernelOps} k
 * @param {[number, number, number]} c
 */
const color = (k, c) => k.vec3(c[0], c[1], c[2]);

/**
 * The disk's colour for one fragment.
 *
 * @param {import('../kernel-ops.js').KernelOps} k
 * @param {MoonGeometryInputs & Record<MoonUniformName, import('../kernel-ops.js').KValue>} i
 * @param {MoonShading} [s]
 * @returns {{color: import('../kernel-ops.js').KValue, light: import('../kernel-ops.js').KValue, umbra: import('../kernel-ops.js').KValue}}
 */
export function moonSurfaceKernel(k, i, s = MOON_SHADING) {
    const normal = k.normalize(i.normal);
    const sunDir = k.normalize(k.sub(i.uSunPosition, i.worldPosition));
    const viewDir = k.normalize(k.sub(i.cameraPosition, i.worldPosition));

    const nDotL = k.dot(normal, sunDir);
    const muSun = k.max(nDotL, 0);
    const muView = k.max(k.dot(normal, viewDir), 0);

    // The Moon has no atmosphere, so the terminator is sharp; surface
    // roughness softens it only slightly.
    const terminator = k.smoothstep(s.terminatorStart, s.terminatorEnd, nDotL);

    // Lommel–Seeliger: the regolith back-scatters, so the lit face reads nearly
    // flat out to the limb instead of falling off like a Lambert sphere. That
    // is what makes the Moon look like a disk and keeps a crescent's edge crisp.
    const scatter = k.div(muSun, k.max(k.add(muSun, muView), 0.001));
    const light = k.clamp(k.mul(terminator, k.mix(muSun, k.mul(scatter, s.scatterGain), s.scatterMix)), 0, 1);

    // Crater grain: fract(sin(dot(p.xy · f, (12.9898, 78.233))) · 43758.5453).
    const grainCoord = k.mul(k.vec2(k.x(i.worldPosition), k.y(i.worldPosition)), s.craterNoiseScale);
    const grain = k.mul(k.fract(k.mul(k.sin(k.dot(grainCoord, k.vec2(12.9898, 78.233))), 43758.5453)), s.craterNoise);

    // Lit albedo: pale grey, reddened by extinction toward the horizon, then
    // scaled by the opposition surge × extinction brightness.
    const albedo = k.mix(color(k, s.litColor), color(k, s.horizonColor), i.uWarmth);
    const litColor = k.mul(k.sub(albedo, grain), i.uBrightness);

    const shadowedColor = k.mix(color(k, s.darkColor), color(k, s.earthshineColor), k.clamp(i.uEarthshine, 0, 1));
    const sunlit = k.mix(shadowedColor, litColor, light);

    // Earth's shadow, measured on the disk as seen (in moon radii): the
    // penumbra greys the face gently, the umbra turns it refracted-sunset copper.
    const onDisk = k.sub(normal, k.mul(viewDir, k.dot(normal, viewDir)));
    const distance = k.length(k.sub(onDisk, k.mul(i.uShadowDir, i.uShadowOffset)));
    const umbra = k.sub(
        1,
        k.smoothstep(k.sub(i.uUmbraRadius, s.umbraEdge), k.add(i.uUmbraRadius, s.umbraEdge), distance)
    );
    const penumbra = k.sub(1, k.smoothstep(i.uUmbraRadius, i.uPenumbraRadius, distance));
    const danjon = k.clamp(k.div(i.uDanjon, s.danjonMax), 0, 1);
    const copper = k.mul(
        k.mix(color(k, s.copperDark), color(k, s.copperBright), danjon),
        k.add(s.copperFloor, k.mul(1 - s.copperFloor, danjon))
    );
    // Grey the *sunlit* disk (photometry included), so entering the penumbra
    // is continuous. The original GLSL greyed the bare albedo, which made the
    // moon jump brighter the moment the shadow branch switched on.
    const shaded = k.mul(sunlit, k.sub(1, k.mul(s.penumbraDarkening, penumbra)));
    const eclipsed = k.mix(
        shaded,
        k.mul(copper, k.max(k.mul(scatter, s.umbraScatterGain), s.umbraScatterFloor)),
        umbra
    );

    const inShadow = k.lt(i.uShadowOffset, k.add(i.uPenumbraRadius, s.shadowReach));
    return {
        color: k.select(inShadow, eclipsed, sunlit),
        light,
        umbra: k.select(inShadow, umbra, 0)
    };
}

/**
 * @typedef {Object} MoonReferenceInputs
 * @property {number[]} normal  World-space surface normal.
 * @property {number[]} worldPosition
 * @property {number[]} cameraPosition
 * @property {Partial<Record<MoonUniformName, number|number[]>>} [uniforms]  Defaults from `MOON_UNIFORMS`.
 * @property {MoonShading} [shading]
 */

/**
 * The kernel evaluated on the CPU, in double precision. This is the number the
 * WebGL and WebGPU renders are both checked against.
 * @param {MoonReferenceInputs} inputs
 * @returns {{color: number[], light: number, umbra: number}}
 */
export function shadeMoonReference({ normal, worldPosition, cameraPosition, uniforms = {}, shading = MOON_SHADING }) {
    const k = createJSOps();
    /** @type {Record<string, number|number[]>} */
    const bound = {};
    for (const [name, spec] of Object.entries(MOON_UNIFORMS)) {
        bound[name] = /** @type {Record<string, number|number[]>} */ (uniforms)[name] ?? spec.value;
    }
    return /** @type {{color: number[], light: number, umbra: number}} */ (
        moonSurfaceKernel(k, /** @type {any} */ ({ ...bound, normal, worldPosition, cameraPosition }), shading)
    );
}
