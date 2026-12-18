/**
 * Volumetric cloud shading written once (see `../kernel-ops.js`), for #194.
 *
 * Every number the cloud march computes per sample lives here as a kernel:
 * where a ray enters and leaves a layer's shell, which temporal zone a point
 * belongs to, the layer's density from the sampled noise, the dual-lobe
 * Henyey–Greenstein phase, the Beer–Powder / multiple-scattering light energy,
 * the energy-conserving integration step, and the aerial-perspective blend.
 * `effects/clouds/cloud-shaders-glsl.js` generates the WebGL shaders from these
 * and `effects/clouds/CloudVolumeNode.js` the WebGPU (TSL) ones; the unit tests
 * run them through the JS executor.
 *
 * The host keeps what is not arithmetic: the loops, the early-outs, and the
 * texture fetches. A density kernel takes the already-sampled noise channels
 * as scalars.
 *
 * Pure: no Three.js import.
 */

import { SCENE_LAYOUT } from '../../scene-layout.js';

/** @typedef {import('../kernel-ops.js').KernelOps} KernelOps */
/** @typedef {import('../kernel-ops.js').KValue} KValue */

const ZONES = SCENE_LAYOUT.zones;

export const CLOUD_SHADING = Object.freeze({
    /** Scene units per tile of the 64³ noise, by layer. */
    lowTile: 18,
    lowDetailTile: 4.2,
    /** Noise runs this much faster in h than across, so a layer a few units deep still has vertical structure. */
    lowVerticalScale: 1.6,
    midTile: 30,
    midVerticalScale: 3.0,
    /** Cirrus streaks along the jet: long along-wind, narrow across. */
    highAlongTile: 34,
    highAcrossTile: 9,
    /** Longest path through the thin cirrus shell at grazing angles, scene units. */
    cirrusMaxPath: 2.4,
    /** Detail erosion depth (fraction of density the detail noise may eat). */
    detailErosion: 0.34,
    /** Glaciated tops (above the freezing level) erode this much less: fibrous, not cauliflower. */
    iceErosionScale: 0.45,
    /** Low-convective (stratiform) decks fill in this much more of the noise at the same cover. */
    stratusFill: 0.32,
    /** How much the Worley fbm (G..A) bends the Perlin–Worley shape (R). */
    fbmShapeWeight: 0.35,
    /** Density of the thinnest scattered cloud, relative to a full deck's. */
    sparseDensity: 0.4,
    /** Overcast stratiform decks keep at least this density once coverage passes `deckFloorStart`. */
    deckFloor: 0.42,
    deckFloorStart: 0.78,
    /** Ice crystals: a broader forward lobe than water droplets, and thin enough for one scattering octave. */
    cirrusEccentricity: 0.6,
    /** Phase: forward lobe, back lobe, and the back lobe's weight. */
    forwardG: 0.72,
    backG: -0.28,
    backWeight: 0.24,
    /** Multiple-scattering octaves (Wrenninge): extinction a^i, scattering b^i, eccentricity c^i. */
    octaveExtinction: 0.45,
    octaveScattering: 0.55,
    octaveEccentricity: 0.5,
    /** Beer–Powder: depth of the powder darkening; full strength looking away from the light. */
    powderScale: 2.4,
    /** Ambient light is darker under the cloud than at its top. */
    ambientBaseShade: 0.42,
    /** Narrative tint (temperature as colour) on the scattered light. */
    tintStrength: 0.38,
    /** Where in the low layer (0 = base, 1 = top) a cloud's shadow is sampled: its dense lower body. */
    shadowLowHeight: 0.4,
    /** Zones fan out with distance from this point, so the backdrop keeps the screen's thirds. */
    zoneFanOriginZ: SCENE_LAYOUT.camera.position.z,
    zoneFanDistance: SCENE_LAYOUT.camera.position.z,
    zoneBoundaryLeft: ZONES.current.minX,
    zoneBoundaryRight: ZONES.current.maxX
});

/**
 * Remap `v` from [lo, hi] to [0, 1], clamped. `hi − lo` is floored so a zero
 * span (no coverage) gives 0, not NaN.
 * @param {KernelOps} k
 * @param {KValue} v
 * @param {KValue} lo
 * @param {KValue} hi
 */
export function remap01Kernel(k, v, lo, hi) {
    return k.clamp(k.div(k.sub(v, lo), k.max(k.sub(hi, lo), 0.0001)), 0, 1);
}

/**
 * Layer height of a world point on the curved shells: `y + r²/(2R)`.
 * @param {KernelOps} k
 * @param {KValue} p  vec3 world position
 * @param {KValue} curvature  R
 */
export function shellHeightKernel(k, p, curvature) {
    const x = k.x(p);
    const z = k.z(p);
    return k.add(k.y(p), k.div(k.add(k.mul(x, x), k.mul(z, z)), k.mul(curvature, 2)));
}

/**
 * Where a ray crosses the shell `h = height`. Along a ray `h(t)` is a convex
 * parabola `a t² + b t + c`, so there are at most two crossings.
 * @param {KernelOps} k
 * @param {KValue} origin vec3
 * @param {KValue} dir vec3, normalised
 * @param {KValue} height
 * @param {KValue} curvature
 * @returns {{near: KValue, far: KValue, hit: KValue, inside: KValue}}
 *   `inside` is true when the origin is below the shell (`h(origin) < height`).
 */
export function shellCrossingKernel(k, origin, dir, height, curvature) {
    const dx = k.x(dir);
    const dz = k.z(dir);
    const ox = k.x(origin);
    const oz = k.z(origin);
    const a = k.max(k.div(k.add(k.mul(dx, dx), k.mul(dz, dz)), k.mul(curvature, 2)), 0.000001);
    const b = k.add(k.y(dir), k.div(k.add(k.mul(ox, dx), k.mul(oz, dz)), curvature));
    const c = k.sub(shellHeightKernel(k, origin, curvature), height);
    const disc = k.sub(k.mul(b, b), k.mul(k.mul(a, c), 4));
    const root = k.sqrt(k.max(disc, 0));
    const twoA = k.mul(a, 2);
    return {
        near: k.div(k.sub(k.mul(b, -1), root), twoA),
        far: k.div(k.add(k.mul(b, -1), root), twoA),
        hit: k.gt(disc, 0),
        inside: k.lt(c, 0)
    };
}

/**
 * The first stretch of a ray inside the slab `base ≤ h ≤ top` that matters.
 * A camera inside the slab whose ray dips under the base starts at the
 * re-entry: the near part is inside the near fade anyway.
 * @param {KernelOps} k
 * @param {KValue} origin
 * @param {KValue} dir
 * @param {KValue} base
 * @param {KValue} top
 * @param {KValue} curvature
 * @param {KValue} tMin  Never start closer than this.
 * @param {KValue} tMax  Never end further than this (scene depth / max distance).
 * @returns {{start: KValue, end: KValue}}  Empty when `start >= end`.
 */
export function layerIntervalKernel(k, origin, dir, base, top, curvature, tMin, tMax) {
    const lower = shellCrossingKernel(k, origin, dir, base, curvature);
    const upper = shellCrossingKernel(k, origin, dir, top, curvature);
    // Below the slab: base → top. Inside it: from here (or from where a ray that
    // dips under the base comes back) to the top. Above it (zoomed far out): in
    // through the top, out through the base, or back out through the top.
    const reenters = k.and(lower.hit, k.gt(lower.far, 0));
    const dips = k.and(lower.hit, k.gt(lower.near, 0));
    const start = k.select(
        lower.inside,
        lower.far,
        k.select(upper.inside, k.select(reenters, lower.far, 0), upper.near)
    );
    const end = k.select(upper.inside, upper.far, k.select(dips, lower.near, upper.far));
    return { start: k.max(start, tMin), end: k.min(end, tMax) };
}

/**
 * Zone coordinate of a point: its x, fanned out with distance behind the dial
 * so the backdrop keeps the past | present | future thirds of the screen.
 * @param {KernelOps} k
 * @param {KValue} p vec3
 * @param {typeof CLOUD_SHADING} [s]
 */
export function zoneCoordinateKernel(k, p, s = CLOUD_SHADING) {
    const depth = k.max(k.sub(s.zoneFanOriginZ, k.z(p)), s.zoneFanDistance);
    return k.div(k.mul(k.x(p), s.zoneFanDistance), depth);
}

/**
 * Past / present / future weights at a zone coordinate. The blend spans
 * `±overlap` around each hard boundary (`CLOUD_ZONE_OVERLAP`), and the three
 * weights always sum to 1.
 * @param {KernelOps} k
 * @param {KValue} zx
 * @param {KValue} overlap
 * @param {typeof CLOUD_SHADING} [s]
 * @returns {KValue} vec3 (past, current, future)
 */
export function zoneWeightsKernel(k, zx, overlap, s = CLOUD_SHADING) {
    const t1 = k.smoothstep(k.sub(s.zoneBoundaryLeft, overlap), k.add(s.zoneBoundaryLeft, overlap), zx);
    const t2 = k.smoothstep(k.sub(s.zoneBoundaryRight, overlap), k.add(s.zoneBoundaryRight, overlap), zx);
    const keep = k.sub(1, t2);
    return k.vec3(k.mul(k.sub(1, t1), keep), k.mul(t1, keep), t2);
}

/**
 * Vertical density profile inside a layer (`hn` = 0 at the base, 1 at the
 * top): flat-bottomed and flat-topped for stratus, a rounded dome for cumulus.
 * Zero outside [0, 1].
 * @param {KernelOps} k
 * @param {KValue} hn
 * @param {KValue} convective  0 = stratiform, 1 = convective
 */
export function heightProfileKernel(k, hn, convective) {
    const stratus = k.mul(k.smoothstep(0, 0.14, hn), k.sub(1, k.smoothstep(0.62, 1, hn)));
    const cumulus = k.mul(k.smoothstep(0, 0.07, hn), k.sub(1, k.smoothstep(0.3, 1, hn)));
    return k.mix(stratus, cumulus, convective);
}

/**
 * Density of the low (or, with `convective` scaled down, the mid) layer from
 * the sampled noise. Base: the (equalized) Perlin–Worley `n0` bent by the
 * Worley fbm `n1..n3`, shaped by the height profile, carved to the layer's
 * coverage — so a coverage of 0.6 leaves about 40 % of the layer clear.
 * Detail: the Worley fbm `d1..d3` at a finer tile erodes the edges — wispy at
 * the base, billowy at the top, softer where the top has glaciated.
 * @param {KernelOps} k
 * @param {{n0: KValue, n1: KValue, n2: KValue, n3: KValue, d1?: KValue, d2?: KValue, d3?: KValue,
 *   hn: KValue, coverage: KValue, convective: KValue, ice: KValue}} i
 *   Leave `d1..d3` out for the cheap light-march sample.
 * @param {typeof CLOUD_SHADING} [s]
 * @returns {{base: KValue, density: KValue}}
 */
export function layerDensityKernel(k, i, s = CLOUD_SHADING) {
    const fbm = k.add(k.add(k.mul(i.n1, 0.625), k.mul(i.n2, 0.25)), k.mul(i.n3, 0.125));
    const shape = k.clamp(k.add(i.n0, k.mul(k.sub(fbm, 0.5), s.fbmShapeWeight)), 0, 1);
    const profiled = k.mul(shape, heightProfileKernel(k, i.hn, i.convective));
    const fill = k.mul(s.stratusFill, k.sub(1, i.convective));
    const coverage = k.clamp(k.mul(i.coverage, k.add(1, fill)), 0, 1);
    const thickness = k.add(s.sparseDensity, k.mul(k.min(i.coverage, 1), 1 - s.sparseDensity));
    const carved = remap01Kernel(k, profiled, k.sub(1, coverage), 1);
    // A near-full stratiform deck has no clear holes: it keeps a floor of density, textured on top.
    const deck = k.mul(k.mul(k.smoothstep(s.deckFloorStart, 1, i.coverage), k.sub(1, i.convective)), s.deckFloor);
    const filled = k.max(carved, k.mul(deck, heightProfileKernel(k, i.hn, i.convective)));
    const base = k.mul(k.mul(filled, thickness), k.smoothstep(0, 0.02, i.coverage));
    if (i.d1 === undefined) return { base, density: base };
    const detail = k.add(k.add(k.mul(i.d1, 0.625), k.mul(i.d2, 0.25)), k.mul(i.d3, 0.125));
    const billow = k.mix(detail, k.sub(1, detail), k.clamp(k.mul(i.hn, 4), 0, 1));
    const erosion = k.mul(s.detailErosion, k.sub(1, k.mul(i.ice, s.iceErosionScale)));
    const density = remap01Kernel(k, base, k.mul(billow, erosion), 1);
    return { base, density };
}

/**
 * Cirrus density for the cheap 2D high layer: two Worley channels sampled in
 * jet-stretched coordinates, carved to coverage.
 * @param {KernelOps} k
 * @param {{n0: KValue, n1: KValue, coverage: KValue}} i
 */
export function cirrusDensityKernel(k, i) {
    const streak = k.add(k.mul(i.n0, 0.65), k.mul(i.n1, 0.35));
    const coverage = k.clamp(i.coverage, 0, 1);
    // Fibrous: the carved field is squared so only the cores of the streaks are dense.
    const carved = remap01Kernel(k, streak, k.sub(1, k.mul(coverage, 0.85)), 1);
    return k.mul(k.mul(carved, carved), coverage);
}

/**
 * Henyey–Greenstein phase function (normalised over the sphere).
 * @param {KernelOps} k
 * @param {KValue} cosTheta  cos of the angle between the view ray and the light direction
 * @param {KValue} g
 */
export function hgPhaseKernel(k, cosTheta, g) {
    const g2 = k.mul(g, g);
    const denom = k.max(k.sub(k.add(1, g2), k.mul(k.mul(g, 2), cosTheta)), 0.0001);
    return k.div(k.sub(1, g2), k.mul(k.pow(denom, 1.5), 4 * Math.PI));
}

/**
 * Dual-lobe HG: a strong forward lobe (silver lining) plus a weak back lobe.
 * @param {KernelOps} k
 * @param {KValue} cosTheta
 * @param {KValue} [eccentricity]  Multiplies both g (for the scattering octaves).
 * @param {typeof CLOUD_SHADING} [s]
 */
export function dualLobePhaseKernel(k, cosTheta, eccentricity = 1, s = CLOUD_SHADING) {
    return k.mix(
        hgPhaseKernel(k, cosTheta, k.mul(s.forwardG, eccentricity)),
        hgPhaseKernel(k, cosTheta, k.mul(s.backG, eccentricity)),
        s.backWeight
    );
}

/**
 * Light scattered by a thin cirrus sheet toward the eye: one octave of the
 * dual-lobe phase with the broader lobes of ice crystals, through the sheet's
 * own small optical depth.
 * @param {KernelOps} k
 * @param {{tau: KValue, cosTheta: KValue}} i
 * @param {typeof CLOUD_SHADING} [s]
 */
export function cirrusEnergyKernel(k, i, s = CLOUD_SHADING) {
    return k.mul(dualLobePhaseKernel(k, i.cosTheta, s.cirrusEccentricity, s), k.exp(k.mul(i.tau, -0.5)));
}

/**
 * Light reaching a sample, per unit of incoming radiance: Wrenninge's
 * multiple-scattering octaves over Beer's law (each octave less extinguished
 * and less forward-peaked), times the powder term, which darkens the
 * sun-facing-away edges and fades out when looking toward the light.
 * @param {KernelOps} k
 * @param {{tauLight: KValue, cosTheta: KValue, localDensity: KValue}} i
 *   `tauLight` is the optical depth toward the light; `localDensity` the
 *   sample's own σ·density, which sets the powder.
 * @param {number} [octaves]
 * @param {typeof CLOUD_SHADING} [s]
 */
export function lightEnergyKernel(k, i, octaves = 3, s = CLOUD_SHADING) {
    let energy = k.float(0);
    for (let o = 0; o < octaves; o++) {
        const a = s.octaveExtinction ** o;
        const b = s.octaveScattering ** o;
        const c = s.octaveEccentricity ** o;
        const beer = k.exp(k.mul(i.tauLight, -a));
        energy = k.add(energy, k.mul(k.mul(dualLobePhaseKernel(k, i.cosTheta, c, s), beer), b));
    }
    const powder = k.sub(1, k.exp(k.mul(i.localDensity, -s.powderScale)));
    const facing = k.add(k.mul(i.cosTheta, 0.5), 0.5);
    return k.mul(energy, k.mix(powder, 1, facing));
}

/**
 * One energy-conserving integration step (Hillaire 2016): the in-scattered
 * light `S` over a segment of extinction `sigmaT · ds`, integrated
 * analytically so the result does not depend on the step size.
 * @param {KernelOps} k
 * @param {{scattering: KValue, sigmaT: KValue, ds: KValue}} i  `scattering` is vec3 (light · σs · density)
 * @returns {{integrated: KValue, transmittance: KValue}}  Accumulate `color += T · integrated; T *= transmittance`.
 */
export function integrateStepKernel(k, i) {
    const transmittance = k.exp(k.mul(k.mul(i.sigmaT, i.ds), -1));
    const integrated = k.div(k.mul(i.scattering, k.sub(1, transmittance)), k.max(i.sigmaT, 0.0001));
    return { integrated, transmittance };
}

/**
 * The scattered light of one sample before integration: direct light from the
 * layer's light colour (already through the atmosphere) times the phase/octave
 * energy, plus ambient sky light that is darker at the base, all tinted by
 * the zone's temperature colour.
 * @param {KernelOps} k
 * @param {{lightColor: KValue, energy: KValue, ambient: KValue, hn: KValue, tint: KValue, density: KValue, sigma: KValue}} i
 * @param {typeof CLOUD_SHADING} [s]
 * @returns {KValue} vec3 scattering coefficient × radiance
 */
export function sampleScatteringKernel(k, i, s = CLOUD_SHADING) {
    const ambientShade = k.mix(s.ambientBaseShade, 1, k.clamp(i.hn, 0, 1));
    const light = k.add(k.mul(i.lightColor, i.energy), k.mul(i.ambient, ambientShade));
    const tinted = k.mul(light, k.mix(k.vec3(1, 1, 1), i.tint, s.tintStrength));
    return k.mul(tinted, k.mul(i.density, i.sigma));
}

/**
 * Density fade near the camera (so the eye never starts in a cloud) and at the
 * far end of the march (so the field dissolves into the sky, never a wall).
 * @param {KernelOps} k
 * @param {KValue} t  Distance along the ray.
 * @param {{nearStart: KValue, nearEnd: KValue, fadeStart: KValue, maxDistance: KValue}} u
 */
export function distanceFadeKernel(k, t, u) {
    return k.mul(k.smoothstep(u.nearStart, u.nearEnd, t), k.sub(1, k.smoothstep(u.fadeStart, u.maxDistance, t)));
}

/**
 * Aerial perspective on a finished layer: the cloud's light is attenuated by
 * the air in front of it and the air's own in-scatter fills in, in proportion
 * to how opaque the cloud is (premultiplied colour).
 * @param {KernelOps} k
 * @param {{color: KValue, alpha: KValue, distance: KValue, fogColor: KValue, fogDensity: KValue}} i
 * @returns {KValue} vec3
 */
export function aerialPerspectiveKernel(k, i) {
    const air = k.exp(k.mul(k.mul(i.distance, i.fogDensity), -1));
    return k.add(k.mul(i.color, air), k.mul(i.fogColor, k.mul(i.alpha, k.sub(1, air))));
}

/**
 * Cloud shadow on the ground: the fraction of direct light that gets through
 * one layer, from that layer's density where the light ray crosses its
 * middle, its thickness along the ray, and its extinction.
 * @param {KernelOps} k
 * @param {{density: KValue, thickness: KValue, sigma: KValue, lightY: KValue}} i
 *   `lightY` is the light direction's y; a low sun crosses more cloud.
 */
export function layerShadowKernel(k, i) {
    const path = k.div(i.thickness, k.max(i.lightY, 0.12));
    return k.exp(k.mul(k.mul(k.mul(i.density, i.sigma), path), -1));
}
