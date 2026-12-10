import { AuroraCurtain, AURORA_RENDER_CONFIG } from '../aurora.js';
import { auroraVisibility, kpSampleApplies } from '../../sky/aurora.js';
import { SKY_FRAME, SkyLayer } from './sky-layer.js';

/**
 * The aurora curtain. Horizontal (alt/az): it stands toward the geomagnetic
 * pole whatever the sidereal time, so the host mounts it on the scene rather
 * than in the turning sky group. Built only once a night passes the Kp floor.
 */
export class AuroraLayer extends SkyLayer {
    /** @param {import('./sky-layer.js').SkyLayerContext} context */
    constructor(context) {
        super(context);
        this.id = 'aurora';
        this.frame = SKY_FRAME.HORIZONTAL;
        /** @type {AuroraCurtain|null} */
        this.curtain = null;
        /** @type {import('../../sky/aurora.js').KpSample|null} */
        this.sample = null;
        /**
         * Debug override (`setDebugAurora`); beats the live sample and its time window.
         * @type {number|null}
         */
        this.kpOverride = null;
        this.opacity = 0;
        /** @type {import('./sky-layer.js').SkyObserverState|null} */
        this._observer = null;
    }

    /** @param {import('../../sky/aurora.js').KpSample|null} sample */
    setActivity(sample) {
        this.sample = sample && Number.isFinite(sample.kp) && Number.isFinite(sample.time) ? sample : null;
    }

    /** @param {number|null} kp */
    setKpOverride(kp) {
        this.kpOverride = kp != null && Number.isFinite(kp) ? Math.max(0, Math.min(9, kp)) : null;
    }

    /**
     * Kp driving the curtain right now, or null when there is none for this instant.
     * @param {Date} date
     * @returns {number|null}
     */
    effectiveKp(date) {
        if (this.kpOverride != null) return this.kpOverride;
        return kpSampleApplies(this.sample, date) ? (this.sample?.kp ?? null) : null;
    }

    /**
     * Fade the curtain with twilight and cloud. Cloud is already inside the
     * predicate's intensity, so it snuffs the curtain the way it snuffs stars.
     * @param {import('./sky-layer.js').SkyObserverState} observer
     * @param {import('./sky-layer.js').SkyFade} fade
     */
    update(observer, fade) {
        this._observer = observer;
        const visibility = auroraVisibility({
            latitudeDeg: observer.latitude,
            kp: this.effectiveKp(observer.date),
            cloudCover: observer.cloudCover / 100
        });
        const dimming = 1 - AURORA_RENDER_CONFIG.lightPollutionDimming * observer.lightPollution;
        const opacity = this.tier?.aurora && visibility.visible ? fade.twilight * visibility.intensity * dimming : 0;
        this.opacity = opacity;
        if (opacity > 0.002 && !this.curtain && !this.context.disposed()) {
            // Born on the TSL path after WebGPU init, like the Milky Way.
            this.curtain = new AuroraCurtain(this.context.parent, { nodeModules: this.context.nodeModules() });
        }
        this.curtain?.update({ opacity, bearing: visibility.bearing, reducedMotion: observer.reducedMotion });
    }

    /** @param {import('../../webgpu/materials/StarFieldMaterial.js').StarFieldNodeModules} modules */
    initWebGPU(modules) {
        this.curtain?.initWebGPU(modules);
    }

    /**
     * Predicate inputs and drawn opacity, for `aetherDebug.getAuroraState()`.
     * @param {import('./sky-layer.js').SkyObserverState} observer
     * @returns {{inputs: import('../../sky/aurora.js').AuroraInputs, source: 'debug'|'swpc'|null, sampleTime: number|null, enabled: boolean, built: boolean, backend: string|null, visible: boolean, intensity: number, bearing: number, kpFloor: number, opacity: number, reducedMotion: boolean}}
     */
    describe(observer) {
        const kp = this.effectiveKp(observer.date);
        const inputs = { latitudeDeg: observer.latitude, kp, cloudCover: observer.cloudCover / 100 };
        const visibility = auroraVisibility(inputs);
        const drawn = this.curtain?.getState();
        return {
            inputs,
            source: this.kpOverride != null ? 'debug' : kp != null ? 'swpc' : null,
            sampleTime: this.sample?.time ?? null,
            enabled: !!this.tier?.aurora,
            built: !!this.curtain,
            backend: drawn?.backend ?? null,
            visible: !!drawn?.visible,
            intensity: visibility.intensity,
            bearing: visibility.bearing,
            kpFloor: visibility.kpFloor,
            opacity: this.opacity,
            reducedMotion: observer.reducedMotion
        };
    }

    getState() {
        return { id: this.id, frame: this.frame, built: !!this.curtain, opacity: this.opacity };
    }

    dispose() {
        this.curtain?.dispose();
        this.curtain = null;
    }
}
