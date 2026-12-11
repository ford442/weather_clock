import { MeteorSystem } from '../meteor-system.js';
import { SKY_FRAME, SkyLayer } from './sky-layer.js';

/**
 * Meteor showers. Equatorial: the streaks run away from radiants fixed on the
 * sky, so the host's rotation carries them. The pooled `LineSegments` are
 * built once; reduced motion keeps them dark.
 */
export class MeteorsLayer extends SkyLayer {
    /** @param {import('./sky-layer.js').SkyLayerContext} context */
    constructor(context) {
        super(context);
        this.id = 'meteors';
        this.frame = SKY_FRAME.EQUATORIAL;
        this.system = new MeteorSystem(context.parent, { radius: context.radius });
    }

    /** @param {import('./sky-layer.js').SkyObserverState} observer @param {import('./sky-layer.js').SkyFade} fade */
    update(observer, fade) {
        this.system.enabled = this.visible;
        this.system.reducedMotion = observer.reducedMotion;
        this.system.update(observer, fade);
    }

    /** @param {boolean} reducedMotion */
    setReducedMotion(reducedMotion) {
        this.system.reducedMotion = reducedMotion;
    }

    /** @returns {{id: string, visible: boolean, active: number, spawned: number, deterministic: boolean, activity: ReturnType<typeof import('../../sky/meteorShowers.js').getMeteorActivity>|null}} */
    getState() {
        return {
            id: this.id,
            visible: this.system.lines.visible,
            active: this.system.getActiveCount(),
            spawned: this.system.spawned,
            deterministic: this.system.deterministic,
            activity: this.system.activity
        };
    }

    dispose() {
        this.system.dispose();
    }
}
