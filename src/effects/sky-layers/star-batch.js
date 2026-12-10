import * as THREE from 'three';
import { buildStarFieldMaterialWebGPU } from '../../webgpu/materials/StarFieldMaterial.js';

/**
 * Shared helpers for the point batches the star field and its layers draw:
 * magnitude → size/brightness, and the WebGPU sized-sprite wrapper.
 */

/**
 * Point size in pixels for an apparent magnitude. Linear in magnitude rather
 * than in flux: real flux ratios (Sirius is ~100× Vega's faintest neighbours)
 * would make bright stars into blobs.
 * @param {number} magnitude
 * @returns {number}
 */
export function magnitudeToPointSize(magnitude) {
    return Math.max(1, Math.min(9, 6.5 - 1.25 * magnitude));
}

/**
 * Relative brightness 0…1 for an apparent magnitude, used to scale star colour.
 * @param {number} magnitude
 * @returns {number}
 */
export function magnitudeToBrightness(magnitude) {
    return Math.max(0.25, Math.min(1, 1 - (magnitude + 1.5) / 7));
}

/**
 * Write the twinkle/fade values through whichever uniform block the active
 * backend exposes.
 * @param {THREE.Material} material
 * @param {number} time
 * @param {number} opacity
 * @param {number} radius
 */
export function setStarUniforms(material, time, opacity, radius) {
    const uniforms = /** @type {any} */ (material).uniforms || /** @type {any} */ (material).userData?.starUniforms;
    if (!uniforms) return;
    uniforms.uTime.value = time;
    uniforms.uOpacity.value = opacity;
    if (uniforms.uHorizonRadius) uniforms.uHorizonRadius.value = radius;
}

/**
 * Wrap a star batch's data geometry in a sized, instanced sprite for the
 * WebGPU backend, where `THREE.Points` can only draw 1-pixel primitives.
 * The geometry's attributes become `InstancedBufferAttribute`s over the same
 * arrays, so the existing setXYZ + `needsUpdate` refreshes feed the sprites
 * directly and the geometry stays the one source of truth.
 * @param {THREE.BufferGeometry} geometry
 * @param {import('../../webgpu/materials/StarFieldMaterial.js').StarFieldNodeModules} modules
 * @param {number} radius
 * @returns {{drawable: THREE.Sprite, material: import('three/webgpu').PointsNodeMaterial}}
 */
export function createSizedSprites(geometry, modules, radius) {
    /** @param {string} name */
    const instanced = (name) => {
        const current = geometry.getAttribute(name);
        if (/** @type {any} */ (current).isInstancedBufferAttribute) {
            return /** @type {THREE.InstancedBufferAttribute} */ (current);
        }
        const next = new THREE.InstancedBufferAttribute(/** @type {Float32Array} */ (current.array), current.itemSize);
        geometry.setAttribute(name, next);
        return next;
    };
    const material = buildStarFieldMaterialWebGPU(modules, {
        instanced: { position: instanced('position'), size: instanced('size'), color: instanced('aColor') }
    });
    material.userData.starUniforms.uHorizonRadius.value = radius;

    const drawable = new THREE.Sprite(/** @type {any} */ (material));
    drawable.count = geometry.getAttribute('position').count;
    drawable.renderOrder = -1;
    // The sprite object sits at the sky's origin; its instances are 2000 units out.
    drawable.frustumCulled = false;
    // Sky dots are not pickable, and Sprite.raycast throws without a camera.
    drawable.raycast = () => {};
    return { drawable, material };
}

/**
 * Put `next` where `previous` sat under `parent`, carrying its visibility.
 * @param {THREE.Object3D} parent
 * @param {THREE.Object3D} previous
 * @param {THREE.Object3D} next
 */
export function replaceDrawable(parent, previous, next) {
    next.visible = previous.visible;
    parent.remove(previous);
    parent.add(next);
}

/**
 * Remove and free one star batch. A sprite's own geometry is Three's shared
 * quad (the text labels use it too), so only the data geometry is disposed.
 * @param {THREE.Object3D} parent
 * @param {THREE.Object3D & {material: THREE.Material|THREE.Material[]}} drawable
 * @param {THREE.BufferGeometry} geometry
 */
export function disposeBatch(parent, drawable, geometry) {
    parent.remove(drawable);
    geometry.dispose();
    /** @type {THREE.Material} */ (drawable.material).dispose();
}

/**
 * Remove and free text-label sprites.
 * @param {THREE.Object3D} parent
 * @param {THREE.Sprite[]} sprites
 */
export function disposeLabels(parent, sprites) {
    for (const sprite of sprites) {
        parent.remove(sprite);
        sprite.material.map?.dispose();
        sprite.material.dispose();
    }
}
