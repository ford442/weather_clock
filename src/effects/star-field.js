import * as THREE from 'three';
import {
    buildStarFieldMaterialWebGPU,
    createStarFieldMaterial,
    loadStarFieldNodeModules
} from '../webgpu/materials/StarFieldMaterial.js';
import {
    DEG,
    HOURS_TO_RAD,
    equatorialToSceneMatrix,
    equatorialToVector,
    julianCenturies,
    localSiderealTime,
    precessFromJ2000
} from '../sky/celestialCoordinates.js';
import { CONSTELLATIONS, STARS, colorFromBV } from '../sky/starCatalog.js';
import { SCENE_LAYOUT } from '../scene-layout.js';
import { DARK_SKY_FADE, SKY_FRAME } from './sky-layers/sky-layer.js';
import {
    createSizedSprites,
    disposeBatch,
    magnitudeToBrightness,
    magnitudeToPointSize,
    replaceDrawable,
    setStarUniforms
} from './sky-layers/star-batch.js';
import { ConstellationLayer } from './sky-layers/constellation-layer.js';
import { PLANET_LAYER_CONFIG, PlanetLayer } from './sky-layers/planet-layer.js';
import { ZodiacLayer } from './sky-layers/zodiac-layer.js';
import { MilkyWayLayer } from './sky-layers/milky-way-layer.js';
import { AuroraLayer } from './sky-layers/aurora-layer.js';
import { MeteorsLayer } from './sky-layers/meteors-layer.js';
import { SATELLITES_HOST_CONFIG, SatellitesLayer } from './sky-layers/satellites-layer.js';

export { magnitudeToBrightness, magnitudeToPointSize };

export const STAR_FIELD_CONFIG = Object.freeze({
    radius: SCENE_LAYOUT.starSphere.radius,
    /** Procedural filler stars, so the catalog's ~190 real ones sit in a believable field. */
    faintStarCount: 2200,
    /** Rebuild catalog positions when precession has moved more than about a year. */
    precessionRebuildCenturies: 0.01,
    /** Planets barely move in a minute of simulated time. */
    planetRecomputeMs: PLANET_LAYER_CONFIG.recomputeMs,
    /** Pull live satellite elements at most this often (wall clock); matches the service-worker TTL. */
    satelliteRefreshMs: SATELLITES_HOST_CONFIG.refreshMs,
    /** Default location when the app has no fix yet (New York, matching AstronomyService). */
    defaultLatitude: 40.7128,
    defaultLongitude: -74.006
});

/**
 * How much sky each quality tier can afford.
 *
 * The ~190-star catalog is never trimmed: it is what makes the sky *true*, and
 * 190 points cost nothing. What scales is the procedural filler field — the
 * expensive part — and the constellation scaffolding, which is a second draw
 * call plus a per-frame line rebuild for something that is deliberately drawn
 * at very low opacity anyway. A low-tier machine therefore still gets real
 * stars and real planets in real places, just a thinner sky behind them.
 * The Milky Way band goes with the constellations: it is one draw call, but a
 * large translucent one, and it is never built on a tier that drops it.
 * The aurora curtain follows the same rule.
 *
 * @typedef {{faintStars: number, constellations: boolean, labels: boolean, milkyWay: boolean, aurora: boolean}} SkyQualityTier
 * @type {Readonly<Record<string, SkyQualityTier>>}
 */
export const SKY_QUALITY_TIERS = Object.freeze({
    high: {
        faintStars: STAR_FIELD_CONFIG.faintStarCount,
        constellations: true,
        labels: true,
        milkyWay: true,
        aurora: true
    },
    focused: {
        faintStars: STAR_FIELD_CONFIG.faintStarCount,
        constellations: true,
        labels: true,
        milkyWay: true,
        aurora: true
    },
    medium: { faintStars: 1100, constellations: true, labels: true, milkyWay: true, aurora: true },
    low: { faintStars: 450, constellations: false, labels: false, milkyWay: false, aurora: false },
    thumbnail: { faintStars: 200, constellations: false, labels: false, milkyWay: false, aurora: false }
});

/**
 * @param {string|null|undefined} quality
 * @returns {SkyQualityTier}
 */
export function getSkyQualityTier(quality) {
    return SKY_QUALITY_TIERS[String(quality)] ?? SKY_QUALITY_TIERS.high;
}

/** Deterministic PRNG so the filler star field is identical across reloads and screenshots. */
function mulberry32(seed) {
    let a = seed >>> 0;
    return function random() {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/**
 * The night sky host: real bright stars in their true positions and the
 * procedural filler field, plus a registry of {@link import('./sky-layers/sky-layer.js').SkyLayer}s
 * (constellations, planets, zodiac, Milky Way, aurora, satellites).
 *
 * The host owns the observer, the twilight/cloud/skyglow fades, the quality
 * tier, and one group (`skyGroup`) whose matrix carries the observer's latitude
 * and local sidereal time. Each layer declares its frame: equatorial layers are
 * mounted in `skyGroup` and turn with the stars for free; horizontal layers are
 * mounted on the scene and stay put on the horizon.
 */
export class StarField {
    /**
     * @param {THREE.Scene} scene
     * @param {{radius?: number, faintStarCount?: number, quality?: EffectQuality, liveSatelliteElements?: boolean}} [options]
     */
    constructor(scene, options = {}) {
        this.scene = scene;
        this.radius = options.radius ?? STAR_FIELD_CONFIG.radius;
        this._faintStarCount = options.faintStarCount ?? STAR_FIELD_CONFIG.faintStarCount;
        /** @type {EffectQuality} */
        this.quality = options.quality ?? 'high';
        this._tier = getSkyQualityTier(this.quality);

        this.observerDate = new Date();
        /** @type {number} */
        this.latitude = STAR_FIELD_CONFIG.defaultLatitude;
        /** @type {number} */
        this.longitude = STAR_FIELD_CONFIG.defaultLongitude;
        this.cloudCover = 0;
        this.lightPollution = 0;
        this.showLabels = false;
        this.reducedMotion = false;
        this._disposed = false;
        this._opacity = 0;
        /**
         * Julian centuries the catalog geometry was last precessed to. Positions
         * are allowed to lag the observer's date by up to
         * `precessionRebuildCenturies`, which is a year of precession — about
         * 50 arcseconds, well under a pixel.
         */
        this.catalogEpochCenturies = Number.NaN;
        /**
         * Set by {@link initWebGPU}. Once present, the catalog and planets draw as
         * sized instanced sprites and any layer built later is born on TSL.
         * @type {import('../webgpu/materials/StarFieldMaterial.js').StarFieldNodeModules|null}
         */
        this._nodeModules = null;

        this.skyGroup = new THREE.Group();
        this.skyGroup.matrixAutoUpdate = false;
        this.skyGroup.renderOrder = -1;
        this.scene.add(this.skyGroup);

        this._buildCatalogStars();
        this._buildFaintStars();

        /** @type {import('./sky-layers/sky-layer.js').SkyLayer[]} */
        this._layers = [];
        this.layers = {
            constellations: this._register(
                SKY_FRAME.EQUATORIAL,
                (context) => new ConstellationLayer(context, { catalogGeometry: this.catalogGeometry })
            ),
            planets: this._register(SKY_FRAME.EQUATORIAL, (context) => new PlanetLayer(context)),
            zodiac: this._register(
                SKY_FRAME.EQUATORIAL,
                (context) => new ZodiacLayer(context, { date: this.observerDate })
            ),
            milkyWay: this._register(SKY_FRAME.EQUATORIAL, (context) => new MilkyWayLayer(context)),
            aurora: this._register(SKY_FRAME.HORIZONTAL, (context) => new AuroraLayer(context)),
            satellites: this._register(
                SKY_FRAME.EQUATORIAL,
                (context) => new SatellitesLayer(context, { liveElements: options.liveSatelliteElements })
            ),
            meteors: this._register(SKY_FRAME.EQUATORIAL, (context) => new MeteorsLayer(context))
        };

        // `mesh` stays the primary catalog drawable so existing callers that reach
        // for it (quality tiers, disposal helpers) keep working.
        this.mesh = this.catalogStars;
        this.uniforms = this.catalogMaterial.uniforms;

        this._applyQualityTier();
        const catalogMoved = this._refreshCatalogPositions(this.observerDate);
        this.layers.planets.forceRefresh(this.observerDate);
        this.layers.constellations.setObserver(this.getObserverState(), { catalogMoved });
        this._refreshSkyRotation();
    }

    /**
     * Create a layer, mount it in the parent its frame calls for, and budget it
     * for the current tier. The frame is stated here and checked against the
     * layer's own, so placement never depends on parenting by accident.
     * @template {import('./sky-layers/sky-layer.js').SkyLayer} L
     * @param {import('./sky-layers/sky-layer.js').SkyFrame} frame
     * @param {(context: import('./sky-layers/sky-layer.js').SkyLayerContext) => L} create
     * @returns {L}
     */
    _register(frame, create) {
        const layer = create({
            parent: frame === SKY_FRAME.HORIZONTAL ? this.scene : this.skyGroup,
            radius: this.radius,
            nodeModules: () => this._nodeModules,
            disposed: () => this._disposed
        });
        if (layer.frame !== frame) {
            throw new Error(`Sky layer "${layer.id}" draws in the ${layer.frame} frame, registered as ${frame}`);
        }
        layer.build(this._tier);
        this._layers.push(layer);
        return layer;
    }

    /** @returns {import('./sky-layers/sky-layer.js').SkyObserverState} */
    getObserverState() {
        return {
            date: this.observerDate,
            latitude: this.latitude,
            longitude: this.longitude,
            cloudCover: this.cloudCover,
            lightPollution: this.lightPollution,
            reducedMotion: this.reducedMotion
        };
    }

    /** Frame and state of every registered layer, for debugging. */
    getLayerStates() {
        return this._layers.map((layer) => ({ id: layer.id, frame: layer.frame, state: layer.getState() }));
    }

    // ── Back-compat views onto the layers ─────────────────────────────────────

    get constellationLines() {
        return this.layers.constellations.lines;
    }
    get constellationMaterial() {
        return this.layers.constellations.material;
    }
    get _constellationLabels() {
        return this.layers.constellations.labels;
    }
    get planetPoints() {
        return this.layers.planets.points;
    }
    get planetMaterial() {
        return this.layers.planets.material;
    }
    get planetGeometry() {
        return this.layers.planets.geometry;
    }
    get _planetLabels() {
        return this.layers.planets.labels;
    }
    get zodiac() {
        return this.layers.zodiac.overlay;
    }
    /** @type {import('./milky-way.js').MilkyWayBand|null} */
    get milkyWay() {
        return this.layers.milkyWay.band;
    }
    /** @type {import('./aurora.js').AuroraCurtain|null} */
    get aurora() {
        return this.layers.aurora.curtain;
    }
    /**
     * The drawing satellite layer, loaded on first use (its own chunk), so null
     * in every session that never turns it on.
     * @type {import('./satellite-layer.js').SatelliteLayer|null}
     */
    get satellites() {
        return this.layers.satellites.layer;
    }
    get showConstellations() {
        return this.layers.constellations.visible;
    }
    get showPlanets() {
        return this.layers.planets.visible;
    }
    get showZodiac() {
        return this.layers.zodiac.visible;
    }
    get zodiacMode() {
        return this.layers.zodiac.mode;
    }
    get showSatellites() {
        return this.layers.satellites.visible;
    }
    get auroraSample() {
        return this.layers.aurora.sample;
    }
    get auroraKpOverride() {
        return this.layers.aurora.kpOverride;
    }

    // ── Geometry construction ────────────────────────────────────────────────

    _buildCatalogStars() {
        const count = STARS.length;
        const geometry = new THREE.BufferGeometry();
        const positions = new Float32Array(count * 3);
        const sizes = new Float32Array(count);
        const colors = new Float32Array(count * 3);

        for (let i = 0; i < count; i++) {
            const star = STARS[i];
            sizes[i] = magnitudeToPointSize(star.mag);
            const [r, g, b] = colorFromBV(star.bv);
            const brightness = magnitudeToBrightness(star.mag);
            colors[i * 3] = r * brightness;
            colors[i * 3 + 1] = g * brightness;
            colors[i * 3 + 2] = b * brightness;
        }

        geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
        geometry.setAttribute('size', new THREE.BufferAttribute(sizes, 1));
        geometry.setAttribute('aColor', new THREE.BufferAttribute(colors, 3));

        /** CPU-side catalog data; the drawable below reads from it on either backend. */
        this.catalogGeometry = geometry;
        this.catalogMaterial = createStarFieldMaterial();
        this.catalogMaterial.uniforms.uHorizonRadius.value = this.radius;
        /** @type {THREE.Points|THREE.Sprite} */
        this.catalogStars = new THREE.Points(geometry, this.catalogMaterial);
        this.catalogStars.renderOrder = -1;
        this.catalogStars.frustumCulled = false;
        this.skyGroup.add(this.catalogStars);
    }

    _buildFaintStars() {
        const count = this._faintStarCount;
        const geometry = new THREE.BufferGeometry();
        const positions = new Float32Array(count * 3);
        const sizes = new Float32Array(count);
        const colors = new Float32Array(count * 3);
        const random = mulberry32(0x5eed51);

        for (let i = 0; i < count; i++) {
            // Uniform on the sphere, in the equatorial frame so the filler
            // rotates with the catalog rather than sliding against it.
            const theta = 2 * Math.PI * random();
            const phi = Math.acos(2 * random() - 1);
            const sinPhi = Math.sin(phi);
            positions[i * 3] = this.radius * sinPhi * Math.cos(theta);
            positions[i * 3 + 1] = this.radius * sinPhi * Math.sin(theta);
            positions[i * 3 + 2] = this.radius * Math.cos(phi);

            const magnitude = 4 + random() * 2.2;
            sizes[i] = magnitudeToPointSize(magnitude);
            const brightness = magnitudeToBrightness(magnitude);
            const [r, g, b] = colorFromBV(random() * 1.2 - 0.2);
            colors[i * 3] = r * brightness;
            colors[i * 3 + 1] = g * brightness;
            colors[i * 3 + 2] = b * brightness;
        }

        geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
        geometry.setAttribute('size', new THREE.BufferAttribute(sizes, 1));
        geometry.setAttribute('aColor', new THREE.BufferAttribute(colors, 3));

        this.faintMaterial = createStarFieldMaterial();
        this.faintMaterial.uniforms.uHorizonRadius.value = this.radius;
        this.faintStars = new THREE.Points(geometry, this.faintMaterial);
        this.faintStars.renderOrder = -1;
        this.faintStars.frustumCulled = false;
        this.skyGroup.add(this.faintStars);
    }

    // ── Time / location driven refreshes ─────────────────────────────────────

    /**
     * Point the sky at an observer. Cheap to call every frame: the heavy
     * catalog rebuild only happens when precession has actually moved, and
     * layers throttle their own work (planets re-solve once a simulated minute).
     * @param {{date?: Date|number|string, latitude?: number|null, longitude?: number|null, cloudCover?: number|null}} observer
     */
    setObserver({ date, latitude, longitude, cloudCover } = {}) {
        if (date != null) {
            const when = date instanceof Date ? date : new Date(date);
            if (Number.isFinite(when.getTime())) this.observerDate = when;
        }
        if (latitude != null && Number.isFinite(latitude)) this.latitude = latitude;
        if (longitude != null && Number.isFinite(longitude)) this.longitude = longitude;
        if (cloudCover != null && Number.isFinite(cloudCover)) {
            this.cloudCover = Math.max(0, Math.min(100, cloudCover));
        }

        const catalogMoved = this._refreshCatalogPositions(this.observerDate);
        const state = this.getObserverState();
        for (const layer of this._layers) layer.setObserver(state, { catalogMoved });
        this._refreshSkyRotation();
    }

    /**
     * Bring every ephemeris-driven layer (planets, zodiac placements,
     * satellites) to the exact instant, skipping interpolation. Photo and
     * time-lapse capture await this before rendering so a frame never depends
     * on when a worker reply happened to land.
     * @param {Date|number} [date]
     * @returns {Promise<void>}
     */
    async syncEphemeris(date = this.observerDate) {
        await Promise.all([
            this.layers.planets.syncTo(date),
            this.layers.zodiac.syncTo(date),
            this.layers.satellites.syncTo(date)
        ]);
    }

    /**
     * Re-budget the sky for a quality tier. The filler field is allocated once
     * at full size and then drawn partially, so switching tiers costs a draw
     * range rather than a geometry rebuild — which also means the WebGPU
     * materials swapped in by {@link initWebGPU} survive the change.
     * @param {EffectQuality} quality
     */
    setQuality(quality) {
        this.quality = quality;
        this._tier = getSkyQualityTier(quality);
        this._applyQualityTier();
        for (const layer of this._layers) layer.build(this._tier);
    }

    _applyQualityTier() {
        const drawn = Math.max(0, Math.min(this._faintStarCount, this._tier.faintStars));
        this.faintStars.geometry.setDrawRange(0, drawn);
    }

    /** How many filler stars the active tier actually draws. */
    getRenderedFaintStarCount() {
        return Math.max(0, Math.min(this._faintStarCount, this._tier.faintStars));
    }

    /**
     * How much the sky is washed out by artificial light, 0 (dark site) to 1
     * (inner city). Dims the faint filler field far harder than the named
     * stars, which is how light pollution actually erases a sky.
     * @param {number} amount
     */
    setLightPollution(amount) {
        this.lightPollution = Math.max(0, Math.min(1, Number(amount) || 0));
    }

    /** @param {boolean} visible */
    setConstellationsVisible(visible) {
        this.layers.constellations.setVisible(visible);
    }

    /** @param {boolean} visible */
    setPlanetsVisible(visible) {
        this.layers.planets.setVisible(visible);
    }

    /**
     * Show or hide the zodiacal band. Off by default — it is a cultural layer
     * over the astronomy, not part of it.
     * @param {boolean} visible
     */
    setZodiacVisible(visible) {
        this.layers.zodiac.setVisible(visible);
    }

    /**
     * Pick the zodiac convention: `tropical` anchors the signs to the equinox,
     * `sidereal` keeps them on the constellations.
     * @param {import('../sky/zodiac.js').ZodiacMode} mode
     */
    setZodiacMode(mode) {
        this.layers.zodiac.setMode(mode);
    }

    /**
     * Show or hide the satellite layer. Off by default. The first time it is
     * turned on, the layer and SGP4 are fetched as a separate chunk; the
     * returned promise settles once the layer is drawing (or has failed to
     * load, in which case the toggle quietly stays dark).
     * @param {boolean} visible
     * @returns {Promise<void>}
     */
    setSatellitesVisible(visible) {
        return this.layers.satellites.show(visible, this.getObserverState());
    }

    /**
     * Reduced motion drops the ISS trail and holds the aurora's rays still.
     * @param {boolean} reducedMotion
     */
    setReducedMotion(reducedMotion) {
        this.reducedMotion = !!reducedMotion;
        for (const layer of this._layers) layer.setReducedMotion(this.reducedMotion);
    }

    /** @param {boolean} visible */
    setLabelsVisible(visible) {
        this.showLabels = !!visible;
        this.layers.planets.setLabelsVisible(this.showLabels);
        this.layers.constellations.setLabelsVisible(this.showLabels);
    }

    /**
     * Which planets to place. Defaults to the five naked-eye planets; pass
     * `ALL_PLANETS` to include Uranus and Neptune.
     * @param {string[]} ids
     */
    setPlanetSet(ids) {
        this.layers.planets.setPlanetSet(ids);
    }

    /**
     * @param {Date} date
     * @returns {boolean} Whether the catalog was re-precessed.
     */
    _refreshCatalogPositions(date) {
        const centuries = julianCenturies(date);
        if (
            Number.isFinite(this.catalogEpochCenturies) &&
            Math.abs(centuries - this.catalogEpochCenturies) < STAR_FIELD_CONFIG.precessionRebuildCenturies
        ) {
            return false;
        }
        this.catalogEpochCenturies = centuries;

        const positions = this.catalogGeometry.getAttribute('position');
        for (let i = 0; i < STARS.length; i++) {
            const star = STARS[i];
            const { ra, dec } = precessFromJ2000(star.raHours * HOURS_TO_RAD, star.decDeg * DEG, centuries);
            const vector = equatorialToVector(ra, dec, this.radius);
            positions.setXYZ(i, vector.x, vector.y, vector.z);
        }
        positions.needsUpdate = true;
        this.catalogGeometry.computeBoundingSphere();
        return true;
    }

    _refreshSkyRotation() {
        const lst = localSiderealTime(this.observerDate, this.longitude);
        const m = equatorialToSceneMatrix(lst, this.latitude);
        this.skyGroup.matrix.set(m[0], m[1], m[2], 0, m[3], m[4], m[5], 0, m[6], m[7], m[8], 0, 0, 0, 0, 1);
        this.skyGroup.matrixWorldNeedsUpdate = true;
    }

    // ── Per-frame visibility ─────────────────────────────────────────────────

    /**
     * Fade factor for the sun's height above the horizon. Stars are full
     * strength below nautical twilight and gone by civil twilight.
     * @param {number} sunY - Sun's scene-space height (the scene places it 20 units out).
     * @returns {number}
     */
    static twilightFade(sunY) {
        const fadeStart = -4.2; // ~-12° at radius 20 (nautical twilight)
        const fadeEnd = -2.1; // ~-6° at radius 20 (civil twilight)
        if (sunY < fadeStart) return 1;
        if (sunY >= fadeEnd) return 0;
        return 1 - (sunY - fadeStart) / (fadeEnd - fadeStart);
    }

    /**
     * @param {THREE.Vector3|null} [sunPos]
     */
    update(sunPos) {
        if (!sunPos) return;

        const twilight = StarField.twilightFade(sunPos.y);
        const observer = this.getObserverState();

        if (twilight <= 0.01) {
            this._opacity = 0;
            for (const layer of this._layers) layer.update(observer, DARK_SKY_FADE);
            this.skyGroup.visible = false;
            return;
        }

        // Cloud deck and skyglow both cut stars, and both hit the faint field
        // hardest — an overcast or city sky keeps only the brightest handful.
        const cloudFactor = 1 - 0.92 * Math.pow(this.cloudCover / 100, 1.4);
        const bright = twilight * cloudFactor * (1 - 0.35 * this.lightPollution);
        const faint = twilight * Math.pow(cloudFactor, 1.8) * (1 - 0.85 * this.lightPollution);

        this._opacity = bright;
        this.skyGroup.visible = true;
        this._refreshSkyRotation();

        const time = Date.now() * 0.001;
        setStarUniforms(this.catalogMaterial, time, bright, this.radius);
        setStarUniforms(this.faintMaterial, time, faint, this.radius);
        this.faintStars.visible = faint > 0.01 && this.getRenderedFaintStarCount() > 0;

        const fade = { twilight, bright, faint };
        for (const layer of this._layers) layer.update(observer, fade);
    }

    /**
     * The latest planetary K-index from the live feed, or null after a failed
     * fetch (which hides the curtain).
     * @param {import('../sky/aurora.js').KpSample|null} sample
     */
    setAuroraActivity(sample) {
        this.layers.aurora.setActivity(sample);
    }

    /**
     * Force a Kp for debugging (`setDebugAurora`), or clear it with null. The
     * curtain still needs a dark, clear-enough sky, exactly like a real one.
     * @param {number|null} kp
     */
    setAuroraKpOverride(kp) {
        this.layers.aurora.setKpOverride(kp);
    }

    /** Predicate inputs and drawn opacity, for `aetherDebug.getAuroraState()`. */
    getAuroraState() {
        return this.layers.aurora.describe(this.getObserverState());
    }

    /**
     * Whether the galactic band is built and how strongly it is drawn right
     * now, for `aetherDebug.getNightSkyState()`.
     * @returns {{enabled: boolean, built: boolean, visible: boolean, opacity: number, backend: string|null}}
     */
    getMilkyWayState() {
        return this.layers.milkyWay.getState();
    }

    /** Meteor streak pool and the shower activity behind it, for `aetherDebug.getSkyEvents()`. */
    getMeteorState() {
        return this.layers.meteors.getState();
    }

    /** Catalog sizes behind the current sky, for the debug API and tests. */
    getCatalogSummary() {
        return {
            stars: STARS.length,
            renderedFaintStars: this.getRenderedFaintStarCount(),
            constellations: this._tier.constellations ? CONSTELLATIONS.length : 0,
            quality: this.quality,
            satellites: this.layers.satellites.getState()
        };
    }

    /**
     * Satellites currently drawn, brightest first — empty while the layer is
     * off or not yet loaded.
     * @returns {import('../sky/satellites.js').SatellitePosition[]}
     */
    getSatellitePositions() {
        return this.layers.satellites.getPositions();
    }

    /** Current planet solutions, for the debug API and tests. */
    getPlanetPositions() {
        return this.layers.planets.getPositions();
    }

    /**
     * Swap in the WebGPU materials. The filler field keeps its `THREE.Points`
     * (1-pixel dust, still drawn through a draw range so quality tiers never
     * rebuild it); the catalog moves to sized instanced sprites so the bright
     * stars have area rather than just brightness, and each layer converts its
     * own drawables.
     */
    async initWebGPU() {
        if (this._nodeModules) return;
        const modules = await loadStarFieldNodeModules();
        this._nodeModules = modules;

        const faintMaterial = buildStarFieldMaterialWebGPU(modules);
        faintMaterial.userData.starUniforms.uHorizonRadius.value = this.radius;
        this.faintMaterial.dispose();
        this.faintStars.material = /** @type {any} */ (faintMaterial);
        this.faintMaterial = /** @type {any} */ (faintMaterial);

        const catalog = createSizedSprites(this.catalogGeometry, modules, this.radius);
        replaceDrawable(this.skyGroup, this.catalogStars, catalog.drawable);
        this.catalogMaterial.dispose();
        this.catalogStars = catalog.drawable;
        this.catalogMaterial = /** @type {any} */ (catalog.material);

        this.mesh = this.catalogStars;
        this.uniforms = this.catalogMaterial.userData.starUniforms;
        for (const layer of this._layers) await layer.initWebGPU(modules);
    }

    dispose() {
        this._disposed = true;
        // Reverse registration order: satellites, aurora, Milky Way, zodiac, planets, constellations.
        for (const layer of this._layers.slice().reverse()) layer.dispose();
        disposeBatch(this.skyGroup, /** @type {any} */ (this.catalogStars), this.catalogGeometry);
        disposeBatch(this.skyGroup, this.faintStars, this.faintStars.geometry);
        this.scene.remove(this.skyGroup);
    }
}
