import * as THREE from 'three';
import { auroraFragmentShader, auroraVertexShader } from '../../shaders.js';
import { createTSLOps } from '../kernel-ops.js';
import { auroraKernel, horizonFadeKernel } from './sky-kernels.js';

/**
 * Shared blend state for both backends. An aurora is emitted light, so it adds
 * to the sky and never writes depth; it still depth-tests, so the ground and
 * the sundial occlude it.
 */
const AURORA_MATERIAL_STATE = Object.freeze({
    transparent: true,
    depthWrite: false,
    depthTest: true,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
    fog: false
});

/**
 * WebGL material for the aurora curtain.
 * @returns {THREE.ShaderMaterial}
 */
export function createAuroraMaterial() {
    return new THREE.ShaderMaterial({
        uniforms: {
            uOpacity: { value: 0 },
            uTime: { value: 0 },
            uHorizonRadius: { value: 1 }
        },
        vertexShader: auroraVertexShader,
        fragmentShader: auroraFragmentShader,
        ...AURORA_MATERIAL_STATE
    });
}

/**
 * WebGPU material built from the same kernel as the GLSL
 * (`sky-kernels.js#auroraKernel`): rays, hem, colour ramp, horizon fade, and
 * the additive blend. Node materials take log depth from the renderer.
 * Drive it through `material.userData.auroraUniforms`, which mirrors the WebGL
 * material's `uniforms` block. Synchronous, like the Milky Way's.
 *
 * @param {{webgpu: typeof import('three/webgpu'), tsl: typeof import('three/tsl')}} modules
 * @returns {import('three/webgpu').MeshBasicNodeMaterial}
 */
export function buildAuroraMaterialWebGPU({ webgpu, tsl }) {
    const { attribute, positionWorld, uniform, uv } = tsl;

    const uOpacity = uniform(0);
    const uTime = uniform(0);
    const uHorizonRadius = uniform(1);

    // Same kernels the GLSL in shaders.js is generated from.
    const k = createTSLOps(tsl);
    const coords = uv();
    const out = auroraKernel(k, {
        u: coords.x,
        v: coords.y,
        seed: attribute('aSeed', 'float'),
        uTime,
        uOpacity,
        horizon: horizonFadeKernel(k, positionWorld.y, uHorizonRadius)
    });

    const material = new webgpu.MeshBasicNodeMaterial({ ...AURORA_MATERIAL_STATE });
    material.colorNode = out.color;
    material.opacityNode = out.alpha;

    material.userData.auroraUniforms = { uOpacity, uTime, uHorizonRadius };
    return material;
}
