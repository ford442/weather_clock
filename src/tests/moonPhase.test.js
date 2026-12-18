import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import * as webgpu from 'three/webgpu';
import * as tsl from 'three/tsl';
import { createMoon, updateMoonVisuals, moonFragmentShader } from '../moonPhase.js';
import {
    buildMoonFragmentShader,
    buildMoonMaterialWebGPU,
    createMoonMaterial,
    getMoonUniforms
} from '../webgpu/materials/MoonMaterial.js';
import { MOON_SHADING, MOON_UNIFORMS, shadeMoonReference } from '../webgpu/materials/moon-kernel.js';

/**
 * The moon disk is one kernel (webgpu/materials/moon-kernel.js) generated into
 * GLSL and TSL. These tests pin the kernel's physics through its JS executor
 * and check both backends expose and receive the same inputs. Pixel-level
 * WebGL ↔ WebGPU ↔ reference agreement is e2e/parity.e2e.js.
 */

const NO_GRAIN = { ...MOON_SHADING, craterNoise: 0 };
const CAMERA = [0, 0, 5];

/**
 * @param {number[]} normal
 * @param {Partial<Record<import('../webgpu/materials/moon-kernel.js').MoonUniformName, number|number[]>>} [uniforms]
 */
function shade(normal, uniforms = {}) {
    return shadeMoonReference({ normal, worldPosition: normal, cameraPosition: CAMERA, uniforms, shading: NO_GRAIN });
}

/** @param {number[]} a @param {number[]} b @param {number} t */
const lerp3 = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);

describe('moon kernel (JS executor)', () => {
    it('lights a full moon by Lommel–Seeliger at the sub-solar point', () => {
        const { color, light } = shade([0, 0, 1], { uSunPosition: [0, 0, 100] });
        // μ0 = μ = 1 → scatter = ½; light = mix(1, ½·1.35, 0.85).
        const expected = 1 + (0.5 * MOON_SHADING.scatterGain - 1) * MOON_SHADING.scatterMix;
        expect(light).toBeCloseTo(expected, 3);
        const lit = lerp3(MOON_SHADING.darkColor, MOON_SHADING.litColor, expected);
        color.forEach((c, i) => expect(c).toBeCloseTo(lit[i], 3));
    });

    it('keeps a full moon nearly flat to the limb (not a Lambert sphere)', () => {
        const centre = shade([0, 0, 1]).light;
        const limb = shade([0.8, 0, 0.6]).light;
        // Lambert would drop to 0.6 of the centre here; the regolith keeps it near 0.9.
        expect(limb / centre).toBeGreaterThan(0.85);
    });

    it('draws a sharp terminator at quarter phase', () => {
        const sun = { uSunPosition: [100, 0, 0] };
        expect(shade([0.5, 0, Math.sqrt(0.75)], sun).light).toBeGreaterThan(0.3);
        expect(shade([-0.5, 0, Math.sqrt(0.75)], sun).light).toBe(0);
        // Night side is exactly the dark colour without earthshine…
        shade([-0.5, 0, Math.sqrt(0.75)], sun).color.forEach((c, i) =>
            expect(c).toBeCloseTo(MOON_SHADING.darkColor[i], 6)
        );
        // …and the earthshine colour with it.
        shade([-0.5, 0, Math.sqrt(0.75)], { ...sun, uEarthshine: 1 }).color.forEach((c, i) =>
            expect(c).toBeCloseTo(MOON_SHADING.earthshineColor[i], 6)
        );
    });

    it('warms and dims the disk toward the horizon', () => {
        const zenith = shade([0, 0, 1]).color;
        const horizon = shade([0, 0, 1], { uWarmth: 1, uBrightness: 0.5 }).color;
        expect(horizon[0] / horizon[2]).toBeGreaterThan(zenith[0] / zenith[2]);
        expect(horizon[1]).toBeLessThan(zenith[1]);
    });

    it('leaves the disk alone when there is no shadow (offset 1e3)', () => {
        expect(shade([0, 0, 1]).umbra).toBe(0);
    });

    it('greys the penumbra and paints the umbra copper by Danjon L', () => {
        const eclipse = { uShadowDir: [1, 0, 0], uUmbraRadius: 2.6, uPenumbraRadius: 4.8 };
        const clear = shade([0, 0, 1]).color;
        const penumbral = shade([0, 0, 1], { ...eclipse, uShadowOffset: 4.0 }).color;
        expect(penumbral[0]).toBeLessThan(clear[0]);
        expect(penumbral[0]).toBeGreaterThan(clear[0] * (1 - MOON_SHADING.penumbraDarkening) - 1e-6);

        // Continuous where the shadow branch switches on (offset = penumbra + reach).
        const reach = 4.8 + MOON_SHADING.shadowReach;
        const inside = shade([0, 0, 1], { ...eclipse, uShadowOffset: reach - 1e-4 }).color;
        const outside = shade([0, 0, 1], { ...eclipse, uShadowOffset: reach + 1e-4 }).color;
        inside.forEach((c, i) => expect(c).toBeCloseTo(outside[i], 3));

        const dark = shade([0, 0, 1], { ...eclipse, uShadowOffset: 0.5, uDanjon: 0 });
        const bright = shade([0, 0, 1], { ...eclipse, uShadowOffset: 0.5, uDanjon: 4 });
        expect(dark.umbra).toBe(1);
        // Copper: red over green over blue, and L = 4 far brighter than L = 0.
        expect(bright.color[0]).toBeGreaterThan(bright.color[1]);
        expect(bright.color[1]).toBeGreaterThan(bright.color[2]);
        expect(bright.color[0]).toBeGreaterThan(dark.color[0] * 10);
    });
});

describe('moon materials (WebGL ↔ WebGPU)', () => {
    it('generates the GLSL from the kernel, with every uniform declared once', () => {
        for (const [name, spec] of Object.entries(MOON_UNIFORMS)) {
            expect(moonFragmentShader.match(new RegExp(`uniform ${spec.type} ${name};`, 'g'))).toHaveLength(1);
        }
        expect(moonFragmentShader).toContain('gl_FragColor = vec4(_k');
        expect(moonFragmentShader).toContain('#include <logdepthbuf_fragment>');
        // Shading constants come from MOON_SHADING, so overriding one changes the source.
        expect(buildMoonFragmentShader({ ...MOON_SHADING, scatterGain: 2.5 })).toContain('* 2.5;');
        expect(moonFragmentShader).not.toContain('* 2.5;');
    });

    it('exposes the same uniforms, with the same defaults, on both backends', () => {
        const gl = createMoonMaterial().uniforms;
        const gpu = buildMoonMaterialWebGPU({ webgpu, tsl }).userData.moonUniforms;
        expect(Object.keys(gpu).sort()).toEqual(Object.keys(gl).sort());
        for (const name of Object.keys(MOON_UNIFORMS)) {
            const a = gl[name].value;
            const b = gpu[name].value;
            if (a instanceof THREE.Vector3) expect(b.toArray()).toEqual(a.toArray());
            else expect(b).toBe(a);
        }
    });

    it('builds a lit TSL graph (no texture, no lights needed)', () => {
        const material = buildMoonMaterialWebGPU({ webgpu, tsl });
        expect(material).toBeInstanceOf(webgpu.MeshBasicNodeMaterial);
        expect(material.colorNode).toBeTruthy();
        expect(material.fog).toBe(false);
    });

    it('updateMoonVisuals drives both backends to identical uniform values', () => {
        const groups = [createMoon(), createMoon()];
        const webgpuMoon = /** @type {THREE.Mesh} */ (groups[1].getObjectByName('MoonMesh'));
        webgpuMoon.material = buildMoonMaterialWebGPU({ webgpu, tsl });

        const sun = new THREE.Vector3(-40, 5, 90);
        const moonlight = /** @type {MoonlightModel} */ (
            /** @type {unknown} */ ({
                oppositionSurge: 0.4,
                transmission: 0.7,
                earthshine: 0.3,
                horizonReddening: 0.2,
                apparentSizeFactor: 1.03
            })
        );
        const lunar = /** @type {import('../sky/eclipses.js').LunarShadowState} */ ({
            umbralFraction: 1,
            penumbralFraction: 1,
            offsetMoonRadii: 0.9,
            umbraRadiusMoonRadii: 2.62,
            penumbraRadiusMoonRadii: 4.8,
            moonRadiusDeg: 0.26
        });
        for (const group of groups) {
            group.position.set(10, 20, -30);
            updateMoonVisuals(group, sun, moonlight, { lunar, danjonL: 3.1 });
        }
        const [a, b] = groups.map((g) =>
            getMoonUniforms(/** @type {THREE.Mesh} */ (g.getObjectByName('MoonMesh')).material)
        );
        expect(a && b).toBeTruthy();
        for (const name of /** @type {(keyof typeof MOON_UNIFORMS)[]} */ (Object.keys(MOON_UNIFORMS))) {
            const va = /** @type {any} */ (a)[name].value;
            const vb = /** @type {any} */ (b)[name].value;
            if (va instanceof THREE.Vector3) expect(vb.toArray()).toEqual(va.toArray());
            else expect(vb).toBe(va);
        }
        expect(/** @type {any} */ (b).uShadowOffset.value).toBe(0.9);
        expect(/** @type {any} */ (b).uDanjon.value).toBe(3.1);
    });
});
