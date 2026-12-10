/**
 * The contract every night-sky layer registered with {@link import('../star-field.js').StarField}
 * follows. The star field is a host: it owns the observer (date, place, cloud,
 * skyglow), the twilight fade, the quality tier, and the one equatorial
 * rotation; each layer owns its own drawables and only reacts to those inputs.
 *
 * A layer states the frame it draws in instead of relying on where it happens
 * to be parented:
 *
 * - `equatorial` — positions are fixed RA/Dec on the sky sphere; the host
 *   mounts the layer under `skyGroup`, whose matrix carries latitude + local
 *   sidereal time, so the layer never recomputes alt/az itself.
 * - `horizontal` — positions are local alt/az (the aurora stands toward the
 *   geomagnetic pole whatever the time); the host mounts it on the scene.
 */

/** @typedef {'equatorial'|'horizontal'} SkyFrame */

export const SKY_FRAME = Object.freeze({
    /** Turns with the stars: parented to the host's `skyGroup`. */
    EQUATORIAL: /** @type {SkyFrame} */ ('equatorial'),
    /** Fixed to the observer's horizon: parented to the scene. */
    HORIZONTAL: /** @type {SkyFrame} */ ('horizontal')
});

/**
 * Where and when the sky is being seen, as the host currently holds it.
 * @typedef {object} SkyObserverState
 * @property {Date} date
 * @property {number} latitude
 * @property {number} longitude
 * @property {number} cloudCover - 0…100
 * @property {number} lightPollution - 0…1
 * @property {boolean} reducedMotion
 */

/**
 * One frame's fades, all 0…1. `twilight` is the bare sun-altitude fade;
 * `bright` adds cloud and skyglow for the named stars; `faint` is the harsher
 * product the filler field gets.
 * @typedef {{twilight: number, bright: number, faint: number}} SkyFade
 */

/** @type {Readonly<SkyFade>} */
export const DARK_SKY_FADE = Object.freeze({ twilight: 0, bright: 0, faint: 0 });

/**
 * What the host hands a layer when it is registered.
 * @typedef {object} SkyLayerContext
 * @property {import('three').Object3D} parent - `skyGroup` or the scene, chosen from the layer's frame.
 * @property {number} radius - The star sphere's radius.
 * @property {() => (import('../../webgpu/materials/StarFieldMaterial.js').StarFieldNodeModules|null)} nodeModules -
 *     The loaded TSL modules once the host has switched to WebGPU, else null; layers built later read it so a
 *     WebGL material never reaches the WebGPU renderer.
 * @property {() => boolean} disposed - Whether the host has been disposed (async layers check before attaching).
 */

/**
 * Base class with no-op defaults, so a layer only implements what it uses.
 * Subclasses set `id` and `frame`.
 */
export class SkyLayer {
    /** @param {SkyLayerContext} context */
    constructor(context) {
        this.context = context;
        /** @type {string} */
        this.id = 'layer';
        /** @type {SkyFrame} */
        this.frame = SKY_FRAME.EQUATORIAL;
        this.visible = true;
        /** @type {import('../star-field.js').SkyQualityTier|null} */
        this.tier = null;
    }

    /**
     * Apply a quality tier: build what the tier affords, budget what it doesn't.
     * Called once on registration and again whenever the tier changes.
     * @param {import('../star-field.js').SkyQualityTier} tier
     */
    build(tier) {
        this.tier = tier;
    }

    /**
     * The observer moved (time, place, cloud). Cheap to call every frame; heavy
     * work should be throttled inside the layer.
     * @param {SkyObserverState} _observer
     * @param {{catalogMoved?: boolean}} [_changes] - The host re-precessed the catalog this call.
     */
    setObserver(_observer, _changes) {}

    /**
     * Per-frame fade.
     * @param {SkyObserverState} _observer
     * @param {SkyFade} _fade
     */
    update(_observer, _fade) {}

    /**
     * The layer's own on/off toggle (tiers may still keep it dark).
     * @param {boolean} visible
     */
    setVisible(visible) {
        this.visible = !!visible;
    }

    /**
     * Switch drawables to the TSL path.
     * @param {import('../../webgpu/materials/StarFieldMaterial.js').StarFieldNodeModules} _modules
     * @returns {void|Promise<void>}
     */
    initWebGPU(_modules) {}

    /** @param {boolean} _reducedMotion */
    setReducedMotion(_reducedMotion) {}

    /** @returns {unknown} A plain snapshot for the debug API. */
    getState() {
        return { id: this.id, frame: this.frame, visible: this.visible };
    }

    dispose() {}
}
