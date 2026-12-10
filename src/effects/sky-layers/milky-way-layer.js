import { MilkyWayBand } from '../milky-way.js';
import { SKY_FRAME, SkyLayer } from './sky-layer.js';

/**
 * The galactic band. Equatorial, built lazily on the first dark frame under a
 * tier that affords it, so daytime and low-tier sessions never bake its texture.
 */
export class MilkyWayLayer extends SkyLayer {
    /** @param {import('./sky-layer.js').SkyLayerContext} context */
    constructor(context) {
        super(context);
        this.id = 'milkyWay';
        this.frame = SKY_FRAME.EQUATORIAL;
        /** @type {MilkyWayBand|null} */
        this.band = null;
        /** @type {Date} */
        this._date = new Date();
    }

    /** @param {import('./sky-layer.js').SkyObserverState} observer */
    setObserver(observer) {
        this._date = observer.date;
        this.band?.setDate(observer.date);
    }

    /** @param {import('./sky-layer.js').SkyObserverState} _observer @param {import('./sky-layer.js').SkyFade} fade */
    update(_observer, fade) {
        const allowed = !!this.tier?.milkyWay;
        // Same twilight × cloud × skyglow product as the faint field; the band
        // is a dimmer surface, so it goes first (see MILKY_WAY_CONFIG).
        if (allowed && MilkyWayBand.opacityFor(fade.faint) > 0) this._ensureBand();
        this.band?.update(fade.faint, allowed);
    }

    _ensureBand() {
        if (this.band || this.context.disposed()) return;
        // After WebGPU init the band is born on the TSL path, so a WebGL
        // material never reaches the WebGPU renderer.
        this.band = new MilkyWayBand(this.context.parent, {
            radius: this.context.radius,
            nodeModules: this.context.nodeModules()
        });
        this.band.setDate(this._date);
    }

    /** @param {import('../../webgpu/materials/StarFieldMaterial.js').StarFieldNodeModules} modules */
    initWebGPU(modules) {
        this.band?.initWebGPU(modules);
    }

    /** @returns {{enabled: boolean, built: boolean, visible: boolean, opacity: number, backend: string|null}} */
    getState() {
        const state = this.band?.getState();
        return {
            enabled: !!this.tier?.milkyWay,
            built: !!state,
            visible: !!state?.visible,
            opacity: state?.opacity ?? 0,
            backend: state?.backend ?? null
        };
    }

    dispose() {
        this.band?.dispose();
        this.band = null;
    }
}
