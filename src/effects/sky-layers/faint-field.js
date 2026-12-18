import * as THREE from 'three';
import { createStarFieldMaterial } from '../../webgpu/materials/StarFieldMaterial.js';
import { colorFromBV } from '../../sky/starCatalog.js';
import { magnitudeToBrightness, magnitudeToPointSize } from './star-batch.js';

/**
 * Deterministic PRNG so the filler star field is identical across reloads and screenshots.
 * @param {number} seed
 * @returns {() => number}
 */
function mulberry32(seed) {
    let a = seed >>> 0;
    return function random() {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/**
 * The procedural filler field: uniform random points on the sphere in the
 * equatorial frame, so it rotates with the catalog rather than sliding against it.
 * @param {number} radius
 * @param {number} count
 * @returns {{points: THREE.Points, material: THREE.Material}}
 */
export function createFaintStars(radius, count) {
    const geometry = new THREE.BufferGeometry();
    const positions = new Float32Array(count * 3);
    const sizes = new Float32Array(count);
    const colors = new Float32Array(count * 3);
    const random = mulberry32(0x5eed51);

    for (let i = 0; i < count; i++) {
        const theta = 2 * Math.PI * random();
        const phi = Math.acos(2 * random() - 1);
        const sinPhi = Math.sin(phi);
        positions[i * 3] = radius * sinPhi * Math.cos(theta);
        positions[i * 3 + 1] = radius * sinPhi * Math.sin(theta);
        positions[i * 3 + 2] = radius * Math.cos(phi);

        const magnitude = 4 + random() * 2.2;
        sizes[i] = magnitudeToPointSize(magnitude);
        const brightness = magnitudeToBrightness(magnitude);
        const [r, g, b] = colorFromBV(random() * 1.2 - 0.2);
        colors[i * 3] = r * brightness;
        colors[i * 3 + 1] = g * brightness;
        colors[i * 3 + 2] = b * brightness;
    }

    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('size', new THREE.BufferAttribute(sizes, 1));
    geometry.setAttribute('aColor', new THREE.BufferAttribute(colors, 3));

    const material = createStarFieldMaterial();
    material.uniforms.uHorizonRadius.value = radius;
    const points = new THREE.Points(geometry, material);
    points.renderOrder = -1;
    points.frustumCulled = false;
    return { points, material };
}
