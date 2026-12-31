import { SCENE_LAYOUT } from '../../scene-layout.js';
import { SKY_FRAME, SkyLayer } from './sky-layer.js';
import { getEphemerisClient } from '../../sky/ephemeris-client.js';

export const SATELLITES_HOST_CONFIG = Object.freeze({
    /** Pull live satellite elements at most this often (wall clock); matches the service-worker TTL. */
    refreshMs: 6 * 60 * 60 * 1000
});

/**
 * Whether the satellite layer may pull live elements from Celestrak. Only in a
 * real browser session, never under `?test=1` (Playwright baselines) or in unit
 * tests, which stay on the committed snapshot.
 * @returns {boolean}
 */
function liveSatelliteElementsAllowed() {
    if (typeof window === 'undefined' || !window.location) return false;
    return !new URLSearchParams(window.location.search).has('test');
}

/**
 * The lazy wrapper around the optional satellite layer. Equatorial: satellites
 * are solved to topocentric RA/Dec of date, so the sky group's rotation places
 * them. The drawing layer and SGP4 live in their own chunk (`satellites`) and are
 * only imported the first time someone turns satellites on — this file must
 * stay free of static imports from that chunk.
 */
export class SatellitesLayer extends SkyLayer {
    /**
     * @param {import('./sky-layer.js').SkyLayerContext} context
     * @param {{liveElements?: boolean, client?: import('../../sky/ephemeris-client.js').EphemerisClient}} [options]
     */
    constructor(context, options = {}) {
        super(context);
        this.id = 'satellites';
        this.frame = SKY_FRAME.EQUATORIAL;
        this.visible = false;
        this.reducedMotion = false;
        /** @type {import('../satellite-layer.js').SatelliteLayer|null} */
        this.layer = null;
        /** @type {Promise<import('../satellite-layer.js').SatelliteLayer|null>|null} */
        this._load = null;
        this._liveElements = options.liveElements ?? liveSatelliteElementsAllowed();
        this._client = options.client ?? null;
        this._refreshedAt = Number.NEGATIVE_INFINITY;
        this._webgpu = false;
        /** @type {import('./sky-layer.js').SkyObserverState|null} */
        this._observer = null;
    }

    /**
     * Show or hide. The first show fetches the chunk; the promise settles once
     * the layer is drawing (or failed to load, leaving the toggle dark).
     * @param {boolean} visible
     * @param {import('./sky-layer.js').SkyObserverState} [observer]
     * @returns {Promise<boolean>} false only when the layer could not be loaded
     */
    async show(visible, observer) {
        this.visible = !!visible;
        if (observer) this._observer = observer;
        if (!this.visible) {
            this.layer?.setVisible(false);
            return true;
        }
        const layer = await this._ensure();
        if (!layer) return this.context.disposed();
        // The toggle may have been flipped back off while the chunk loaded.
        if (!this.visible) return true;
        layer.setVisible(true);
        this._refreshPositions();
        this._refreshLiveElements();
        return true;
    }

    /** @param {boolean} visible */
    setVisible(visible) {
        void this.show(visible);
    }

    /** @returns {Promise<import('../satellite-layer.js').SatelliteLayer|null>} */
    _ensure() {
        if (this.layer) return Promise.resolve(this.layer);
        if (!this._load) {
            // With a worker, SGP4 and the element sets load there; the page only
            // fetches the drawing layer.
            const client = this._client ?? getEphemerisClient();
            this._load = Promise.all([import('../satellite-layer.js'), client.createSatelliteEngine()])
                .then(async ([{ SatelliteLayer }, engine]) => {
                    if (this.context.disposed()) {
                        engine.dispose();
                        return null;
                    }
                    const layer = new SatelliteLayer(this.context.parent, {
                        radius: SCENE_LAYOUT.orbital.radius,
                        reducedMotion: this.reducedMotion,
                        engine
                    });
                    if (this._webgpu) await layer.initWebGPU();
                    if (this.context.disposed()) {
                        layer.dispose();
                        return null;
                    }
                    this.layer = layer;
                    return layer;
                })
                .catch((error) => {
                    console.warn('Satellite layer failed to load:', error);
                    this._load = null;
                    return null;
                });
        }
        return this._load;
    }

    _refreshPositions() {
        const observer = this._observer;
        if (!observer) return;
        this.layer?.setDate(observer.date, { latitude: observer.latitude, longitude: observer.longitude });
    }

    /**
     * Lay live Celestrak elements over the bundled snapshot, at most once per
     * refresh window. Fire-and-forget: the snapshot is already drawing.
     */
    _refreshLiveElements() {
        if (!this._liveElements || !this.layer) return;
        const now = Date.now();
        if (now - this._refreshedAt < SATELLITES_HOST_CONFIG.refreshMs) return;
        this._refreshedAt = now;
        const layer = this.layer;
        const before = layer.catalog.catalogVersion;
        layer.engine
            .refreshLive()
            .then((summary) => {
                if (this.layer === layer && summary.catalogVersion !== before) layer.catalogChanged();
            })
            .catch((error) => console.warn('Satellite elements refresh failed:', error));
    }

    /**
     * Draw the exact ephemeris for an instant (capture paths), no interpolation.
     * @param {Date|number} date
     * @returns {Promise<void>}
     */
    async syncTo(date) {
        if (!this.visible || !this.layer) return;
        const observer = this._observer;
        await this.layer.syncTo(
            date,
            observer ? { latitude: observer.latitude, longitude: observer.longitude } : undefined
        );
    }

    /** @param {import('./sky-layer.js').SkyObserverState} observer */
    setObserver(observer) {
        this._observer = observer;
        if (this.visible) this._refreshPositions();
    }

    /**
     * Reduced motion drops the ISS trail; the points themselves still move.
     * @param {boolean} reducedMotion
     */
    setReducedMotion(reducedMotion) {
        this.reducedMotion = !!reducedMotion;
        this.layer?.setReducedMotion(this.reducedMotion);
        if (this.visible) this._refreshPositions();
    }

    /** @param {import('./sky-layer.js').SkyObserverState} _observer @param {import('./sky-layer.js').SkyFade} fade */
    update(_observer, fade) {
        this.layer?.update(this.visible ? fade.bright : 0);
    }

    async initWebGPU() {
        this._webgpu = true;
        await this.layer?.initWebGPU();
    }

    /** @returns {import('../../sky/satellites.js').SatellitePosition[]} */
    getPositions() {
        return this.visible ? (this.layer?.getPositions() ?? []) : [];
    }

    getState() {
        const summary = this.layer?.getSummary();
        return {
            enabled: this.visible,
            loaded: !!this.layer,
            tracked: summary?.tracked ?? 0,
            drawn: this.visible ? (summary?.drawn ?? 0) : 0,
            source: summary?.source ?? null,
            epochAgeDays: summary?.epochAgeDays ?? null,
            engine: summary?.engine ?? null
        };
    }

    dispose() {
        this.layer?.dispose();
        this.layer = null;
        this.visible = false;
    }
}
