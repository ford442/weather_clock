import { describe, it, expect, afterEach } from 'vitest';
import * as THREE from 'three';
import {
    CLOUD_VOLUME_CONFIG,
    CloudVolume,
    directLightShare,
    horizonDipRad,
    resolveCloudRendering
} from '../effects/clouds/cloud-volume.js';
import {
    buildCloudCompositeFragment,
    buildCloudMarchFragment,
    buildCloudResolveFragment
} from '../effects/clouds/cloud-shaders-glsl.js';
import { createJSOps } from '../webgpu/kernel-ops.js';
import { layerShadowKernel } from '../webgpu/materials/cloud-kernels.js';
import { GPU_FRAME_TIMER_CONFIG, GpuFrameTimer } from '../webgpu/GpuFrameTimer.js';
import { WeatherEffects } from '../effects/weather-effects.js';
import { computeHourlyAggregates, parseDailyForecast } from '../dailyForecast.js';
import { buildDailySceneSnapshot } from '../dailyScene.js';
import { TimelineData } from '../timeline/TimelineData.js';
import { CLOUD_STRATA_CONFIG, CloudStrata, strataOpacity } from '../timeline/day-column-visuals.js';
import { PREVIEW_LAYER_CONFIG, drawLayeredSky } from '../forecast/DailyPreview.js';

const js = createJSOps();

/**
 * A controller with the noise bake stubbed out: the tests drive uniforms, not textures.
 * @param {Partial<import('../effects/clouds/cloud-volume.js').CloudVolumeOptions>} [options]
 */
function makeVolume(options = {}) {
    const sunLight = new THREE.DirectionalLight(0xffffff, 3);
    sunLight.position.set(0, 60, -40);
    const moonLight = new THREE.DirectionalLight(0xdde6ff, 0.2);
    moonLight.position.set(0, -10, 10);
    const ambientLight = new THREE.AmbientLight(0xffffff, 0.4);
    const camera = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 1000);
    camera.position.set(0, 5, 8);
    const volume = new CloudVolume({
        renderer: null,
        camera,
        sunLight,
        moonLight,
        ambientLight,
        quality: 'medium',
        mode: 'auto',
        ...options
    });
    volume._ensureNoise = () => Promise.resolve();
    return volume;
}

/** @param {Partial<WeatherSnapshot>} fields */
const snap = (fields) => /** @type {WeatherSnapshot} */ ({ weatherCode: 2, cloudCover: 50, temp: 15, ...fields });

describe('cloud rendering gate', () => {
    it('keeps the billboards on the low tier and under a software rasteriser', () => {
        expect(resolveCloudRendering({ mode: 'auto', quality: 'low', software: false })).toEqual({
            volumetric: false,
            reason: 'tier'
        });
        expect(resolveCloudRendering({ mode: 'auto', quality: 'medium', software: true })).toEqual({
            volumetric: false,
            reason: 'software-rasterizer'
        });
        expect(resolveCloudRendering({ mode: 'auto', quality: 'medium', software: false }).volumetric).toBe(true);
        expect(resolveCloudRendering({ mode: 'auto', quality: 'high', software: false }).volumetric).toBe(true);
    });

    it('honours ?clouds= overrides and the GPU-budget fallback', () => {
        expect(resolveCloudRendering({ mode: 'volumetric', quality: 'low', software: true }).volumetric).toBe(true);
        expect(resolveCloudRendering({ mode: 'billboard', quality: 'high', software: false }).volumetric).toBe(false);
        expect(resolveCloudRendering({ mode: 'auto', quality: 'high', software: false, budgetFallback: true })).toEqual(
            { volumetric: false, reason: 'gpu-budget' }
        );
    });

    it('has no tier on low unless the volume is forced', () => {
        expect(makeVolume({ quality: 'low' }).tier).toBeNull();
        expect(makeVolume({ quality: 'low', mode: 'volumetric' }).tier).toBe(CLOUD_VOLUME_CONFIG.tiers.medium);
        expect(CLOUD_VOLUME_CONFIG.tiers.medium.budgetMs).toBeLessThanOrEqual(4);
    });
});

describe('cloud GPU budget', () => {
    const medium = CLOUD_VOLUME_CONFIG.tiers.medium;
    const minSamples = CLOUD_VOLUME_CONFIG.budget.minSamples;

    it('drops to quarter resolution, then to the billboards, when over budget', () => {
        const volume = makeVolume();
        const version = volume.version;
        for (let i = 0; i < minSamples; i++) volume.recordGpuTime(medium.budgetMs * 1.5);
        expect(volume.reduced).toBe(true);
        expect(volume.renderScale).toBe(CLOUD_VOLUME_CONFIG.reducedScale);
        expect(volume.version).toBe(version + 1);
        expect(volume.wanted).toBe(true);
        for (let i = 0; i < minSamples; i++) volume.recordGpuTime(medium.budgetMs * 1.5);
        expect(volume.budgetFallback).toBe(true);
        expect(volume.decision).toEqual({ volumetric: false, reason: 'gpu-budget' });
    });

    it('climbs back to half resolution when the reduced march is well under budget', () => {
        const volume = makeVolume();
        for (let i = 0; i < minSamples; i++) volume.recordGpuTime(medium.budgetMs * 2);
        expect(volume.reduced).toBe(true);
        for (let i = 0; i < CLOUD_VOLUME_CONFIG.budget.recoverSamples; i++) volume.recordGpuTime(medium.budgetMs * 0.2);
        expect(volume.reduced).toBe(false);
        expect(volume.renderScale).toBe(medium.scale);
    });

    it('never falls back when the volume is forced, and a tier change starts over', () => {
        const volume = makeVolume({ mode: 'volumetric' });
        for (let i = 0; i < minSamples * 3; i++) volume.recordGpuTime(50);
        expect(volume.budgetFallback).toBe(false);
        volume.setQuality('high');
        expect(volume.reduced).toBe(false);
        expect(volume.gpuSamples).toHaveLength(0);
    });
});

describe('cloud field uniforms', () => {
    it('stays idle (and the billboards stay on) while the volume is not wanted', () => {
        const volume = makeVolume({ mode: 'billboard' });
        volume.backendReady = true;
        volume.update({ past: snap({}), current: snap({}), forecast: snap({}), delta: 1 / 60 });
        expect(volume.opacity).toBe(0);
        expect(volume.field).toBeNull();
        expect(volume.getState().renderer).toBe('billboard');
    });

    it('carries each zone its own layer cover, fades in, and drifts toward −X', () => {
        const volume = makeVolume({ mode: 'volumetric' });
        volume.noiseTexture = new THREE.Data3DTexture(new Uint8Array(4), 1, 1, 1);
        volume.backendReady = true;
        const past = snap({ cloudCoverLow: 90, cloudCoverMid: 10, cloudCoverHigh: 0 });
        const current = snap({ cloudCoverLow: 10, cloudCoverMid: 0, cloudCoverHigh: 70 });
        const forecast = snap({
            cloudCoverLow: 50,
            cloudCoverMid: 60,
            cloudCoverHigh: 20,
            windSpeed850: 40,
            windDirection850: 270
        });
        volume.update({ past, current, forecast, delta: 0.1 });
        const u = volume.uniforms;
        expect(u.uLowCoverage.value.x).toBeGreaterThan(u.uLowCoverage.value.z);
        expect(u.uLowCoverage.value.z).toBeGreaterThan(u.uLowCoverage.value.y);
        expect(u.uHighCoverage.value.y).toBeGreaterThan(u.uHighCoverage.value.x);
        expect(volume.opacity).toBeGreaterThan(0);
        expect(volume.opacity).toBeLessThan(1);
        expect(volume.getState().renderer).toBe('volumetric');

        // A noise feature sits at world x = N − offset.x: a growing offset moves it toward −X.
        const before = u.uLowOffset.value.x;
        volume.update({ past, current, forecast, delta: 0.1 });
        expect(u.uLowOffset.value.x).toBeGreaterThan(before);
        for (let i = 0; i < 20; i++) volume.update({ past, current, forecast, delta: 0.1 });
        expect(volume.opacity).toBe(1);
        expect(u.uShadowStrength.value).toBe(1);
    });

    it('lights from the sun by day and from the moon once the sun is well down', () => {
        const volume = makeVolume({ mode: 'volumetric' });
        volume.noiseTexture = new THREE.Data3DTexture(new Uint8Array(4), 1, 1, 1);
        volume.backendReady = true;
        volume.update({ past: snap({}), current: snap({}), forecast: snap({}), delta: 0.1 });
        expect(volume.lightSource).toBe('sun');
        expect(volume.uniforms.uShadowDirect.value).toBeGreaterThan(0.5);
        volume.sunLight.position.set(0, -40, -60);
        volume.moonLight.position.set(0, 40, 20);
        volume.update({ past: snap({}), current: snap({}), forecast: snap({}), delta: 0.1 });
        expect(volume.lightSource).toBe('moon');
        const { low } = volume.getState().light;
        expect(low[2]).toBeGreaterThanOrEqual(low[0]); // moonlight reads cool
    });

    it('lets a high cloud keep the sun after it has set for the ground', () => {
        expect(horizonDipRad(9.5)).toBeGreaterThan(horizonDipRad(1));
        expect((horizonDipRad(9.5) * 180) / Math.PI).toBeCloseTo(3.1, 1);
    });
});

describe('cloud shadows', () => {
    it('let all light through a clear sky and less through thick, dense cloud', () => {
        const clear = layerShadowKernel(js, { density: 0, thickness: 3, sigma: 3.2, lightY: 0.8 });
        const thin = layerShadowKernel(js, { density: 0.1, thickness: 1, sigma: 3.2, lightY: 0.8 });
        const thick = layerShadowKernel(js, { density: 0.1, thickness: 4, sigma: 3.2, lightY: 0.8 });
        const dense = layerShadowKernel(js, { density: 0.6, thickness: 4, sigma: 3.2, lightY: 0.8 });
        expect(clear).toBe(1);
        expect(thin).toBeLessThan(1);
        expect(thick).toBeLessThan(thin);
        expect(dense).toBeLessThan(thick);
    });

    it('are deeper under a low sun, whose ray crosses more of the layer', () => {
        const high = layerShadowKernel(js, { density: 0.2, thickness: 1.5, sigma: 1.4, lightY: 0.9 });
        const low = layerShadowKernel(js, { density: 0.2, thickness: 1.5, sigma: 1.4, lightY: 0.25 });
        expect(low).toBeLessThan(high);
    });

    it('only block the direct share of the light, which vanishes as the light sets', () => {
        const noon = directLightShare({ directIntensity: 3, ambientIntensity: 0.4, lightY: 0.9 });
        const evening = directLightShare({ directIntensity: 3, ambientIntensity: 0.4, lightY: 0.15 });
        const overcast = directLightShare({ directIntensity: 0.3, ambientIntensity: 0.6, lightY: 0.9 });
        expect(noon).toBeGreaterThan(0.8);
        expect(noon).toBeLessThan(1);
        expect(evening).toBeLessThan(noon);
        expect(overcast).toBeLessThan(0.4);
        expect(directLightShare({ directIntensity: 3, ambientIntensity: 0.4, lightY: -0.1 })).toBe(0);
        expect(directLightShare({ directIntensity: 0, ambientIntensity: 0, lightY: 0.5 })).toBe(0);
    });
});

describe('cloud shaders (GLSL)', () => {
    const tier = { lowSteps: 22, midSteps: 8, lightSteps: 3, detail: true, aerial: true };

    it('declares each field uniform once per pass', () => {
        for (const source of [buildCloudMarchFragment(tier), buildCloudCompositeFragment()]) {
            for (const name of ['uLowCoverage', 'uNoise', 'uLightDir', 'uLowBase', 'uHighSigma']) {
                expect(source.match(new RegExp(`uniform [a-zA-Z0-9 ]+ ${name};`, 'g'))).toHaveLength(1);
            }
        }
        expect(buildCloudResolveFragment()).toContain('uPrevViewProjection');
    });

    it('shades the scene with cloud shadows in the composite, scaled by the direct share', () => {
        const composite = buildCloudCompositeFragment();
        expect(composite).toContain('float cloudShadow(vec3 p)');
        expect(composite).toContain('uShadowStrength * uShadowDirect');
        expect(buildCloudMarchFragment(tier)).not.toContain('cloudShadow');
    });
});

describe('GpuFrameTimer scopes', () => {
    const saved = globalThis.WebGL2RenderingContext;
    afterEach(() => {
        globalThis.WebGL2RenderingContext = saved;
    });

    it('times a registered pass on every scopeEvery-th frame instead of the frame', () => {
        class FakeGL2 {}
        globalThis.WebGL2RenderingContext = /** @type {any} */ (FakeGL2);
        const ext = { TIME_ELAPSED_EXT: 10, GPU_DISJOINT_EXT: 11 };
        let id = 0;
        /** @type {Array<string>} */
        const log = [];
        const gl = Object.assign(new FakeGL2(), {
            QUERY_RESULT_AVAILABLE: 1,
            QUERY_RESULT: 2,
            getExtension: () => ext,
            createQuery: () => ({ id: id++ }),
            beginQuery: () => log.push('begin'),
            endQuery: () => log.push('end'),
            /** @param {unknown} _q @param {number} p */
            getQueryParameter: (_q, p) => (p === 1 ? true : 3e6),
            getParameter: () => false,
            deleteQuery: () => {}
        });
        const timer = new GpuFrameTimer({ getContext: () => gl }, false);
        expect(timer.source).toBe('timer-query');
        /** @type {number[]} */
        const scoped = [];
        timer.registerScope('clouds', (ms) => scoped.push(ms));
        const frames = GPU_FRAME_TIMER_CONFIG.scopeEvery * 2;
        let scopeStarts = 0;
        for (let f = 0; f < frames; f++) {
            timer.begin();
            if (timer.beginScope('clouds')) {
                scopeStarts++;
                expect(timer.beginScope('clouds')).toBe(false); // one query at a time
                timer.endScope('clouds');
            }
            timer.end();
        }
        timer.begin();
        timer.end();
        expect(scopeStarts).toBe(2);
        expect(scoped.length).toBeGreaterThanOrEqual(1);
        expect(scoped[0]).toBeCloseTo(3);
        expect(timer.getStats().scopes.clouds.samples).toBe(scoped.length);
        // Every begin had a matching end: queries never nest.
        let open = 0;
        for (const entry of log) {
            open += entry === 'begin' ? 1 : -1;
            expect(open === 0 || open === 1).toBe(true);
        }
    });
});

describe('billboard fallback covers', () => {
    const covers = /** @type {any} */ (WeatherEffects.prototype)._billboardCovers;
    const host = (/** @type {number} */ opacity) => ({
        cloudVolume: { opacity },
        _cloudTypeCovers: () => ({ cumulus: 40, stratus: 40, cirrus: 40 })
    });
    const zone = { code: 2, cloud: 0.5, rain: 0, snow: 0, fog: 0, humidityHaze: 0 };

    it('follow the measured layer split when there is one', () => {
        const result = covers.call(host(0), snap({ cloudCoverLow: 0, cloudCoverMid: 0, cloudCoverHigh: 80 }), zone);
        expect(result.cirrus).toBeCloseTo(80);
        expect(result.cumulus).toBe(0);
        expect(result.stratus).toBe(0);
        expect(covers.call(host(0), snap({}), zone)).toEqual({ cumulus: 40, stratus: 40, cirrus: 40 });
    });

    it('fade out as the volume fades in', () => {
        expect(covers.call(host(0.75), snap({}), zone)).toEqual({ cumulus: 10, stratus: 10, cirrus: 10 });
        expect(covers.call(host(1), snap({}), zone)).toEqual({ cumulus: 0, stratus: 0, cirrus: 0 });
    });
});

describe('layer fractions in the timeline and forecast', () => {
    it('reads the split per hour, only where the API returned a number', () => {
        const data = new TimelineData();
        const hourly = data.extractHourlyData(
            {
                time: ['2026-12-18T00:00', '2026-12-18T01:00', '2026-12-19T00:00'],
                cloud_cover: [90, 40, 0],
                cloud_cover_low: [80, null, 0],
                cloud_cover_mid: [40, 10, 0],
                cloud_cover_high: [0, 60, 0]
            },
            '2026-12-18'
        );
        expect(hourly).toHaveLength(2);
        expect(hourly[0]).toMatchObject({ cloudCoverLow: 80, cloudCoverMid: 40, cloudCoverHigh: 0 });
        expect(hourly[1].cloudCoverLow).toBeUndefined();
        expect(hourly[1].cloudCoverHigh).toBe(60);
    });

    it('averages the split per timeline day, and leaves it null without data', () => {
        const data = new TimelineData();
        const raw = {
            daily: { time: ['2026-12-18'], temperature_2m_max: [10], temperature_2m_min: [2], weather_code: [3] },
            hourly: {
                time: ['2026-12-18T00:00', '2026-12-18T12:00'],
                cloud_cover_low: [100, 50],
                cloud_cover_mid: [20, 0],
                cloud_cover_high: [0, 40]
            }
        };
        const day = data.transformToDayData(/** @type {any} */ (raw), 0, 'forecast', null);
        expect(day.cloudLayers).toEqual({ low: 0.75, mid: 0.1, high: 0.2 });
        const bare = data.transformToDayData(
            /** @type {any} */ ({ daily: raw.daily, hourly: { time: raw.hourly.time, cloud_cover: [10, 20] } }),
            0,
            'forecast',
            null
        );
        expect(bare.cloudLayers).toBeNull();
    });

    it('averages the split per forecast day and hands it to the vignette', () => {
        const hourly = {
            time: ['2026-12-20T00:00', '2026-12-20T12:00', '2026-12-21T00:00'],
            cloud_cover: [100, 80, 0],
            cloud_cover_low: [90, 70, 0],
            cloud_cover_mid: [60, 40, 0],
            cloud_cover_high: [10, 30, 0]
        };
        expect(computeHourlyAggregates(hourly, '2026-12-20').cloudLayers).toEqual({ low: 0.8, mid: 0.5, high: 0.2 });
        expect(
            computeHourlyAggregates({ time: hourly.time, cloud_cover: [1, 2, 3] }, '2026-12-20').cloudLayers
        ).toBeNull();

        const [day] = parseDailyForecast(
            {
                daily: { time: ['2026-12-20'], weather_code: [3], temperature_2m_max: [8], temperature_2m_min: [1] },
                hourly
            },
            { expectedDays: 1 }
        );
        expect(day.cloudLayers).toEqual({ low: 0.8, mid: 0.5, high: 0.2 });
        const vignette = buildDailySceneSnapshot(day);
        expect(vignette.cloudCoverLow).toBe(80);
        expect(vignette.cloudCoverHigh).toBe(20);
        // A day without the split keeps the vignette exactly as before.
        expect(buildDailySceneSnapshot({ ...day, cloudLayers: null, hourly: [] }).cloudCoverLow).toBeUndefined();
    });
});

describe('layer graphics', () => {
    const savedDocument = globalThis.document;
    afterEach(() => {
        globalThis.document = savedDocument;
    });

    /** A canvas whose 2D context records what was drawn. */
    function fakeContext() {
        /** @type {Record<string, number>} */
        const calls = {};
        const count = (/** @type {string} */ name) => () => {
            calls[name] = (calls[name] ?? 0) + 1;
        };
        const gradient = { addColorStop: () => {} };
        const ctx = {
            calls,
            beginPath: count('beginPath'),
            moveTo: () => {},
            quadraticCurveTo: () => {},
            arc: count('arc'),
            ellipse: count('ellipse'),
            fill: count('fill'),
            stroke: count('stroke'),
            createRadialGradient: () => gradient
        };
        return ctx;
    }

    it('draw a deck per measured layer around a column, none for a clear layer', () => {
        globalThis.document = /** @type {any} */ ({
            createElement: () => ({ width: 0, height: 0, getContext: () => fakeContext() })
        });
        const parent = new THREE.Object3D();
        const strata = new CloudStrata({ low: 0.8, mid: 0.01, high: 0.3 }, parent, 1, 5);
        expect(strata.decks.map((d) => d.mesh.name)).toEqual(['CloudStrata.low', 'CloudStrata.high']);
        const [low, high] = strata.decks.map((d) => d.mesh);
        expect(low.position.y).toBeLessThan(high.position.y);
        expect(low.material.opacity).toBeGreaterThan(high.material.opacity);
        strata.update(1);
        expect(high.rotation.z).toBeLessThan(low.rotation.z); // higher decks turn faster
        strata.dispose();
        expect(parent.children).toHaveLength(0);
        expect(strataOpacity(0.02, 0.8)).toBe(0);
        expect(strataOpacity(1, 0.8)).toBeCloseTo(0.8);
        expect(strataOpacity(0.5, 0.8)).toBeCloseTo(
            CLOUD_STRATA_CONFIG.baseOpacity + (0.8 - CLOUD_STRATA_CONFIG.baseOpacity) * 0.5
        );
    });

    it('stack cirrus streaks above an altocumulus band on a forecast card', () => {
        const ctx = fakeContext();
        drawLayeredSky(/** @type {any} */ (ctx), 160, 90, { low: 0.9, mid: 0.5, high: 1 }, '2026-12-20', 0);
        expect(ctx.calls.stroke).toBe(PREVIEW_LAYER_CONFIG.high.count);
        expect(ctx.calls.ellipse).toBe(Math.round(0.5 * PREVIEW_LAYER_CONFIG.mid.count));
        const clear = fakeContext();
        drawLayeredSky(/** @type {any} */ (clear), 160, 90, { low: 0.2, mid: 0, high: 0 }, '2026-12-20', 0);
        expect(clear.calls.stroke).toBeUndefined();
        expect(clear.calls.ellipse).toBeUndefined();
    });
});
