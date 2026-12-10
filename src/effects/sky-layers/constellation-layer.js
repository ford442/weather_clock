import * as THREE from 'three';
import { CONSTELLATIONS, STAR_INDEX, getConstellationLineIndices } from '../../sky/starCatalog.js';
import { createTextSprite } from '../text-sprite.js';
import { SKY_FRAME, SkyLayer } from './sky-layer.js';
import { disposeLabels } from './star-batch.js';

/**
 * Stylized constellation figures and their names. Equatorial: the lines join
 * catalog stars, so they reuse the host's precessed catalog positions and are
 * rewritten only when that catalog moves.
 */
export class ConstellationLayer extends SkyLayer {
    /**
     * @param {import('./sky-layer.js').SkyLayerContext} context
     * @param {{catalogGeometry: THREE.BufferGeometry}} options
     */
    constructor(context, { catalogGeometry }) {
        super(context);
        this.id = 'constellations';
        this.frame = SKY_FRAME.EQUATORIAL;
        this.catalogGeometry = catalogGeometry;
        this.showLabels = false;
        /** @type {THREE.Sprite[]} */
        this.labels = [];
        this._labelsBuilt = false;
        /** Flat [from, to] star-index pairs backing the LineSegments. */
        this._lineIndices = getConstellationLineIndices();

        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(this._lineIndices.length * 3), 3));
        this.material = new THREE.LineBasicMaterial({
            color: 0x7fa8d8,
            transparent: true,
            opacity: 0,
            depthWrite: false,
            fog: false
        });
        this.lines = new THREE.LineSegments(geometry, this.material);
        this.lines.renderOrder = -1;
        this.lines.frustumCulled = false;
        context.parent.add(this.lines);
    }

    /** @param {boolean} visible */
    setLabelsVisible(visible) {
        this.showLabels = !!visible;
        if (this.showLabels && this.tier?.labels) this._ensureLabels();
    }

    /** @param {import('./sky-layer.js').SkyObserverState} _observer @param {{catalogMoved?: boolean}} [changes] */
    setObserver(_observer, changes = {}) {
        if (!changes.catalogMoved) return;
        this._refreshGeometry();
        this._refreshLabelPositions();
    }

    /** @param {import('./sky-layer.js').SkyObserverState} _observer @param {import('./sky-layer.js').SkyFade} fade */
    update(_observer, fade) {
        const tier = this.tier;
        const allowed = !!tier?.constellations;
        this.lines.visible = allowed && this.visible && fade.bright > 0.05;
        this.material.opacity = fade.bright * 0.28;

        if (!this._labelsBuilt) return;
        const opacity = this.showLabels && tier?.labels && this.visible && allowed ? fade.bright * 0.7 : 0;
        for (const sprite of this.labels) {
            sprite.visible = opacity > 0.02;
            sprite.material.opacity = opacity;
        }
    }

    _ensureLabels() {
        if (this._labelsBuilt || typeof document === 'undefined') return;
        this._labelsBuilt = true;
        const labelScale = this.context.radius * 0.075;
        for (const constellation of CONSTELLATIONS) {
            const centroid = this._centroid(constellation);
            if (!centroid) continue;
            const sprite = createTextSprite(constellation.name, 'rgb(150, 180, 220)');
            sprite.scale.set(labelScale * 2, labelScale * 0.5, 1);
            sprite.position.copy(centroid);
            sprite.userData.constellation = constellation.abbr;
            this.labels.push(sprite);
            this.context.parent.add(sprite);
        }
    }

    /**
     * Mean direction of a figure's stars, pushed back out to the sky radius.
     * @param {import('../../sky/starCatalog.js').Constellation} constellation
     * @returns {THREE.Vector3|null}
     */
    _centroid(constellation) {
        const positions = this.catalogGeometry.getAttribute('position');
        const sum = new THREE.Vector3();
        let used = 0;
        for (const [fromId, toId] of constellation.lines) {
            for (const id of [fromId, toId]) {
                const index = STAR_INDEX.get(id);
                if (index === undefined) continue;
                sum.x += positions.getX(index);
                sum.y += positions.getY(index);
                sum.z += positions.getZ(index);
                used++;
            }
        }
        if (!used || sum.lengthSq() === 0) return null;
        return sum.normalize().multiplyScalar(this.context.radius);
    }

    _refreshGeometry() {
        const starPositions = this.catalogGeometry.getAttribute('position');
        const linePositions = this.lines.geometry.getAttribute('position');
        for (let i = 0; i < this._lineIndices.length; i++) {
            const starIndex = this._lineIndices[i];
            linePositions.setXYZ(
                i,
                starPositions.getX(starIndex),
                starPositions.getY(starIndex),
                starPositions.getZ(starIndex)
            );
        }
        linePositions.needsUpdate = true;
        this.lines.geometry.computeBoundingSphere();
    }

    _refreshLabelPositions() {
        if (!this.labels.length) return;
        const byAbbr = new Map(CONSTELLATIONS.map((c) => [c.abbr, c]));
        for (const sprite of this.labels) {
            const constellation = byAbbr.get(sprite.userData.constellation);
            const centroid = constellation ? this._centroid(constellation) : null;
            if (centroid) sprite.position.copy(centroid);
        }
    }

    disposeLabels() {
        disposeLabels(this.context.parent, this.labels);
        this.labels = [];
        this._labelsBuilt = false;
    }

    getState() {
        return {
            id: this.id,
            frame: this.frame,
            visible: this.visible,
            figures: this.tier?.constellations ? CONSTELLATIONS.length : 0
        };
    }

    dispose() {
        this.disposeLabels();
        this.context.parent.remove(this.lines);
        this.lines.geometry.dispose();
        this.material.dispose();
    }
}
