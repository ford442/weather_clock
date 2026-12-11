import { ZodiacOverlay } from '../zodiac-overlay.js';
import { SKY_FRAME, SkyLayer } from './sky-layer.js';

/**
 * The optional zodiacal band. Equatorial: it parents into the host's sky group,
 * so the planets the host already draws land on its ecliptic line for free.
 * Off by default.
 */
export class ZodiacLayer extends SkyLayer {
    /**
     * @param {import('./sky-layer.js').SkyLayerContext} context
     * @param {{mode?: import('../../sky/zodiac.js').ZodiacMode, date?: Date}} [options]
     */
    constructor(context, options = {}) {
        super(context);
        this.id = 'zodiac';
        this.frame = SKY_FRAME.EQUATORIAL;
        this.visible = false;
        /** @type {import('../../sky/zodiac.js').ZodiacMode} */
        this.mode = options.mode === 'sidereal' ? 'sidereal' : 'tropical';
        this.overlay = new ZodiacOverlay(context.parent, { radius: context.radius, mode: this.mode });
        this._date = options.date ?? new Date();
        this.overlay.setDate(this._date);
    }

    /** @param {boolean} visible */
    setVisible(visible) {
        this.visible = !!visible;
        this.overlay.setVisible(this.visible);
    }

    /** @param {import('../../sky/zodiac.js').ZodiacMode} mode */
    setMode(mode) {
        this.mode = mode === 'sidereal' ? 'sidereal' : 'tropical';
        this.overlay.setMode(this.mode, this._date);
    }

    /** @param {import('./sky-layer.js').SkyObserverState} observer */
    setObserver(observer) {
        this._date = observer.date;
        this.overlay.setDate(observer.date);
    }

    /** @param {import('./sky-layer.js').SkyObserverState} _observer @param {import('./sky-layer.js').SkyFade} fade */
    update(_observer, fade) {
        this.overlay.update(fade.bright);
    }

    /** @param {Date|number} date */
    syncTo(date) {
        return this.visible ? this.overlay.syncTo(date) : Promise.resolve();
    }

    getState() {
        return this.overlay.getState();
    }

    dispose() {
        this.overlay.dispose();
    }
}
