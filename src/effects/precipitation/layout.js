/**
 * Scene geometry for the precipitation kernels, as the plain numbers they take:
 * the zone × weather-volume box from `SCENE_LAYOUT` and the sundial collider
 * from `SUNDIAL_DIMENSIONS`. Both executors read these, so a layout change
 * reaches the CPU and the GPU path together.
 */
import { SCENE_LAYOUT } from '../../scene-layout.js';
import { SUNDIAL_DIMENSIONS } from '../../sundial.js';

/** @type {import('./kernels.js').SundialCollider} */
export const SUNDIAL_COLLIDER = Object.freeze({
    faceRadius: SUNDIAL_DIMENSIONS.face.radius,
    faceTop: SUNDIAL_DIMENSIONS.face.y + SUNDIAL_DIMENSIONS.face.height / 2,
    baseRadiusTop: SUNDIAL_DIMENSIONS.base.radiusTop,
    baseRadiusBottom: SUNDIAL_DIMENSIONS.base.radiusBottom,
    baseTop: SUNDIAL_DIMENSIONS.base.y + SUNDIAL_DIMENSIONS.base.height / 2,
    baseBottom: SUNDIAL_DIMENSIONS.base.y - SUNDIAL_DIMENSIONS.base.height / 2
});

/**
 * @param {{minX: number, maxX: number}} zone
 * @returns {import('./kernels.js').PrecipitationBounds}
 */
export function precipitationBounds(zone) {
    const { minY, maxY, resetY, minZ, maxZ } = SCENE_LAYOUT.volume;
    return { minX: zone.minX, maxX: zone.maxX, minZ, maxZ, minY, maxY, resetY };
}

/**
 * A fixed seed per zone and kind, so a reload (or a test) replays the same
 * particles, and the three zones never mirror each other.
 * @param {{minX: number}} zone
 * @param {'rain'|'snow'} kind
 * @returns {number} uint32
 */
export function precipitationSeed(zone, kind) {
    const zoneKey = Math.round(zone.minX * 100) + 100000;
    return (Math.imul(zoneKey, 0x9e3779b1) ^ (kind === 'rain' ? 0x52a1 : 0x5e0f)) >>> 0;
}

/**
 * Whether `renderer` runs node materials and TSL compute (three's
 * `WebGPURenderer`, on either of its backends).
 * @param {unknown} renderer
 * @returns {renderer is import('three/webgpu').WebGPURenderer}
 */
export function isNodeRenderer(renderer) {
    return Boolean(renderer && /** @type {{isWebGPURenderer?: boolean}} */ (renderer).isWebGPURenderer);
}
