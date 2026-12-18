import * as THREE from 'three';
import { milkyWayFragmentShader, milkyWayVertexShader } from '../../shaders.js';
import { createTSLOps } from '../kernel-ops.js';
import { horizonFadeKernel, milkyWayKernel } from './sky-kernels.js';

/**
 * Shared blend state for both backends. The band is light added to the sky,
 * so it blends additively and never writes depth; it still depth-tests, so the
 * ground and the sundial occlude it.
 */
const BAND_MATERIAL_STATE = Object.freeze({
    transparent: true,
    depthWrite: false,
    depthTest: true,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
    fog: false
});

/**
 * WebGL material for the Milky Way ribbon.
 * @param {THREE.Texture} map - rgb = tint, a = surface brightness.
 * @param {{intensity?: number}} [options]
 * @returns {THREE.ShaderMaterial}
 */
export function createMilkyWayMaterial(map, { intensity = 1 } = {}) {
    return new THREE.ShaderMaterial({
        uniforms: {
            uMap: { value: map },
            uOpacity: { value: 0 },
            uIntensity: { value: intensity },
            uHorizonRadius: { value: 1 }
        },
        vertexShader: milkyWayVertexShader,
        fragmentShader: milkyWayFragmentShader,
        ...BAND_MATERIAL_STATE
    });
}

/**
 * WebGPU material built from the same kernel as the GLSL
 * (`sky-kernels.js#milkyWayKernel`): same inputs, horizon fade, and additive blend; node materials take log depth from the renderer, so there is
 * no depth code here either. Drive it through `material.userData.bandUniforms`,
 * which mirrors the WebGL material's `uniforms` block.
 *
 * Synchronous so the star field can build the band straight onto the WebGPU
 * path after init without an async gap.
 *
 * @param {{webgpu: typeof import('three/webgpu'), tsl: typeof import('three/tsl')}} modules
 * @param {THREE.Texture} map
 * @param {{intensity?: number}} [options]
 * @returns {import('three/webgpu').MeshBasicNodeMaterial}
 */
export function buildMilkyWayMaterialWebGPU({ webgpu, tsl }, map, { intensity = 1 } = {}) {
    const { positionWorld, texture, uniform, uv } = tsl;

    const uOpacity = uniform(0);
    const uIntensity = uniform(intensity);
    const uHorizonRadius = uniform(1);

    // Same kernels the GLSL in shaders.js is generated from.
    const k = createTSLOps(tsl);
    const band = texture(map, uv());
    const out = milkyWayKernel(k, {
        bandColor: band.rgb,
        bandAlpha: band.a,
        uOpacity,
        uIntensity,
        horizon: horizonFadeKernel(k, positionWorld.y, uHorizonRadius)
    });

    const material = new webgpu.MeshBasicNodeMaterial({ ...BAND_MATERIAL_STATE });
    material.colorNode = out.color;
    material.opacityNode = out.alpha;

    material.userData.bandUniforms = { uOpacity, uIntensity, uHorizonRadius };
    return material;
}
