import * as THREE from 'three';
import { buildStarFieldMaterialWebGPU, loadStarFieldNodeModules } from '../webgpu/materials/StarFieldMaterial.js';
import { equatorialToSceneMatrix, localSiderealTime } from '../sky/celestialCoordinates.js';
import { CONSTELLATIONS, STARS } from '../sky/starCatalog.js';
import { STAR_FIELD_CONFIG, SKY_QUALITY_TIERS, getSkyQualityTier } from './sky-layers/sky-quality.js';
import { DARK_SKY_FADE, SKY_FRAME } from './sky-layers/sky-layer.js';
import { disposeBatch, magnitudeToBrightness, magnitudeToPointSize, setStarUniforms } from './sky-layers/star-batch.js';
import { createFaintStars } from './sky-layers/faint-field.js';
import { CatalogLayer } from './sky-layers/catalog-layer.js';
import { ConstellationLayer } from './sky-layers/constellation-layer.js';
import { PlanetLayer } from './sky-layers/planet-layer.js';
import { ZodiacLayer } from './sky-layers/zodiac-layer.js';
import { MilkyWayLayer } from './sky-layers/milky-way-layer.js';
import { AuroraLayer } from './sky-layers/aurora-layer.js';
import { MeteorsLayer } from './sky-layers/meteors-layer.js';
import { SatellitesLayer } from './sky-layers/satellites-layer.js';

export { magnitudeToBrightness, magnitudeToPointSize };

export { STAR_FIELD_CONFIG, SKY_QUALITY_TIERS, getSkyQualityTier };

/** @typedef {import('./sky-layers/sky-quality.js').SkyQualityTier} SkyQualityTier */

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
         * Set by {@link initWebGPU}. Once present, the catalog and planets draw as
         * sized instanced sprites and any layer built later is born on TSL.
         * @type {import('../webgpu/materials/StarFieldMaterial.js').StarFieldNodeModules|null}
         */
        this._nodeModules = null;

        this.skyGroup = new THREE.Group();
        this.skyGroup.matrixAutoUpdate = false;
        this.skyGroup.renderOrder = -1;
        this.scene.add(this.skyGroup);

        /** @type {import('./sky-layers/sky-layer.js').SkyLayer[]} */
        this._layers = [];
        // The catalog mounts first, ahead of the filler field and every other layer.
        const catalog = this._register(SKY_FRAME.EQUATORIAL, (context) => new CatalogLayer(context));
        const faint = createFaintStars(this.radius, this._faintStarCount);
        this.faintMaterial = faint.material;
        this.faintStars = faint.points;
        this.skyGroup.add(this.faintStars);

        this.layers = {
            catalog,
            constellations: this._register(
                SKY_FRAME.EQUATORIAL,
                (context) => new ConstellationLayer(context, { catalogGeometry: catalog.geometry })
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

        this._applyQualityTier();
        const catalogMoved = this.layers.catalog.refreshPositions(this.observerDate);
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

    /** The catalog's data geometry (positions are re-precessed in place). */
    get catalogGeometry() {
        return this.layers.catalog.geometry;
    }
    /** The catalog's drawable: `Points` on WebGL, one sized instanced `Sprite` on WebGPU. */
    get catalogStars() {
        return this.layers.catalog.drawable;
    }
    get catalogMaterial() {
        return this.layers.catalog.material;
    }
    /** Primary catalog drawable, for callers that predate the layers. */
    get mesh() {
        return this.layers.catalog.drawable;
    }
    /** Uniform block of the catalog's active material. */
    get uniforms() {
        return this.layers.catalog.uniforms;
    }
    /** Julian centuries the catalog was last precessed to (NaN before the first refresh). */
    get catalogEpochCenturies() {
        return this.layers.catalog.epochCenturies;
    }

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

        const catalogMoved = this.layers.catalog.refreshPositions(this.observerDate);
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
     * load, in which case the toggle stays dark).
     * @param {boolean} visible
     * @returns {Promise<boolean>} false only when the layer could not be loaded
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

        setStarUniforms(this.faintMaterial, Date.now() * 0.001, faint, this.radius);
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
     * rebuild it); every layer converts its own drawables — the catalog moves to
     * sized instanced sprites so the bright stars have area rather than just
     * brightness.
     */
    async initWebGPU() {
        if (this._nodeModules) return;
        const modules = await loadStarFieldNodeModules();
        this._nodeModules = modules;

        const faintMaterial = buildStarFieldMaterialWebGPU(modules);
        faintMaterial.userData.starUniforms.uHorizonRadius.value = this.radius;
        this.faintMaterial.dispose();
        this.faintStars.material = faintMaterial;
        this.faintMaterial = faintMaterial;

        for (const layer of this._layers) await layer.initWebGPU(modules);
    }

    dispose() {
        this._disposed = true;
        // Reverse registration order: satellites, aurora, Milky Way, zodiac, planets, constellations, catalog.
        for (const layer of this._layers.slice().reverse()) layer.dispose();
        disposeBatch(this.skyGroup, this.faintStars, this.faintStars.geometry);
        this.scene.remove(this.skyGroup);
    }
}
