/**
 * Rain, snow and splash physics, written once (#193).
 *
 * Each kernel describes one particle's step against the op vocabulary in
 * `webgpu/kernel-ops.js`. `cpu-executor.js` runs them with the JS ops over
 * `Float32Array`s (the WebGL path); `gpu-executor.js` builds them as TSL compute
 * nodes over storage buffers (the WebGPU path). There is no second copy of the
 * physics: a change here lands on both backends.
 *
 * Kernels are scalar-only (x, y, z separately) so the JS executor never
 * allocates vectors per particle, and branch-free (`k.select`) so all
 * executors compute the same thing. Randomness is the PCG hash TSL ships,
 * reimplemented bit-exactly in JS (`kernel-ops.js#pcgHash`), seeded by
 * particle index, a per-system seed, and a frame counter, so given the same
 * inputs the two backends draw the same "random" respawns.
 *
 * Units are scene units and seconds. Geometry comes from `SCENE_LAYOUT`
 * (zones, volume) and `SUNDIAL_DIMENSIONS`, passed in as plain numbers.
 *
 * Pure: no Three.js import.
 */

/** @typedef {import('../../webgpu/kernel-ops.js').KernelOps} KernelOps */
/** @typedef {import('../../webgpu/kernel-ops.js').KValue} KValue */

export const PRECIPITATION_CONFIG = Object.freeze({
    /** Largest step a frame may take (time-warp / tab-restore spikes). */
    maxStep: 0.05,
    /** Active particles = intensity × budget × this, clamped to [minActive, budget]. */
    densityPerIntensity: 0.5,
    minActive: 50,
    rain: Object.freeze({
        /** Terminal fall speed range, units/s. */
        fallSpeedMin: 12,
        fallSpeedMax: 18,
        /** Horizontal speed per unit of wind speed (km/h), units/s. */
        windGain: 0.3,
        /** How fast a drop's horizontal velocity relaxes to the wind, 1/s. */
        windResponse: 6,
        /** WebGL streak length = velocity × this (0.5–0.7 units, about the WebGPU billboard). */
        streakSeconds: 0.04,
        /** Splashes sit this far above the surface they hit. */
        splashLift: 0.02,
        /** Opacity = min(maxOpacity, base + gain × intensity). */
        opacityBase: 0.3,
        opacityGain: 0.2,
        maxOpacity: 0.9
    }),
    snow: Object.freeze({
        fallSpeedMin: 1.2,
        fallSpeedMax: 3.0,
        windGain: 0.12,
        /** Swirl amplitude (units/s) and rate (rad/s). */
        turbulence: 0.35,
        turbulenceRate: 0.7,
        opacityBase: 0.3,
        opacityGain: 0.3,
        maxOpacity: 0.9
    }),
    splash: Object.freeze({
        /** Life drains 1 → 0 at this rate, 1/s. */
        lifeDecay: 3.0,
        /** Where a dead splash parks (below everything). */
        parkedY: -100
    })
});

/**
 * Seed salts: one per random draw, so draws for the same particle and frame
 * are decorrelated.
 */
const SALT = Object.freeze({ x: 0, y: 17, z: 31, fall: 47, phase: 53 });
/** Golden-ratio stride: frames hash far apart even for neighbouring indices. */
const FRAME_STRIDE = 0x9e3779b1;

/**
 * @typedef {Object} PrecipitationBounds
 * @property {number} minX  Zone X span (wraps).
 * @property {number} maxX
 * @property {number} minZ  Weather volume Z span (wraps).
 * @property {number} maxZ
 * @property {number} minY  Floor: below it a particle respawns.
 * @property {number} maxY  Top of the initial fill.
 * @property {number} resetY  Bottom of the respawn band [resetY, maxY].
 */

/**
 * The sundial as an analytic collider: a flat face on a tapered base.
 * @typedef {Object} SundialCollider
 * @property {number} faceRadius
 * @property {number} faceTop
 * @property {number} baseRadiusTop
 * @property {number} baseRadiusBottom
 * @property {number} baseTop
 * @property {number} baseBottom
 */

/**
 * @typedef {Object} ParticleIds
 * @property {KValue} index  uint particle index.
 * @property {KValue} seed   uint per-system seed.
 * @property {KValue} frame  uint step counter (0 for init).
 */

/**
 * Uniform random in [0, 1) for (particle, frame, salt).
 * @param {KernelOps} k
 * @param {ParticleIds} ids
 * @param {number} salt
 */
function random(k, ids, salt) {
    return k.hash(k.uadd(k.uadd(ids.index, ids.seed), k.uadd(k.umul(ids.frame, FRAME_STRIDE), salt)));
}

/**
 * GLSL-style wrap of `v` into [min, max).
 * @param {KernelOps} k
 * @param {KValue} v
 * @param {number} min
 * @param {number} max
 */
function wrap(k, v, min, max) {
    return k.add(k.mod(k.sub(v, min), max - min), min);
}

/**
 * @param {KernelOps} k
 * @param {ParticleIds} ids
 * @param {number} min
 * @param {number} max
 * @param {number} salt
 */
function randomIn(k, ids, min, max, salt) {
    return k.add(k.mul(random(k, ids, salt), max - min), min);
}

// ---------------------------------------------------------------------------
// Rain
// ---------------------------------------------------------------------------

/**
 * @typedef {Object} ParticleState
 * @property {KValue} px
 * @property {KValue} py
 * @property {KValue} pz
 * @property {KValue} vx
 * @property {KValue} vy
 * @property {KValue} vz
 */

/**
 * A drop's first placement: anywhere in the zone × volume, already falling.
 * @param {KernelOps} k
 * @param {ParticleIds} ids
 * @param {PrecipitationBounds} b
 * @param {typeof PRECIPITATION_CONFIG.rain} [c]
 * @returns {ParticleState}
 */
export function rainInitKernel(k, ids, b, c = PRECIPITATION_CONFIG.rain) {
    return {
        px: randomIn(k, ids, b.minX, b.maxX, SALT.x),
        py: randomIn(k, ids, b.minY, b.maxY, SALT.y),
        pz: randomIn(k, ids, b.minZ, b.maxZ, SALT.z),
        vx: k.float(0),
        vy: k.mul(randomIn(k, ids, c.fallSpeedMin, c.fallSpeedMax, SALT.fall), -1),
        vz: k.float(0)
    };
}

/**
 * Height of whatever a drop at (x, z) lands on: the dial face, the base's top
 * ring, its sloped side, or the volume floor.
 * @param {KernelOps} k
 * @param {KValue} x
 * @param {KValue} z
 * @param {SundialCollider} d
 * @param {number} floorY
 */
export function sundialSurfaceKernel(k, x, z, d, floorY) {
    const radius = k.sqrt(k.add(k.mul(x, x), k.mul(z, z)));
    const slope = k.div(k.sub(radius, d.baseRadiusTop), d.baseRadiusBottom - d.baseRadiusTop);
    const sideY = k.sub(d.baseTop, k.mul(slope, d.baseTop - d.baseBottom));
    return k.select(
        k.lt(radius, d.faceRadius),
        d.faceTop,
        k.select(k.lt(radius, d.baseRadiusTop), d.baseTop, k.select(k.lt(radius, d.baseRadiusBottom), sideY, floorY))
    );
}

/**
 * @typedef {Object} RainStepInputs
 * @property {ParticleState} state
 * @property {ParticleIds} ids
 * @property {KValue} dt  Seconds (clamped to `maxStep` inside).
 * @property {KValue} windX  Target horizontal velocity, units/s.
 * @property {KValue} windZ
 */

/**
 * One rain step: relax toward the wind, fall, wrap in X/Z, and respawn at the
 * top when the drop reaches the dial or the floor. `splash` marks a dial hit.
 * @param {KernelOps} k
 * @param {RainStepInputs} i
 * @param {PrecipitationBounds} b
 * @param {SundialCollider} d
 * @param {typeof PRECIPITATION_CONFIG.rain} [c]
 * @returns {ParticleState & {hit: KValue, splash: KValue, hitX: KValue, hitZ: KValue, surfaceY: KValue}}
 *     `hitX`/`hitZ`/`surfaceY` are where the drop struck (before it respawned).
 */
export function rainStepKernel(k, i, b, d, c = PRECIPITATION_CONFIG.rain) {
    const s = i.state;
    const dt = k.min(i.dt, PRECIPITATION_CONFIG.maxStep);
    const relax = k.min(k.mul(dt, c.windResponse), 1);
    const vx = k.add(s.vx, k.mul(k.sub(i.windX, s.vx), relax));
    const vz = k.add(s.vz, k.mul(k.sub(i.windZ, s.vz), relax));

    const x = wrap(k, k.add(s.px, k.mul(vx, dt)), b.minX, b.maxX);
    const y = k.add(s.py, k.mul(s.vy, dt));
    const z = wrap(k, k.add(s.pz, k.mul(vz, dt)), b.minZ, b.maxZ);

    const surfaceY = sundialSurfaceKernel(k, x, z, d, b.minY);
    // A dial hit is a drop *crossing* the surface this step, so drops seeded
    // below the face by the first fill fall on to the floor instead of all
    // splashing at once.
    const crossed = k.and(k.lt(y, surfaceY), k.gt(s.py, k.sub(surfaceY, 1e-4)));
    const splash = k.and(crossed, k.gt(surfaceY, b.minY));
    const hit = k.or(crossed, k.lt(y, b.minY));

    return {
        px: k.select(hit, randomIn(k, i.ids, b.minX, b.maxX, SALT.x), x),
        py: k.select(hit, randomIn(k, i.ids, b.resetY, b.maxY, SALT.y), y),
        pz: k.select(hit, randomIn(k, i.ids, b.minZ, b.maxZ, SALT.z), z),
        // A respawned drop starts wind-borne at a fresh terminal speed.
        vx: k.select(hit, i.windX, vx),
        vy: k.select(hit, k.mul(randomIn(k, i.ids, c.fallSpeedMin, c.fallSpeedMax, SALT.fall), -1), s.vy),
        vz: k.select(hit, i.windZ, vz),
        hit,
        splash,
        hitX: x,
        hitZ: z,
        surfaceY
    };
}

// ---------------------------------------------------------------------------
// Snow
// ---------------------------------------------------------------------------

/**
 * @param {KernelOps} k
 * @param {ParticleIds} ids
 * @param {PrecipitationBounds} b
 * @param {typeof PRECIPITATION_CONFIG.snow} [c]
 * @returns {ParticleState}
 */
export function snowInitKernel(k, ids, b, c = PRECIPITATION_CONFIG.snow) {
    return {
        px: randomIn(k, ids, b.minX, b.maxX, SALT.x),
        py: randomIn(k, ids, b.minY, b.resetY, SALT.y),
        pz: randomIn(k, ids, b.minZ, b.maxZ, SALT.z),
        vx: k.float(0),
        vy: k.mul(randomIn(k, ids, c.fallSpeedMin, c.fallSpeedMax, SALT.fall), -1),
        vz: k.float(0)
    };
}

/**
 * One snow step: fall, drift with the wind, swirl, wrap; flakes reaching the
 * floor respawn at `resetY` somewhere new along the zone.
 * @param {KernelOps} k
 * @param {RainStepInputs & {time: KValue}} i  `time` in seconds phases the swirl.
 * @param {PrecipitationBounds} b
 * @param {typeof PRECIPITATION_CONFIG.snow} [c]
 * @returns {ParticleState & {hit: KValue}}
 */
export function snowStepKernel(k, i, b, c = PRECIPITATION_CONFIG.snow) {
    const s = i.state;
    const dt = k.min(i.dt, PRECIPITATION_CONFIG.maxStep);
    // Per-flake phase comes from the frame-0 hash, so it is stable for life.
    const phase = k.add(k.mul(i.time, c.turbulenceRate), k.mul(random(k, { ...i.ids, frame: 0 }, SALT.phase), 20));
    const swirlX = k.mul(k.sin(k.add(phase, k.mul(s.py, 0.13))), c.turbulence);
    const swirlY = k.mul(k.cos(k.mul(phase, 0.73)), c.turbulence * 0.25);
    const swirlZ = k.mul(k.sin(k.mul(phase, 1.17)), c.turbulence);

    const x = wrap(k, k.add(s.px, k.mul(k.add(k.add(s.vx, i.windX), swirlX), dt)), b.minX, b.maxX);
    const y = k.add(s.py, k.mul(k.add(s.vy, swirlY), dt));
    const z = wrap(k, k.add(s.pz, k.mul(k.add(k.add(s.vz, i.windZ), swirlZ), dt)), b.minZ, b.maxZ);
    const hit = k.lt(y, b.minY);
    return {
        px: k.select(hit, randomIn(k, i.ids, b.minX, b.maxX, SALT.x), x),
        py: k.select(hit, b.resetY, y),
        pz: z,
        vx: s.vx,
        vy: s.vy,
        vz: s.vz,
        hit
    };
}

// ---------------------------------------------------------------------------
// Splash
// ---------------------------------------------------------------------------

/**
 * Drain a splash's life; a finished splash parks out of sight.
 * @param {KernelOps} k
 * @param {{life: KValue, py: KValue, dt: KValue}} i
 * @param {typeof PRECIPITATION_CONFIG.splash} [c]
 * @returns {{life: KValue, py: KValue}}
 */
export function splashStepKernel(k, i, c = PRECIPITATION_CONFIG.splash) {
    const life = k.sub(i.life, k.mul(k.min(i.dt, PRECIPITATION_CONFIG.maxStep), c.lifeDecay));
    const dead = k.lt(life, 1e-6);
    return {
        life: k.select(dead, 0, life),
        py: k.select(dead, c.parkedY, i.py)
    };
}

/**
 * How many of `budget` particles draw at a given intensity. Same rule on both
 * backends; only the budget differs (WebGPU's high tier is 5×).
 * @param {number} intensity
 * @param {number} budget
 * @returns {number}
 */
export function activeParticleCount(intensity, budget) {
    if (!(intensity > 0.01) || budget <= 0) return 0;
    const wanted = Math.floor(intensity * budget * PRECIPITATION_CONFIG.densityPerIntensity);
    return Math.min(budget, Math.max(Math.min(PRECIPITATION_CONFIG.minActive, budget), wanted));
}

/**
 * Wind (speed in km/h, direction it blows *from* in degrees) → target
 * horizontal velocity in scene units/s. +X is east, +Z north.
 * @param {number} windSpeed
 * @param {number} windDir
 * @param {number} gain
 * @returns {{x: number, z: number}}
 */
export function windVelocity(windSpeed, windDir, gain) {
    const rad = ((90 - windDir) * Math.PI) / 180;
    return { x: Math.cos(rad) * windSpeed * gain, z: -Math.sin(rad) * windSpeed * gain };
}
