// Single source of truth for the spatial layout of the 3-zone weather scene
// and the camera/sky/depth numbers that have to stay consistent with it.
// Particle systems, fog, lightning, ground, sky scale, and the star sphere
// all read from here instead of hardcoding X/Z/radius — see #109 / this issue.

/**
 * @typedef {Object} SceneZoneBounds
 * @property {number} minX
 * @property {number} maxX
 */

const PAST = Object.freeze(/** @type {SceneZoneBounds} */ ({ minX: -12, maxX: -4 }));
const CURRENT = Object.freeze(/** @type {SceneZoneBounds} */ ({ minX: -4, maxX: 4 }));
const FUTURE = Object.freeze(/** @type {SceneZoneBounds} */ ({ minX: 4, maxX: 12 }));

/**
 * @typedef {Object} SceneWeatherVolume
 * @property {number} minZ Z wrap/spawn bounds for rain, snow, dust, pollen, and lightning.
 * @property {number} maxZ
 * @property {number} minY Floor: falling particles respawn once below it; also the bottom of the initial fill.
 * @property {number} maxY Top of the initial fill and of the respawn band.
 * @property {number} resetY Bottom of the respawn band `[resetY, maxY]` for particles that hit the floor.
 * @property {number} dustMaxY Wind dust hugs the ground: it lives in `[0, dustMaxY]`.
 * @property {number} lightningY Height of the lightning flash light.
 */

// Precipitation shares fog's Z span so every weather layer occupies the same
// slab; a long wind can only wrap particles around inside it.
const WEATHER_Z = Object.freeze({ minZ: -8, maxZ: 8 });
const VOLUME = Object.freeze(
    /** @type {SceneWeatherVolume} */ ({
        minZ: WEATHER_Z.minZ,
        maxZ: WEATHER_Z.maxZ,
        minY: -5,
        maxY: 20,
        resetY: 15,
        dustMaxY: 8,
        lightningY: 10
    })
);

/**
 * The volumetric cloud field (#194). Layers are shells over an exaggerated
 * planet: a sample's layer height is `h = y + r² / (2 · curvatureRadius)`,
 * with `r` its horizontal distance from the dial. Over the dial the shells are
 * flat and physical (shadows, rain), and toward the horizon they bend down
 * into the backdrop, where the default camera (eye at y = 5, pitched down at
 * the dial) can see low, mid, and high stacked in depth. Heights are scene
 * units of `h`; `sky/cloud-layers.js` maps Open-Meteo's metres onto them.
 */
const CLOUDS = Object.freeze({
    curvatureRadius: 40,
    /** Clouds may drift this far past their zone's hard edges (also the zone blend half-width). */
    zoneOverlap: 2.2,
    /** The march never goes past this distance from the camera… */
    maxDistance: 64,
    /** …and density fades out over the last stretch before it. */
    fadeStart: 46,
    /** Density fades in over this distance from the camera so the eye never starts inside a cloud. */
    nearFade: Object.freeze({ start: 1.2, end: 6 }),
    low: Object.freeze({
        /** Cloud base for the lowest / highest lifting condensation level. */
        baseMin: 3.3,
        baseMax: 5.4,
        /** Scene units per metre of cloud depth (2 km of cumulus ≈ 2.6 units). */
        unitsPerMetre: 0.0013,
        /** A cumulonimbus may tower up to here, through the mid and high shells. */
        towerTop: 12.2
    }),
    mid: Object.freeze({ base: 7.4, thickness: 1.5 }),
    high: Object.freeze({ base: 11.2, thickness: 0.9 })
});

/**
 * Camera near/far vs sky vs star sphere:
 * `camera.far` (2e6) > `sky.scale` (450000) > `starSphere.radius` (2000) so
 * the star sphere sits inside the sky disc and well away from the sundial.
 * Depth is logarithmic: the in-repo sky material (`webgpu/materials/SkyMaterial.js`)
 * neither tests nor writes depth, so it no longer fights log depth or bloom.
 *
 * Shadow cameras stay tight around the sundial on purpose — weather volumes
 * and the sky disc live far outside `shadows.cameraFar`.
 */
export const SCENE_LAYOUT = Object.freeze({
    zones: Object.freeze({
        past: PAST,
        current: CURRENT,
        future: FUTURE
    }),
    /** Inclusive X span of all three zones (cloud default when no zone is given). */
    sceneSpan: Object.freeze({ minX: PAST.minX, maxX: FUTURE.maxX }),
    // Z-axis wrap bounds shared by fog planes drifting within a zone.
    fog: WEATHER_Z,
    /** Volumetric cloud shells; see `CLOUDS` above. */
    clouds: CLOUDS,
    /**
     * The only source of Z and spawn-Y for rain, snow, dust, pollen, and
     * lightning (WebGL and WebGPU). X still comes from the zone; Z wraps here
     * the same way X wraps on the zone, so no wind or time-warp can walk a
     * particle out of the scene.
     */
    volume: VOLUME,
    // Lightning only strikes the present (center) zone; Z/Y come from `volume`.
    lightning: CURRENT,
    ground: Object.freeze({ radius: 3.6, y: -0.02 }),
    camera: Object.freeze({
        near: 0.1,
        far: 2_000_000,
        fov: 75,
        position: Object.freeze({ x: 0, y: 5, z: 8 }),
        lookAt: Object.freeze({ x: 0, y: 0, z: 0 })
    }),
    sky: Object.freeze({ scale: 450000 }),
    starSphere: Object.freeze({ radius: 2000 }),
    /**
     * Shell the satellite layer is painted on. Strictly between
     * `starSphere.radius` and `sky.scale` (`starSphere.radius < orbital.radius
     * < sky.scale < camera.far`), so a satellite and a star at the same alt/az
     * no longer share one depth under logarithmic depth. Directions still come
     * from topocentric RA/Dec through `StarField.skyGroup`; only the radial
     * distance differs.
     */
    orbital: Object.freeze({ radius: 20000 }),
    depth: Object.freeze({
        /**
         * Logarithmic depth on both backends — the right fix for a 2e6 far
         * plane. The sky dome is depth-agnostic (no `gl_FragDepth`, no z = w),
         * and every hand-written GLSL shader includes the `LOG_DEPTH_*` chunks
         * from `shaders.js` so it sorts against built-in materials. WebGPU
         * would prefer reverse-Z, but Three r181's `WebGPURenderer` does not
         * expose it; see `RendererFactory.DEFAULT_OPTIONS`.
         */
        mode: /** @type {'linear'|'logarithmic'} */ ('logarithmic')
    }),
    shadows: Object.freeze({
        cameraNear: 0.5,
        cameraFar: 50
    })
});

/**
 * @param {string|undefined} zoneName
 * @returns {SceneZoneBounds}
 */
export function getZoneBounds(zoneName) {
    if (zoneName === 'past') return SCENE_LAYOUT.zones.past;
    if (zoneName === 'future') return SCENE_LAYOUT.zones.future;
    return SCENE_LAYOUT.zones.current;
}
