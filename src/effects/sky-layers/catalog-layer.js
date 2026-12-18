import * as THREE from 'three';
import { createStarFieldMaterial } from '../../webgpu/materials/StarFieldMaterial.js';
import {
    DEG,
    HOURS_TO_RAD,
    equatorialToVector,
    julianCenturies,
    precessFromJ2000
} from '../../sky/celestialCoordinates.js';
import { STARS, colorFromBV } from '../../sky/starCatalog.js';
import { SKY_FRAME, SkyLayer } from './sky-layer.js';
import {
    createSizedSprites,
    disposeBatch,
    magnitudeToBrightness,
    magnitudeToPointSize,
    replaceDrawable,
    setStarUniforms
} from './star-batch.js';

export const CATALOG_LAYER_CONFIG = Object.freeze({
    /** Rebuild catalog positions when precession has moved more than about a year. */
    precessionRebuildCenturies: 0.01
});

/**
 * The real bright stars (~190) in their true positions. Equatorial: fixed
 * RA/Dec precessed to the observer's date, mounted in the host's `skyGroup`.
 *
 * Never trimmed by the quality tier — it is what makes the sky true, and 190
 * points cost nothing — so `build()` is the base no-op. On WebGL the batch is a
 * `THREE.Points` over the data geometry; on WebGPU (where Points are 1 px) it is
 * one instanced, sized `THREE.Sprite` fed from the *same* geometry, so the
 * precession refresh reaches either drawable through `needsUpdate`.
 *
 * The constellation layer reads {@link CatalogLayer#geometry} for its line
 * endpoints, and the host asks {@link CatalogLayer#refreshPositions} whether the
 * catalog moved so it can tell the layers that depend on it.
 */
export class CatalogLayer extends SkyLayer {
    /** @param {import('./sky-layer.js').SkyLayerContext} context */
    constructor(context) {
        super(context);
        this.id = 'catalog';
        this.frame = SKY_FRAME.EQUATORIAL;
        /**
         * Julian centuries the catalog geometry was last precessed to. Positions
         * are allowed to lag the observer's date by up to
         * `precessionRebuildCenturies`, which is a year of precession — about
         * 50 arcseconds, well under a pixel.
         */
        this.epochCenturies = Number.NaN;
        /** @type {boolean} */
        this._webgpu = false;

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
        this.geometry = geometry;
        /** @type {THREE.Material} */
        this.material = createStarFieldMaterial();
        /** @type {any} */ (this.material).uniforms.uHorizonRadius.value = context.radius;
        /** @type {THREE.Points|THREE.Sprite} */
        this.drawable = new THREE.Points(geometry, this.material);
        this.drawable.renderOrder = -1;
        this.drawable.frustumCulled = false;
        context.parent.add(this.drawable);
    }

    /**
     * The uniform block of whichever material is drawing (`uTime`, `uOpacity`,
     * `uHorizonRadius`).
     * @returns {Record<string, {value: any}>}
     */
    get uniforms() {
        const material = /** @type {any} */ (this.material);
        return this._webgpu ? material.userData.starUniforms : material.uniforms;
    }

    /**
     * Re-precess the catalog to a date. Cheap to call every frame: the rebuild
     * only happens once precession has moved more than a year.
     * @param {Date} date
     * @returns {boolean} Whether the catalog was re-precessed.
     */
    refreshPositions(date) {
        const centuries = julianCenturies(date);
        if (
            Number.isFinite(this.epochCenturies) &&
            Math.abs(centuries - this.epochCenturies) < CATALOG_LAYER_CONFIG.precessionRebuildCenturies
        ) {
            return false;
        }
        this.epochCenturies = centuries;

        const positions = this.geometry.getAttribute('position');
        for (let i = 0; i < STARS.length; i++) {
            const star = STARS[i];
            const { ra, dec } = precessFromJ2000(star.raHours * HOURS_TO_RAD, star.decDeg * DEG, centuries);
            const vector = equatorialToVector(ra, dec, this.context.radius);
            positions.setXYZ(i, vector.x, vector.y, vector.z);
        }
        positions.needsUpdate = true;
        this.geometry.computeBoundingSphere();
        return true;
    }

    /**
     * @param {import('./sky-layer.js').SkyObserverState} _observer
     * @param {import('./sky-layer.js').SkyFade} fade
     */
    update(_observer, fade) {
        // In full daylight the host hides the whole sky group; leave the uniforms alone.
        if (fade.twilight <= 0.01) return;
        setStarUniforms(this.material, Date.now() * 0.001, fade.bright, this.context.radius);
    }

    /**
     * Swap the points for sized instanced sprites (WebGPU `Points` are 1 px).
     * @param {import('../../webgpu/materials/StarFieldMaterial.js').StarFieldNodeModules} modules
     */
    initWebGPU(modules) {
        const catalog = createSizedSprites(this.geometry, modules, this.context.radius);
        replaceDrawable(this.context.parent, this.drawable, catalog.drawable);
        this.material.dispose();
        this.drawable = catalog.drawable;
        this.material = catalog.material;
        this._webgpu = true;
    }

    getState() {
        return { id: this.id, frame: this.frame, visible: this.visible, stars: STARS.length };
    }

    dispose() {
        disposeBatch(
            this.context.parent,
            /** @type {THREE.Object3D & {material: THREE.Material}} */ (this.drawable),
            this.geometry
        );
    }
}
