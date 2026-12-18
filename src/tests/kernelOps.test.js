import { describe, expect, it } from 'vitest';
import * as tsl from 'three/tsl';
import { createGLSLOps, createJSOps, createTSLOps, glslFloat, pcgHash } from '../webgpu/kernel-ops.js';
import { AURORA_SHADING, auroraKernel, horizonFadeKernel, milkyWayKernel } from '../webgpu/materials/sky-kernels.js';
import { auroraFragmentShader, milkyWayFragmentShader, milkyWayVertexShader } from '../shaders.js';

/**
 * kernel-ops is the single-source layer behind the moon, the sky layers and
 * the precipitation kernels. The executors must agree on what each op means;
 * pixel agreement on real GPUs is e2e/parity.e2e.js.
 */

describe('JS executor', () => {
    const k = createJSOps();

    it('broadcasts scalars over vectors', () => {
        expect(k.add([1, 2, 3], 1)).toEqual([2, 3, 4]);
        expect(k.mul(2, [1, 2, 3])).toEqual([2, 4, 6]);
        expect(k.mix([0, 0, 0], [2, 4, 6], 0.5)).toEqual([1, 2, 3]);
        expect(k.clamp([-1, 0.5, 2], 0, 1)).toEqual([0, 0.5, 1]);
    });

    it('implements GLSL semantics, not JS ones', () => {
        expect(k.mod(-1, 4)).toBe(3); // GLSL mod, not JS %
        expect(k.smoothstep(0, 1, 0.5)).toBe(0.5);
        expect(k.smoothstep(0, 1, -2)).toBe(0);
        expect(k.fract(-0.25)).toBe(0.75);
        expect(k.select(k.lt(1, 2), 'a', 'b')).toBe('a');
    });

    it('hashes exactly like TSL hash() (PCG, uint32)', () => {
        // Independent evaluation of pcg-random's RXS-M-XS with BigInt.
        const reference = (/** @type {number} */ seed) => {
            const M = 0xffffffffn;
            const state = (BigInt(seed >>> 0) * 747796405n + 2891336453n) & M;
            const word = (((state >> ((state >> 28n) + 4n)) ^ state) * 277803737n) & M;
            return Number(((word >> 22n) ^ word) & M) / 2 ** 32;
        };
        for (const seed of [0, 1, 17, 12345, 0x7fffffff, 0xffffffff, 4000000000]) {
            expect(pcgHash(seed)).toBe(reference(seed));
        }
        expect(k.uadd(0xffffffff, 2)).toBe(1);
        expect(k.umul(0x80000000, 2)).toBe(0);
    });
});

describe('GLSL executor', () => {
    it('formats literals so GLSL never sees an int where it wants a float', () => {
        expect(glslFloat(1)).toBe('1.0');
        expect(glslFloat(0.25)).toBe('0.25');
        expect(glslFloat(-0.04)).toBe('(-0.04)');
        expect(glslFloat(1e-7)).toBe('1e-7');
        expect(() => glslFloat(Infinity)).toThrow();
    });

    it('emits one SSA statement per op and promotes scalars for strict builtins', () => {
        const k = createGLSLOps();
        const v = k.input('vColor', 'vec3');
        const out = k.pow(k.min(0.5, v), 2.2);
        expect(out.type).toBe('vec3');
        expect(k.statements).toEqual(['vec3 _k0 = min(vec3(0.5), vColor);', 'vec3 _k1 = pow(_k0, vec3(2.2));']);
    });

    it('refuses integer hashing (no GLSL kernel needs it)', () => {
        const k = createGLSLOps();
        expect(() => k.hash(k.input('seed', 'float'))).toThrow(/no GLSL executor/);
    });
});

describe('TSL executor', () => {
    it('builds nodes for every op a kernel uses', () => {
        const k = createTSLOps(tsl);
        const u = tsl.uniform(0.5);
        const out = auroraKernel(k, { u, v: u, seed: u, uTime: u, uOpacity: u, horizon: horizonFadeKernel(k, u, u) });
        expect(out.color.isNode).toBe(true);
        expect(out.alpha.isNode).toBe(true);
        expect(k.select(k.lt(u, 1), 1, 2).isNode).toBe(true);
        expect(k.hash(k.uadd(tsl.instanceIndex, 7)).isNode).toBe(true);
    });
});

describe('sky kernels', () => {
    const k = createJSOps();

    it('fades a layer under the horizon exactly as the stars do', () => {
        expect(horizonFadeKernel(k, -100, 2000)).toBe(0);
        expect(horizonFadeKernel(k, 200, 2000)).toBe(1);
        expect(horizonFadeKernel(k, 0, 2000)).toBeGreaterThan(0);
        expect(horizonFadeKernel(k, 0, 2000)).toBeLessThan(1);
    });

    it('keeps the aurora formula it had as hand-written GLSL', () => {
        const u = 0.42;
        const v = 0.3;
        const seed = 0.61;
        const time = 7.3;
        let rays = Math.sin(u * 83 + seed * 13 + time * 0.55) * Math.sin(u * 31 - time * 0.23 + seed * 5);
        rays = 0.45 + 0.55 * Math.min(Math.max(rays * 0.5 + 0.5, 0), 1);
        const ss = (/** @type {number} */ a, /** @type {number} */ b, /** @type {number} */ x) => {
            const t = Math.min(Math.max((x - a) / (b - a), 0), 1);
            return t * t * (3 - 2 * t);
        };
        const hem = ss(0, 0.07, v) * Math.pow(1 - v, 1.7);
        const ends = ss(0, 0.18, u) * ss(0, 0.18, 1 - u);
        const out = auroraKernel(k, { u, v, seed, uTime: time, uOpacity: 0.8, horizon: 0.9 });
        expect(out.alpha).toBeCloseTo(0.8 * hem * ends * rays * 0.9, 12);
        const t = ss(AURORA_SHADING.colorShiftStart, AURORA_SHADING.colorShiftEnd, v);
        expect(out.color[1]).toBeCloseTo(1.0 + (0.22 - 1.0) * t, 12);
    });

    it('scales the Milky Way band by opacity, intensity and horizon', () => {
        const out = milkyWayKernel(k, {
            bandColor: [0.5, 0.6, 0.7],
            bandAlpha: 0.5,
            uOpacity: 0.5,
            uIntensity: 2,
            horizon: 0.25
        });
        expect(out.alpha).toBeCloseTo(0.125, 12);
        expect(out.color).toEqual([0.5, 0.6, 0.7]);
    });

    it('generates the WebGL shaders from those kernels', () => {
        for (const source of [auroraFragmentShader, milkyWayFragmentShader]) {
            expect(source).toMatch(/if \(_k\d+ <= 0\.002\) discard;/);
            expect(source).toContain('#include <logdepthbuf_fragment>');
        }
        expect(milkyWayVertexShader).toContain('smoothstep((-0.03), 0.04,');
        expect(auroraFragmentShader).toContain('* 83.0;');
    });
});
