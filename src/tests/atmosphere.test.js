import { describe, it, expect, vi } from 'vitest';
import * as THREE from 'three';
import {
    HILLAIRE_EARTH,
    AEROSOL_CONFIG,
    buildTransmittanceTable,
    computeTransmittance,
    getAtmosphereParams,
    getAtmosphereParamsKey,
    getBodyTransmittance,
    getMieOpticalDepth,
    lookupTransmittance,
    rMuToTransmittanceUv,
    transmittanceUvToRMu
} from '../sky/atmosphere-params.js';
import { AtmosphereLUT, ATMOSPHERE_LUT_CONFIG } from '../webgpu/materials/AtmosphereLUT.js';
import { AtmosphereController, ATMOSPHERE_TIERS } from '../atmosphere.js';
import { createSkyMaterial } from '../webgpu/materials/SkyMaterial.js';
import { updateSingleWeatherLighting } from '../weatherLighting.js';

const P = HILLAIRE_EARTH;

/** Exponential layer's vertical optical depth: σ·H. */
const verticalDepth = (/** @type {number} */ sigma, /** @type {number} */ H) => sigma * H;
/** Hillaire's ozone tent integrates to σ·halfWidth vertically. */
const ozoneVertical = (/** @type {number} */ sigma) => sigma * P.ozoneHalfWidth;

/**
 * Horizontal ray from the ground: an exponential layer's optical depth is
 * σ·H·Ch(R/H, 90°) with Ch ≈ √(πx/2)(1 + 1/(8x)) (Chapman's grazing
 * expansion); the ozone tent along the same ray integrates in closed form
 * with h ≈ s²/2R.
 */
function horizonDepth(/** @type {number} */ c) {
    const R = P.bottomRadius;
    const ch = (/** @type {number} */ H) => {
        const x = R / H;
        return Math.sqrt((Math.PI * x) / 2) * (1 + 1 / (8 * x));
    };
    const a = P.ozoneCenter - P.ozoneHalfWidth;
    const b = P.ozoneCenter + P.ozoneHalfWidth;
    const w = P.ozoneHalfWidth;
    // ∫ tent(h) · √(R/2h) dh, piecewise linear tent.
    const F = (/** @type {number} */ h, /** @type {number} */ k, /** @type {number} */ sign) =>
        (sign * ((2 / 3) * h ** 1.5 - 2 * k * h ** 0.5)) / w;
    const ozoneIntegral =
        Math.sqrt(R / 2) * (F(P.ozoneCenter, a, 1) - F(a, a, 1) + (F(b, b, -1) - F(P.ozoneCenter, b, -1)));
    return (
        verticalDepth(P.rayleighScattering[c], P.rayleighScaleHeight) * ch(P.rayleighScaleHeight) +
        verticalDepth(P.mieScattering[c] + P.mieAbsorption[c], P.mieScaleHeight) * ch(P.mieScaleHeight) +
        P.ozoneAbsorption[c] * ozoneIntegral
    );
}

const within = (/** @type {number} */ actual, /** @type {number} */ expected, rel = 0.02) =>
    expect(Math.abs(actual - expected) / expected).toBeLessThan(rel);

describe('Hillaire transmittance', () => {
    const zenithExpected = [0, 1, 2].map((c) =>
        Math.exp(
            -(
                verticalDepth(P.rayleighScattering[c], P.rayleighScaleHeight) +
                verticalDepth(P.mieScattering[c] + P.mieAbsorption[c], P.mieScaleHeight) +
                ozoneVertical(P.ozoneAbsorption[c])
            )
        )
    );

    it('matches the published coefficients at the zenith within 2%', () => {
        // σ·H from Hillaire 2020 Table 1 → T ≈ (0.936, 0.864, 0.759).
        expect(zenithExpected[0]).toBeCloseTo(0.936, 3);
        expect(zenithExpected[1]).toBeCloseTo(0.8635, 3);
        expect(zenithExpected[2]).toBeCloseTo(0.759, 3);
        const t = computeTransmittance(P, 0, 1);
        for (let c = 0; c < 3; c++) within(t[c], zenithExpected[c]);
    });

    it('matches Chapman grazing incidence at the horizon within 2%', () => {
        const t = computeTransmittance(P, 0, 0, 512);
        for (let c = 0; c < 3; c++) within(t[c], Math.exp(-horizonDepth(c)));
        // Blue is nearly gone, red survives: the colour of a sunset.
        expect(t[0]).toBeGreaterThan(t[1]);
        expect(t[1]).toBeGreaterThan(t[2] * 10);
    });

    it('baked LUT reproduces both references within 2%', () => {
        const table = buildTransmittanceTable(P);
        const z = lookupTransmittance(table, 0, 1);
        const h = lookupTransmittance(table, 0, 0);
        for (let c = 0; c < 3; c++) {
            within(z[c], zenithExpected[c]);
            within(h[c], Math.exp(-horizonDepth(c)));
        }
        expect(lookupTransmittance(table, 0, -0.2)).toEqual([0, 0, 0]);
    });

    it('LUT parametrisation round-trips', () => {
        for (const [u, v] of [
            [0.1, 0.2],
            [0.5, 0.5],
            [0.9, 0.8]
        ]) {
            const { r, mu } = transmittanceUvToRMu(P, u, v);
            const back = rMuToTransmittanceUv(P, r, mu);
            expect(back.u).toBeCloseTo(u, 6);
            expect(back.v).toBeCloseTo(v, 6);
        }
    });

    it('body transmittance is 1 at the zenith and falls and reddens toward the horizon', () => {
        const table = buildTransmittanceTable(P);
        expect(getBodyTransmittance(table, Math.PI / 2).transmission).toBeCloseTo(1, 5);
        const high = getBodyTransmittance(table, (30 * Math.PI) / 180);
        const low = getBodyTransmittance(table, (3 * Math.PI) / 180);
        expect(low.transmission).toBeLessThan(high.transmission);
        expect(low.tint[2]).toBeLessThan(high.tint[2]);
        expect(low.tint[0]).toBe(1);
    });
});

describe('Aerosol → Mie mapping', () => {
    it('sets the column Mie optical depth to the measured AOD', () => {
        for (const aod of [0.05, 0.2, 1.5]) {
            const p = getAtmosphereParams({ aerosolOpticalDepth: aod });
            expect(getMieOpticalDepth(p)).toBeCloseTo(aod, 6);
            expect(p.aod).toBeCloseTo(aod, 6);
        }
    });

    it('falls back to the clean default and clamps nonsense', () => {
        expect(getAtmosphereParams(null).aod).toBe(AEROSOL_CONFIG.defaultAod);
        expect(getAtmosphereParams({ aerosolOpticalDepth: Number.NaN }).aod).toBe(AEROSOL_CONFIG.defaultAod);
        expect(getAtmosphereParams({ aerosolOpticalDepth: 50 }).aod).toBe(AEROSOL_CONFIG.maxAod);
        expect(getAtmosphereParams({ aerosolOpticalDepth: -1 }).aod).toBe(AEROSOL_CONFIG.minAod);
    });

    it('fine smoke scatters blue (Ångström ~1.4); dust is grey, absorbs blue, and scatters forward', () => {
        const smoke = getAtmosphereParams({ aerosolOpticalDepth: 0.8, dust: 0 });
        const dust = getAtmosphereParams({ aerosolOpticalDepth: 0.8, dust: 400 });
        expect(smoke.mieScattering[2] / smoke.mieScattering[0]).toBeCloseTo((440 / 680) ** -1.4, 4);
        expect(dust.mieScattering[2] / dust.mieScattering[0]).toBeLessThan(1.15);
        expect(dust.mieAbsorption[2] / dust.mieAbsorption[1]).toBeGreaterThan(1.3);
        expect(smoke.mieG).toBeCloseTo(AEROSOL_CONFIG.gFine, 6);
        expect(dust.mieG).toBeCloseTo(AEROSOL_CONFIG.gDust, 6);
        expect(dust.mieScaleHeight).toBeGreaterThan(smoke.mieScaleHeight);
        expect(dust.dustFraction).toBe(1);
    });

    it('a smoky sky reddens the low sun more than a clean one', () => {
        const clean = buildTransmittanceTable(getAtmosphereParams({ aerosolOpticalDepth: 0.05 }));
        const smoky = buildTransmittanceTable(getAtmosphereParams({ aerosolOpticalDepth: 1.5 }));
        const alt = (8 * Math.PI) / 180;
        const c = getBodyTransmittance(clean, alt);
        const s = getBodyTransmittance(smoky, alt);
        expect(s.transmission).toBeLessThan(c.transmission);
        expect(s.tint[1]).toBeLessThan(c.tint[1]);
    });

    it('weather haze is grey water haze: flat, near-conservative, forward-scattering', () => {
        const hazy = getAtmosphereParams({ aerosolOpticalDepth: 0.05, weatherHaze: 1 });
        expect(hazy.aod).toBeCloseTo(0.05 + AEROSOL_CONFIG.weatherHazeAod, 6);
        expect(getMieOpticalDepth(hazy)).toBeCloseTo(hazy.aod, 6);
        expect(hazy.mieScattering[2] / hazy.mieScattering[0]).toBeLessThan(1.05);
        expect(hazy.mieG).toBeGreaterThan(0.78);
    });

    it('surface ozone scales the ozone column gently', () => {
        const base = getAtmosphereParams({ ozone: AEROSOL_CONFIG.ozoneReference }).ozoneAbsorption[1];
        const high = getAtmosphereParams({ ozone: 160 }).ozoneAbsorption[1];
        expect(base).toBeCloseTo(P.ozoneAbsorption[1], 9);
        expect(high / base).toBeGreaterThan(1);
        expect(high / base).toBeLessThanOrEqual(AEROSOL_CONFIG.ozoneScaleRange[1]);
    });

    it('the change key ignores sub-quantum drift but sees real changes', () => {
        const a = getAtmosphereParamsKey(getAtmosphereParams({ aerosolOpticalDepth: 0.2 }));
        const b = getAtmosphereParamsKey(getAtmosphereParams({ aerosolOpticalDepth: 0.2 + 1e-9 }));
        const c = getAtmosphereParamsKey(getAtmosphereParams({ aerosolOpticalDepth: 0.3 }));
        expect(a).toBe(b);
        expect(a).not.toBe(c);
    });
});

function mockWebGLRenderer() {
    let target = null;
    return {
        renderCalls: 0,
        getRenderTarget: () => target,
        setRenderTarget: vi.fn((t) => (target = t)),
        render: vi.fn(function () {
            this.renderCalls++;
        })
    };
}

describe('AtmosphereLUT WebGL backend', () => {
    it('builds the three passes and a sky material that never touches depth', async () => {
        const lut = await new AtmosphereLUT(mockWebGLRenderer()).init();
        expect(lut.backend).toBe('webgl');
        expect(lut.material.depthWrite).toBe(false);
        expect(lut.material.depthTest).toBe(false);
        expect(lut.material.side).toBe(THREE.BackSide);
        expect(lut.material.fragmentShader).toMatch(/logdepthbuf_fragment/);
        expect(lut.material.vertexShader).toMatch(/USE_LOGARITHMIC_DEPTH_BUFFER/);
        expect(lut.material.uniforms.uSkyViewLut.value).toBe(lut._gl.targets.skyView.texture);
        expect(lut._gl.targets.transmittance.width).toBe(ATMOSPHERE_LUT_CONFIG.transmittance.width);
        lut.dispose();
    });

    it('recomputes only when the aerosol or the source changes, never every frame', async () => {
        const renderer = mockWebGLRenderer();
        const lut = await new AtmosphereLUT(renderer).init();
        lut.setParams(getAtmosphereParams({ aerosolOpticalDepth: 0.1 }));
        lut.setSource(new THREE.Vector3(0, 0.5, 1));
        expect(lut.update()).toEqual({ transmittance: true, multiScatter: true, skyView: true });
        expect(renderer.renderCalls).toBe(3);

        // Same inputs: nothing.
        lut.setParams(getAtmosphereParams({ aerosolOpticalDepth: 0.1 }));
        lut.setSource(new THREE.Vector3(0, 0.5, 1));
        expect(lut.update()).toEqual({ transmittance: false, multiScatter: false, skyView: false });

        // A sub-threshold sun move: nothing.
        lut.setSource(new THREE.Vector3(0.001, 0.5, 1));
        expect(lut.update().skyView).toBe(false);

        // A real move: only the sky view.
        lut.setSource(new THREE.Vector3(0, 0.2, 1));
        expect(lut.update()).toEqual({ transmittance: false, multiScatter: false, skyView: true });

        // Smoke rolls in: everything.
        lut.setParams(getAtmosphereParams({ aerosolOpticalDepth: 1.2 }));
        expect(lut.update()).toEqual({ transmittance: true, multiScatter: true, skyView: true });
        expect(lut.params.uMieScattering.value.y).toBeCloseTo((1.2 * 0.92) / 1.2, 5);
        expect(renderer.setRenderTarget).toHaveBeenLastCalledWith(null);
        lut.dispose();
    });
});

describe('LUT storage precision (#193: no float32-filterable needed)', () => {
    it('half-float LUTs stay far below one 8-bit display step', () => {
        // Both backends store the LUTs as rgba16float, which core WebGPU and
        // WebGL 2 filter without any extension. Round the baked table through
        // f16 exactly as the GPU stores it and compare bilinear lookups.
        const smoky = getAtmosphereParams({ aerosolOpticalDepth: 0.6, dust: 40 });
        let worst = 0;
        for (const params of [P, smoky]) {
            const table = buildTransmittanceTable(params);
            const half = {
                ...table,
                data: table.data.map((v) => THREE.DataUtils.fromHalfFloat(THREE.DataUtils.toHalfFloat(v)))
            };
            for (let a = 0; a <= 10; a += 2.5) {
                for (let mu = -0.1; mu <= 1; mu += 0.05) {
                    const f32 = lookupTransmittance(table, a, mu);
                    const f16 = lookupTransmittance(half, a, mu);
                    for (let c = 0; c < 3; c++) worst = Math.max(worst, Math.abs(f32[c] - f16[c]));
                }
            }
        }
        // f16 keeps 11 significant bits: ≤ 2^-11 on values ≤ 1, 8× under 1/255.
        expect(worst).toBeLessThan(1 / 255 / 4);
    });

    it('keeps every LUT target half-float on both backends', async () => {
        const gl = await new AtmosphereLUT(mockWebGLRenderer()).init();
        for (const target of Object.values(gl._gl?.targets ?? {})) {
            expect(/** @type {any} */ (target).texture.type).toBe(THREE.HalfFloatType);
        }
        gl.dispose();
        const gpu = await new AtmosphereLUT({ compute: vi.fn() }, { isWebGPU: true }).init();
        for (const texture of Object.values(gpu._gpu.textures)) {
            expect(/** @type {any} */ (texture).type).toBe(THREE.HalfFloatType);
        }
        gpu.dispose();
    });
});

describe('AtmosphereLUT WebGPU backend', () => {
    it('builds TSL compute passes into storage textures and a node sky material', async () => {
        const renderer = { compute: vi.fn() };
        const lut = await new AtmosphereLUT(renderer, { isWebGPU: true }).init();
        expect(lut.backend).toBe('webgpu');
        expect(lut.material.isNodeMaterial).toBe(true);
        expect(lut.material.depthWrite).toBe(false);
        expect(lut._gpu.textures.skyView.isStorageTexture).toBe(true);
        expect(lut._gpu.passes.transmittance.isComputeNode ?? lut._gpu.passes.transmittance.count).toBeTruthy();

        lut.setParams(getAtmosphereParams({ aerosolOpticalDepth: 0.3, dust: 100 }));
        lut.setSource(new THREE.Vector3(1, 0.1, 0));
        lut.update();
        expect(renderer.compute).toHaveBeenCalledTimes(3);
        lut.update();
        expect(renderer.compute).toHaveBeenCalledTimes(3);
        // TSL uniform nodes carry the parameters.
        expect(lut.params.uMieG.value).toBeCloseTo(getAtmosphereParams({ dust: 100 }).mieG, 6);
        lut.dispose();
    });
});

function makeSky() {
    const sky = /** @type {any} */ (new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), createSkyMaterial()));
    return sky;
}

describe('Atmosphere quality tiers', () => {
    it('low keeps the analytic sky, medium draws the LUT sky, high adds aerial perspective', async () => {
        expect(ATMOSPHERE_TIERS.low.sky).toBe('analytic');
        const sky = makeSky();
        const analytic = sky.material;
        const controller = new AtmosphereController(sky, mockWebGLRenderer());

        await controller.setQuality('low');
        expect(sky.material).toBe(analytic);
        expect(controller.active).toBe(false);
        expect(controller.getBodyTransmittance(0.1)).toBeNull();
        expect(controller.getAerialPerspective()).toBeNull();

        await controller.setQuality('medium');
        expect(sky.material).toBe(controller.lut?.material);
        expect(controller.active).toBe(true);
        expect(controller.getBodyTransmittance(0.1)).not.toBeNull();
        expect(controller.getAerialPerspective()).toBeNull();

        await controller.setQuality('high');
        controller.update({ sunPosition: { x: 0, y: 10, z: 50 } });
        const aerial = controller.getAerialPerspective();
        expect(aerial?.density).toBeGreaterThan(0);
        expect(aerial?.color.b).toBeGreaterThan(0);

        await controller.setQuality('low');
        expect(sky.material).toBe(analytic);
        controller.dispose();
    });

    it('redraws every LUT after a restored context, even from the low tier', async () => {
        const renderer = mockWebGLRenderer();
        const controller = new AtmosphereController(makeSky(), renderer);
        await controller.setQuality('medium');
        controller.update({ sunPosition: { x: 0, y: 10, z: 50 } });
        const runs = renderer.renderCalls;
        controller.update({ sunPosition: { x: 0, y: 10, z: 50 } });
        expect(renderer.renderCalls).toBe(runs); // unchanged inputs: the blank textures would stay

        controller.handleContextRestored();
        expect(renderer.renderCalls).toBe(runs + 3);

        await controller.setQuality('low');
        controller.handleContextRestored();
        expect(renderer.renderCalls).toBe(runs + 6);
        controller.dispose();

        // Nothing built yet: nothing to redraw.
        const idle = mockWebGLRenderer();
        new AtmosphereController(makeSky(), idle).handleContextRestored();
        expect(idle.renderCalls).toBe(0);
    });

    it('switches to the moon as the scattering source deep into the night', async () => {
        const controller = new AtmosphereController(makeSky(), mockWebGLRenderer());
        await controller.setQuality('medium');
        controller.update({ sunPosition: { x: 0, y: -40, z: 50 }, moonPosition: { x: 10, y: 30, z: 10 } });
        expect(controller.getState().source).toBe('moon');
        controller.update({ sunPosition: { x: 0, y: 5, z: 50 } });
        expect(controller.getState().source).toBe('sun');
    });

    it('drives the moonlight from the LUT, so smoke dims a rising moon', async () => {
        const run = async (/** @type {number} */ aod) => {
            const sky = makeSky();
            const controller = new AtmosphereController(sky, mockWebGLRenderer());
            await controller.setQuality('medium');
            const sunLight = new THREE.DirectionalLight();
            sunLight.position.set(0, -60, 50);
            const moonLight = new THREE.DirectionalLight();
            moonLight.position.set(0, 8, 99.7);
            moonLight.intensity = 0;
            const ambient = new THREE.AmbientLight();
            const astro = { moonIllumination: { fraction: 1, phase: 0.5 }, moonDistanceKm: 385000 };
            for (let i = 0; i < 2000; i++) {
                updateSingleWeatherLighting(
                    null,
                    sunLight,
                    moonLight,
                    ambient,
                    sky,
                    { cloudCover: 0, weatherCode: 0, aerosol: { aerosolOpticalDepth: aod } },
                    astro
                );
            }
            return { intensity: moonLight.intensity, color: moonLight.color.clone(), controller };
        };
        const clean = await run(0.05);
        const smoky = await run(2.0);
        expect(smoky.intensity).toBeLessThan(clean.intensity * 0.8);
        expect(smoky.color.b / smoky.color.r).toBeLessThan(clean.color.b / clean.color.r);
        expect(smoky.controller.getState().aod).toBeCloseTo(2.0, 6);
    });
});
