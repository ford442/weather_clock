import { describe, it, expect } from 'vitest';
import { SCENE_LAYOUT } from '../scene-layout.js';
import { CLOUD_ZONE_OVERLAP } from '../effects/cloud-system.js';
import {
    CLOUD_LAYER_CONFIG,
    billboardCoversFromLayers,
    buildCloudField,
    coverageAt,
    deriveLayerFractions,
    getCloudBaseMetres,
    getConvectiveFraction,
    getLayerFractions,
    getLayerWinds,
    getLowLayerGeometry,
    hasLayerData,
    layerDrift,
    meanCloudLayers,
    zoneWeightsAt
} from '../sky/cloud-layers.js';
import { createGLSLOps, createJSOps } from '../webgpu/kernel-ops.js';
import {
    CLOUD_SHADING,
    cirrusDensityKernel,
    dualLobePhaseKernel,
    hgPhaseKernel,
    integrateStepKernel,
    layerDensityKernel,
    layerIntervalKernel,
    lightEnergyKernel,
    shellCrossingKernel,
    shellHeightKernel,
    zoneWeightsKernel
} from '../webgpu/materials/cloud-kernels.js';

const js = createJSOps();
const R = SCENE_LAYOUT.clouds.curvatureRadius;

describe('layer fractions', () => {
    it("uses Open-Meteo's split when present and treats a missing layer as clear", () => {
        const snap = { weatherCode: 3, cloudCover: 100, cloudCoverLow: 85, cloudCoverHigh: 30 };
        expect(hasLayerData(snap)).toBe(true);
        expect(getLayerFractions(snap)).toEqual({ low: 0.85, mid: 0, high: 0.3 });
    });

    it('derives a split from code and total cover otherwise', () => {
        expect(hasLayerData({ weatherCode: 1, cloudCover: 40 })).toBe(false);
        const fair = getLayerFractions({ weatherCode: 1, cloudCover: 40 });
        expect(fair.high).toBeGreaterThan(fair.mid);
        const overcast = deriveLayerFractions(3, 1);
        expect(overcast.low).toBe(1);
        expect(deriveLayerFractions(45, 0.2).low).toBeGreaterThanOrEqual(0.9);
        expect(getLayerFractions(null)).toEqual({ low: 0, mid: 0, high: 0 });
    });

    it('averages a day of hourly points, skipping hours without the columns', () => {
        expect(meanCloudLayers([{ cloudCoverLow: 20 }, { cloudCoverLow: 60, cloudCoverHigh: 50 }, {}])).toEqual({
            low: 0.4,
            mid: 0,
            high: 0.25
        });
        expect(meanCloudLayers([{}, {}])).toBeNull();
    });
});

describe('convection, base, and depth', () => {
    it('thunder is fully convective and an overcast deck is not', () => {
        expect(getConvectiveFraction({ weatherCode: 95, cloudCover: 100 })).toBe(1);
        expect(getConvectiveFraction({ weatherCode: 3, cloudCover: 100 })).toBeLessThan(0.2);
        expect(getConvectiveFraction({ weatherCode: 45 })).toBe(0);
    });

    it('a steep lapse rate (warm surface, low freezing level) raises convection', () => {
        const stable = getConvectiveFraction({ weatherCode: 2, temp: 10, freezingLevel: 3000 });
        const unstable = getConvectiveFraction({ weatherCode: 2, temp: 26, freezingLevel: 2900 });
        expect(unstable).toBeGreaterThan(stable);
    });

    it('puts the base at the lifting condensation level (125 m per °C of depression)', () => {
        expect(getCloudBaseMetres({ temp: 20, dewPoint: 12 })).toBe(8 * CLOUD_LAYER_CONFIG.lclMetresPerDegree);
        expect(getCloudBaseMetres({ temp: 20, dewPoint: 20 })).toBe(CLOUD_LAYER_CONFIG.lclMin);
        expect(getCloudBaseMetres({ humidity: 75 })).toBe(625);
        expect(getCloudBaseMetres({})).toBe(CLOUD_LAYER_CONFIG.defaultBaseMetres);
    });

    it('maps the low layer into the scene shells, towers for thunder', () => {
        const { baseMin, baseMax, towerTop } = SCENE_LAYOUT.clouds.low;
        const humid = getLowLayerGeometry({ weatherCode: 2, temp: 20, dewPoint: 19, cloudCover: 50 });
        const dry = getLowLayerGeometry({ weatherCode: 2, temp: 30, dewPoint: 5, cloudCover: 50 });
        expect(humid.base).toBeGreaterThanOrEqual(baseMin);
        expect(dry.base).toBeLessThanOrEqual(baseMax);
        expect(dry.base).toBeGreaterThan(humid.base);
        const storm = getLowLayerGeometry({ weatherCode: 95, cloudCover: 100 });
        expect(storm.top).toBe(towerTop);
        expect(storm.top).toBeGreaterThan(SCENE_LAYOUT.clouds.high.base);
        const deck = getLowLayerGeometry({ weatherCode: 3, cloudCover: 100 });
        expect(deck.top - deck.base).toBeLessThan(storm.top - storm.base);
    });

    it('glaciates the part of the layer above the freezing level', () => {
        const warm = getLowLayerGeometry({ weatherCode: 80, freezingLevel: 4000, temp: 25, dewPoint: 15 });
        const cold = getLowLayerGeometry({ weatherCode: 80, freezingLevel: 900, temp: 4, dewPoint: 1 });
        expect(cold.ice).toBeGreaterThan(warm.ice);
    });
});

describe('winds aloft and drift', () => {
    it('reads 850 / 500 / 250 hPa and falls back to the scaled 10 m wind', () => {
        const winds = getLayerWinds({ windSpeed: 10, windDirection: 200, windSpeed500: 60, windDirection500: 250 });
        expect(winds.mid).toEqual({ speed: 60, direction: 250, measured: true });
        expect(winds.low).toEqual({ speed: 18, direction: 200, measured: false });
        expect(winds.high.speed).toBeCloseTo(34, 6);
    });

    it('always drifts toward −X, whatever the wind direction', () => {
        for (let dir = 0; dir < 360; dir += 15) {
            for (const layer of /** @type {const} */ (['low', 'mid', 'high'])) {
                const drift = layerDrift({ speed: 40, direction: dir, measured: true }, -0.03, layer);
                expect(drift.x).toBeLessThan(0);
            }
        }
    });

    it('a westerly pushes left faster than a southerly, and a southerly pushes north (+Z)', () => {
        const west = layerDrift({ speed: 40, direction: 270, measured: true }, 0, 'low');
        const south = layerDrift({ speed: 40, direction: 180, measured: true }, 0, 'low');
        expect(west.x).toBeLessThan(south.x);
        expect(south.z).toBeGreaterThan(0);
        expect(Math.abs(west.z)).toBeLessThan(1e-9);
        const high = layerDrift({ speed: 40, direction: 270, measured: true }, 0, 'high');
        expect(high.x).toBeLessThan(west.x);
    });
});

describe('zone weighting', () => {
    it('is the overlap the billboards use', () => {
        expect(CLOUD_ZONE_OVERLAP).toBe(SCENE_LAYOUT.clouds.zoneOverlap);
    });

    it('is pure past / present / future inside each zone and always sums to 1', () => {
        expect(zoneWeightsAt(-9)).toEqual([1, 0, 0]);
        expect(zoneWeightsAt(0)).toEqual([0, 1, 0]);
        expect(zoneWeightsAt(9)).toEqual([0, 0, 1]);
        for (let x = -14; x <= 14; x += 0.37) {
            const w = zoneWeightsAt(x);
            expect(w[0] + w[1] + w[2]).toBeCloseTo(1, 12);
            for (const v of w) expect(v).toBeGreaterThanOrEqual(0);
        }
    });

    it('blends evenly on a boundary and only within ±overlap of it', () => {
        const edge = zoneWeightsAt(SCENE_LAYOUT.zones.current.minX);
        expect(edge[0]).toBeCloseTo(0.5, 12);
        expect(edge[1]).toBeCloseTo(0.5, 12);
        const ov = SCENE_LAYOUT.clouds.zoneOverlap;
        expect(zoneWeightsAt(-4 - ov - 0.01)).toEqual([1, 0, 0]);
        expect(zoneWeightsAt(4 + ov + 0.01)[2]).toBe(1);
    });

    it('fans out behind the dial so the backdrop keeps the screen thirds', () => {
        // x = 9 is future at the dial, but 40 units further back it sits in the present third.
        expect(zoneWeightsAt(9, 0)[2]).toBe(1);
        expect(zoneWeightsAt(9, -40)[1]).toBe(1);
    });

    it('weights each zone snapshot into the coverage at a point', () => {
        const field = buildCloudField(
            { weatherCode: 3, cloudCover: 100, cloudCoverLow: 100 },
            { weatherCode: 1, cloudCover: 20, cloudCoverLow: 20 },
            { weatherCode: 0, cloudCover: 0, cloudCoverLow: 0 }
        );
        expect(field.source).toBe('layers');
        expect(coverageAt(field, 'low', -9)).toBe(1);
        expect(coverageAt(field, 'low', 0)).toBeCloseTo(0.2, 12);
        expect(coverageAt(field, 'low', 9)).toBe(0);
        expect(coverageAt(field, 'low', -4)).toBeCloseTo(0.6, 12);
    });
});

describe('overcast, broken, and cirrus-only are distinct fields', () => {
    const overcast = buildCloudField(
        ...Array(3).fill({ weatherCode: 3, cloudCover: 100, cloudCoverLow: 98, cloudCoverMid: 70, cloudCoverHigh: 10 })
    );
    const broken = buildCloudField(
        ...Array(3).fill({ weatherCode: 2, cloudCover: 65, cloudCoverLow: 60, cloudCoverMid: 15, cloudCoverHigh: 20 })
    );
    const cirrus = buildCloudField(
        ...Array(3).fill({ weatherCode: 1, cloudCover: 45, cloudCoverLow: 0, cloudCoverMid: 0, cloudCoverHigh: 70 })
    );

    it('overcast is a flat, full low deck; broken is heaped; cirrus has no low or mid layer', () => {
        expect(overcast.low.coverage[1]).toBeGreaterThan(0.9);
        expect(overcast.low.convective[1]).toBeLessThan(0.2);
        expect(broken.low.coverage[1]).toBeCloseTo(0.6, 12);
        expect(broken.low.convective[1]).toBeGreaterThan(0.5);
        expect(cirrus.low.coverage[1]).toBe(0);
        expect(cirrus.mid.coverage[1]).toBe(0);
        expect(cirrus.high.coverage[1]).toBeCloseTo(0.7, 12);
    });

    it('feeds the billboard fallback the same story', () => {
        const fromBroken = billboardCoversFromLayers({ low: 0.6, mid: 0.15, high: 0.2 }, broken.low.convective[1]);
        expect(fromBroken.cumulus).toBeGreaterThan(fromBroken.stratus);
        const fromOvercast = billboardCoversFromLayers({ low: 0.98, mid: 0.7, high: 0.1 }, 0.1);
        expect(fromOvercast.stratus).toBe(100);
        expect(billboardCoversFromLayers({ low: 0, mid: 0, high: 0.7 }, 0.7)).toEqual({
            cumulus: 0,
            stratus: 0,
            cirrus: 70
        });
    });

    it('the density kernel fills an overcast deck far more than a broken one at the same noise', () => {
        let overcastSum = 0;
        let brokenSum = 0;
        for (let i = 0; i < 200; i++) {
            const n = { n0: (i % 20) / 20, n1: ((i * 7) % 13) / 13, n2: 0.5, n3: 0.5, hn: 0.4, ice: 0 };
            overcastSum += layerDensityKernel(js, { ...n, coverage: 0.98, convective: 0.1 }).base;
            brokenSum += layerDensityKernel(js, { ...n, coverage: 0.6, convective: 0.7 }).base;
        }
        expect(overcastSum).toBeGreaterThan(brokenSum * 1.6);
        expect(
            layerDensityKernel(js, { n0: 1, n1: 1, n2: 1, n3: 1, hn: 0.4, coverage: 0, convective: 0.5, ice: 0 }).base
        ).toBe(0);
        expect(cirrusDensityKernel(js, { n0: 0.9, n1: 0.9, coverage: 0 })).toBe(0);
        expect(cirrusDensityKernel(js, { n0: 0.9, n1: 0.9, coverage: 0.7 })).toBeGreaterThan(0);
    });
});

describe('cloud kernels', () => {
    it('shell height is flat over the dial and bends down behind it', () => {
        expect(shellHeightKernel(js, [0, 5, 0], R)).toBe(5);
        expect(shellHeightKernel(js, [0, 0, -40], R)).toBeCloseTo(20, 12);
    });

    it('a ray from the default camera crosses a shell where h(t) equals its height', () => {
        const origin = [0, 5, 8];
        const dir = js.normalize([0.2, -0.15, -1]);
        const crossing = shellCrossingKernel(js, origin, dir, 7.4, R);
        expect(crossing.inside).toBe(true);
        const p = js.add(origin, js.mul(dir, crossing.far));
        expect(shellHeightKernel(js, p, R)).toBeCloseTo(7.4, 6);
    });

    it('a layer interval starts at the base and ends at the top, clamped by scene depth', () => {
        const origin = [0, 2, 8];
        const dir = js.normalize([0, 0.05, -1]);
        const { start, end } = layerIntervalKernel(js, origin, dir, 3.3, 5, R, 0, 1000);
        expect(shellHeightKernel(js, js.add(origin, js.mul(dir, start)), R)).toBeCloseTo(3.3, 6);
        expect(shellHeightKernel(js, js.add(origin, js.mul(dir, end)), R)).toBeCloseTo(5, 6);
        const clipped = layerIntervalKernel(js, origin, dir, 3.3, 5, R, 0, 4);
        expect(clipped.end).toBe(4);
        expect(clipped.start).toBeGreaterThan(clipped.end);
    });

    it('HG integrates to 1 over the sphere and the dual lobe peaks forward', () => {
        for (const g of [0, 0.5, -0.3, 0.8]) {
            let sum = 0;
            const n = 4000;
            for (let i = 0; i < n; i++) {
                const mu = -1 + (2 * (i + 0.5)) / n;
                sum += hgPhaseKernel(js, mu, g) * 2 * Math.PI * (2 / n);
            }
            expect(sum).toBeCloseTo(1, 2);
        }
        expect(dualLobePhaseKernel(js, 1)).toBeGreaterThan(dualLobePhaseKernel(js, -1));
        expect(dualLobePhaseKernel(js, -1)).toBeGreaterThan(dualLobePhaseKernel(js, 0));
    });

    it('light energy falls with optical depth, and the powder term darkens only away from the light', () => {
        const thin = lightEnergyKernel(js, { tauLight: 0.2, cosTheta: 0, localDensity: 1 });
        const thick = lightEnergyKernel(js, { tauLight: 4, cosTheta: 0, localDensity: 1 });
        expect(thick).toBeLessThan(thin);
        // Multiple scattering keeps a thick cloud from going black (vs single-scatter Beer).
        expect(thick).toBeGreaterThan(dualLobePhaseKernel(js, 0) * Math.exp(-4) * 2);
        const away = lightEnergyKernel(js, { tauLight: 1, cosTheta: -1, localDensity: 0.05 });
        const awayDense = lightEnergyKernel(js, { tauLight: 1, cosTheta: -1, localDensity: 2 });
        expect(away).toBeLessThan(awayDense);
        const toward = lightEnergyKernel(js, { tauLight: 1, cosTheta: 1, localDensity: 0.05 });
        const towardDense = lightEnergyKernel(js, { tauLight: 1, cosTheta: 1, localDensity: 2 });
        expect(toward).toBeCloseTo(towardDense, 12);
    });

    it('the integration step is independent of the step size', () => {
        const march = (steps) => {
            let T = 1;
            let c = 0;
            for (let i = 0; i < steps; i++) {
                const { integrated, transmittance } = integrateStepKernel(js, {
                    scattering: 2,
                    sigmaT: 3,
                    ds: 1 / steps
                });
                c += T * integrated;
                T *= transmittance;
            }
            return { T, c };
        };
        const coarse = march(2);
        const fine = march(64);
        expect(coarse.T).toBeCloseTo(Math.exp(-3), 12);
        expect(coarse.c).toBeCloseTo(fine.c, 12);
    });

    it('generates GLSL for the same zone weights', () => {
        const k = createGLSLOps();
        const out = zoneWeightsKernel(k, k.input('zx', 'float'), SCENE_LAYOUT.clouds.zoneOverlap, CLOUD_SHADING);
        expect(out.type).toBe('vec3');
        expect(k.emit()).toContain('smoothstep');
    });
});
