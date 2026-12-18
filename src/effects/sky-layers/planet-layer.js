import * as THREE from 'three';
import { createStarFieldMaterial } from '../../webgpu/materials/StarFieldMaterial.js';
import { NAKED_EYE_PLANETS } from '../../sky/planets.js';
import { getEphemerisClient } from '../../sky/ephemeris-client.js';
import { createTextSprite } from '../text-sprite.js';
import { SKY_FRAME, SkyLayer } from './sky-layer.js';
import {
    createSizedSprites,
    disposeBatch,
    disposeLabels,
    magnitudeToBrightness,
    magnitudeToPointSize,
    replaceDrawable,
    setStarUniforms
} from './star-batch.js';

export const PLANET_LAYER_CONFIG = Object.freeze({
    /** Planets barely move in a minute of simulated time. */
    recomputeMs: 60000
});

/** @type {Record<string, [number, number, number]>} */
const PLANET_COLORS = {
    mercury: [0.92, 0.9, 0.82],
    venus: [1.0, 0.98, 0.9],
    mars: [1.0, 0.58, 0.4],
    jupiter: [1.0, 0.93, 0.78],
    saturn: [1.0, 0.9, 0.66],
    uranus: [0.62, 0.9, 1.0],
    neptune: [0.55, 0.7, 1.0]
};

/**
 * The planets as steady points (plus optional names). Equatorial: each is
 * solved to RA/Dec of date and placed on the sky sphere, so the host's single
 * rotation carries them like stars.
 */
export class PlanetLayer extends SkyLayer {
    /** @param {import('./sky-layer.js').SkyLayerContext} context */
    constructor(context) {
        super(context);
        this.id = 'planets';
        this.frame = SKY_FRAME.EQUATORIAL;
        this.showLabels = false;
        this._computedAt = Number.NEGATIVE_INFINITY;
        this.disposed = false;
        /** @type {import('../../sky/planets.js').PlanetPosition[]} */
        this.positions = [];
        this.ids = NAKED_EYE_PLANETS.slice();
        /** @type {THREE.Sprite[]} */
        this.labels = [];
        this._labelsBuilt = false;
        /** @type {Date} */
        this._date = new Date();
        const built = this._buildPoints();
        this.geometry = built.geometry;
        this.material = built.material;
        this.points = built.points;
    }

    /**
     * Allocate the planet batch for the current set and mount it.
     * @returns {{geometry: THREE.BufferGeometry, material: THREE.Material, points: THREE.Points|THREE.Sprite}}
     */
    _buildPoints() {
        const count = this.ids.length;
        const radius = this.context.radius;
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(count * 3), 3));
        geometry.setAttribute('size', new THREE.BufferAttribute(new Float32Array(count), 1));
        geometry.setAttribute('aColor', new THREE.BufferAttribute(new Float32Array(count * 3), 3));

        const modules = this.context.nodeModules();
        if (modules) {
            // Rebuilt after WebGPU init (a new planet set): go straight to sprites
            // so a WebGL material never reaches the WebGPU renderer.
            const { drawable, material } = createSizedSprites(geometry, modules, radius);
            this.context.parent.add(drawable);
            return { geometry, material, points: drawable };
        }
        const material = createStarFieldMaterial();
        material.uniforms.uHorizonRadius.value = radius;
        const points = new THREE.Points(geometry, material);
        points.renderOrder = -1;
        points.frustumCulled = false;
        this.context.parent.add(points);
        return { geometry, material, points };
    }

    /**
     * Which planets to place.
     * @param {string[]} ids
     */
    setPlanetSet(ids) {
        if (!Array.isArray(ids) || ids.length === 0) return;
        this.ids = ids.slice();
        this.disposeLabels();
        disposeBatch(this.context.parent, /** @type {any} */ (this.points), this.geometry);
        const built = this._buildPoints();
        this.geometry = built.geometry;
        this.material = built.material;
        this.points = built.points;
        this._refresh(this._date, true);
        // Labels were torn down with the old set; rebuild them if they were on.
        if (this.showLabels && this.tier?.labels) this._ensureLabels();
    }

    /** @param {boolean} visible */
    setLabelsVisible(visible) {
        this.showLabels = !!visible;
        if (this.showLabels && this.tier?.labels) this._ensureLabels();
    }

    /** @param {import('./sky-layer.js').SkyObserverState} observer */
    setObserver(observer) {
        this._date = observer.date;
        this._refresh(observer.date);
    }

    /**
     * Solve now, regardless of the throttle.
     * @param {Date} date
     */
    forceRefresh(date) {
        this._date = date;
        this._refresh(date, true);
    }

    /**
     * @param {Date|number} date
     * @param {boolean} [force]
     */
    _refresh(date, force = false) {
        const when = date instanceof Date ? date.getTime() : Number(date);
        if (!force && Math.abs(when - this._computedAt) < PLANET_LAYER_CONFIG.recomputeMs) return;
        this._computedAt = when;

        getEphemerisClient().run(
            'planets',
            { when, ids: this.ids, radius: this.context.radius },
            (/** @type {import('../../sky/ephemeris-bodies.js').PlanetSample} */ sample) => this._apply(sample)
        );
    }

    /**
     * Solve exactly at an instant and draw it (capture paths).
     * @param {Date|number} date
     * @returns {Promise<void>}
     */
    async syncTo(date) {
        const when = date instanceof Date ? date.getTime() : Number(date);
        const sample = await getEphemerisClient().request('planets', {
            when,
            ids: this.ids,
            radius: this.context.radius
        });
        this._computedAt = when;
        this._apply(sample);
    }

    /**
     * Copy a planet sample (worker or inline) into the point buffers.
     * @param {import('../../sky/ephemeris-bodies.js').PlanetSample} sample
     */
    _apply(sample) {
        if (this.disposed) return;
        const radius = this.context.radius;
        this.positions = sample.positions;
        const positions = this.geometry.getAttribute('position');
        const sizes = this.geometry.getAttribute('size');
        const colors = this.geometry.getAttribute('aColor');

        for (let i = 0; i < this.ids.length; i++) {
            const planet = this.positions[i];
            if (!planet) continue;
            const x = sample.xyz[i * 3];
            const y = sample.xyz[i * 3 + 1];
            const z = sample.xyz[i * 3 + 2];
            positions.setXYZ(i, x, y, z);
            // Planets shine steadily rather than twinkling, so they are drawn a
            // touch larger than a star of the same magnitude to stay findable.
            sizes.setX(i, magnitudeToPointSize(planet.magnitude) + 1.5);
            const [r, g, b] = PLANET_COLORS[planet.id] || [1, 1, 1];
            const brightness = magnitudeToBrightness(planet.magnitude);
            colors.setXYZ(i, r * brightness, g * brightness, b * brightness);

            const label = this.labels.find((sprite) => sprite.userData.planetId === planet.id);
            if (label) label.position.set(x, y + radius * 0.045, z);
        }
        positions.needsUpdate = true;
        sizes.needsUpdate = true;
        colors.needsUpdate = true;
        this.geometry.computeBoundingSphere();
    }

    _ensureLabels() {
        if (this._labelsBuilt || typeof document === 'undefined') return;
        this._labelsBuilt = true;
        const labelScale = this.context.radius * 0.075;
        for (const id of this.ids) {
            const [r, g, b] = PLANET_COLORS[id] || [1, 1, 1];
            const css = `rgb(${Math.round(r * 255)}, ${Math.round(g * 255)}, ${Math.round(b * 255)})`;
            const sprite = createTextSprite(id.charAt(0).toUpperCase() + id.slice(1), css);
            sprite.scale.set(labelScale * 2, labelScale * 0.5, 1);
            sprite.userData.planetId = id;
            this.labels.push(sprite);
            this.context.parent.add(sprite);
        }
    }

    /** @param {import('./sky-layer.js').SkyObserverState} _observer @param {import('./sky-layer.js').SkyFade} fade */
    update(_observer, fade) {
        setStarUniforms(this.material, Date.now() * 0.001, this.visible ? fade.bright : 0, this.context.radius);
        this.points.visible = this.visible;

        if (!this._labelsBuilt) return;
        const opacity = this.showLabels && this.tier?.labels && this.visible ? Math.min(1, fade.bright * 1.2) : 0;
        for (const sprite of this.labels) {
            sprite.visible = opacity > 0.02;
            sprite.material.opacity = opacity;
        }
    }

    /** @param {import('../../webgpu/materials/StarFieldMaterial.js').StarFieldNodeModules} modules */
    initWebGPU(modules) {
        const next = createSizedSprites(this.geometry, modules, this.context.radius);
        replaceDrawable(this.context.parent, this.points, next.drawable);
        this.material.dispose();
        this.points = next.drawable;
        this.material = /** @type {any} */ (next.material);
    }

    /** @returns {import('../../sky/planets.js').PlanetPosition[]} */
    getPositions() {
        return this.positions.map((planet) => ({ ...planet }));
    }

    getState() {
        return { id: this.id, frame: this.frame, visible: this.visible, planets: this.ids.slice() };
    }

    disposeLabels() {
        disposeLabels(this.context.parent, this.labels);
        this.labels = [];
        this._labelsBuilt = false;
    }

    dispose() {
        this.disposed = true;
        this.disposeLabels();
        disposeBatch(this.context.parent, /** @type {any} */ (this.points), this.geometry);
    }
}
