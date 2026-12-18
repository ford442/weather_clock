import * as THREE from 'three';
import { LOG_DEPTH_FRAGMENT, LOG_DEPTH_FRAGMENT_PARS, LOG_DEPTH_VERTEX, LOG_DEPTH_VERTEX_PARS } from '../../shaders.js';
import { bindGLSLInputs, createGLSLOps, createTSLOps, glslUniformDeclarations } from '../kernel-ops.js';
import { MOON_SHADING, MOON_UNIFORMS, moonSurfaceKernel } from './moon-kernel.js';

/**
 * The moon disk on both backends, generated from one kernel
 * (`moon-kernel.js#moonSurfaceKernel`): terminator, Lommel–Seeliger
 * photometry, earthshine, horizon warmth, crater grain, and the lunar-eclipse
 * umbra/penumbra. Both materials expose the same uniforms by name —
 * `material.uniforms` on WebGL, `material.userData.moonUniforms` on WebGPU — so
 * `moonPhase.js#updateMoonVisuals()` drives either through `getMoonUniforms()`.
 */

export const moonVertexShader = `
varying vec3 vNormal;
varying vec3 vWorldPosition;

${LOG_DEPTH_VERTEX_PARS}
void main() {
    // World-space normal from the model matrix's rotation (the moon is scaled uniformly).
    vNormal = normalize(mat3(modelMatrix) * normal);
    vec4 worldPos = modelMatrix * vec4(position, 1.0);
    vWorldPosition = worldPos.xyz;
    gl_Position = projectionMatrix * viewMatrix * worldPos;
${LOG_DEPTH_VERTEX}}
`;

/**
 * GLSL fragment shader generated from the kernel.
 * @param {import('./moon-kernel.js').MoonShading} [shading]
 * @returns {string}
 */
export function buildMoonFragmentShader(shading = MOON_SHADING) {
    const k = createGLSLOps();
    const uniforms = bindGLSLInputs(
        k,
        Object.fromEntries(Object.entries(MOON_UNIFORMS).map(([name, spec]) => [name, spec.type]))
    );
    const out = moonSurfaceKernel(
        k,
        /** @type {any} */ ({
            ...uniforms,
            normal: k.input('vNormal', 'vec3'),
            worldPosition: k.input('vWorldPosition', 'vec3'),
            cameraPosition: k.input('cameraPosition', 'vec3')
        }),
        shading
    );
    return `
// Generated from webgpu/materials/moon-kernel.js — edit the kernel, not this text.
${glslUniformDeclarations(MOON_UNIFORMS)}
varying vec3 vNormal;
varying vec3 vWorldPosition;

${LOG_DEPTH_FRAGMENT_PARS}
void main() {
${LOG_DEPTH_FRAGMENT}
${k.emit()}
    gl_FragColor = vec4(${out.color.s}, 1.0);
}
`;
}

export const moonFragmentShader = buildMoonFragmentShader();

/** @param {number|number[]} value */
const toThreeValue = (value) =>
    Array.isArray(value) ? new THREE.Vector3(value[0], value[1], value[2]) : /** @type {number} */ (value);

/**
 * WebGL material for the moon disk.
 * @param {{shading?: import('./moon-kernel.js').MoonShading}} [options]
 * @returns {THREE.ShaderMaterial}
 */
export function createMoonMaterial({ shading } = {}) {
    /** @type {Record<string, {value: any}>} */
    const uniforms = {};
    for (const [name, spec] of Object.entries(MOON_UNIFORMS)) uniforms[name] = { value: toThreeValue(spec.value) };
    return new THREE.ShaderMaterial({
        uniforms,
        vertexShader: moonVertexShader,
        fragmentShader: shading ? buildMoonFragmentShader(shading) : moonFragmentShader
    });
}

/**
 * WebGPU material for the moon disk: the same kernel built as TSL. Node
 * materials take log depth from the renderer, so there is no depth code here.
 * Synchronous once the modules are loaded (see `createMoonMaterialWebGPU`).
 *
 * @param {{webgpu: typeof import('three/webgpu'), tsl: typeof import('three/tsl')}} modules
 * @param {{shading?: import('./moon-kernel.js').MoonShading}} [options]
 * @returns {import('three/webgpu').MeshBasicNodeMaterial}
 */
export function buildMoonMaterialWebGPU({ webgpu, tsl }, { shading = MOON_SHADING } = {}) {
    /** @type {Record<string, any>} */
    const uniformNodes = {};
    for (const [name, spec] of Object.entries(MOON_UNIFORMS))
        uniformNodes[name] = tsl.uniform(toThreeValue(spec.value));
    const k = createTSLOps(tsl);
    const out = moonSurfaceKernel(
        k,
        /** @type {any} */ ({
            ...uniformNodes,
            normal: tsl.normalWorld,
            worldPosition: tsl.positionWorld,
            cameraPosition: tsl.cameraPosition
        }),
        shading
    );
    // Unlit like the GLSL ShaderMaterial: the kernel *is* the lighting.
    const material = new webgpu.MeshBasicNodeMaterial({ fog: false });
    material.colorNode = out.color;
    material.userData.moonUniforms = uniformNodes;
    return material;
}

/**
 * @param {{shading?: import('./moon-kernel.js').MoonShading}} [options]
 * @returns {Promise<import('three/webgpu').MeshBasicNodeMaterial>}
 */
export async function createMoonMaterialWebGPU(options = {}) {
    const [webgpu, tsl] = await Promise.all([import('three/webgpu'), import('three/tsl')]);
    return buildMoonMaterialWebGPU({ webgpu, tsl }, options);
}

/**
 * The moon's uniforms by name, whichever backend built the material.
 * @param {THREE.Material|THREE.Material[]|null|undefined} material
 * @returns {Record<import('./moon-kernel.js').MoonUniformName, {value: any}>|null}
 */
export function getMoonUniforms(material) {
    const single = Array.isArray(material) ? material[0] : material;
    if (!single) return null;
    const uniforms = /** @type {any} */ (single).uniforms ?? single.userData?.moonUniforms ?? null;
    return uniforms;
}
