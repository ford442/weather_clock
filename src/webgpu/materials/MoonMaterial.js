import * as THREE from 'three';
import { moonVertexShader, moonFragmentShader } from '../../moonPhase.js';

export function createMoonMaterial() {
    return new THREE.ShaderMaterial({
        uniforms: {
            uSunPosition: { value: new THREE.Vector3(0, 0, 100) },
            // Driven each frame by moonPhase.js#updateMoonVisuals from the
            // moonlight model (phase angle, distance, atmospheric extinction).
            uBrightness: { value: 1 },
            uEarthshine: { value: 0 },
            uWarmth: { value: 0 },
            // Lunar eclipse (see moonPhase.js#updateMoonVisuals); offset 1e3 = no shadow.
            uShadowDir: { value: new THREE.Vector3(0, 1, 0) },
            uShadowOffset: { value: 1e3 },
            uUmbraRadius: { value: 2.6 },
            uPenumbraRadius: { value: 4.8 },
            uDanjon: { value: 2 }
        },
        vertexShader: moonVertexShader,
        fragmentShader: moonFragmentShader
    });
}

export async function createMoonMaterialWebGPU() {
    const { MeshStandardNodeMaterial } = await import('three/webgpu');
    const material = new MeshStandardNodeMaterial({
        color: 0xcccccc,
        roughness: 0.8,
        metalness: 0.1
    });
    // Terminator and crater TSL logic is future work
    return material;
}
