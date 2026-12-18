/**
 * The clock scene's render core, with no DOM: renderer, camera, lights, sky,
 * sundial, moon, ground, and the three zones of rain/snow plus splashes, driven
 * by the same astronomy, weather interpolation, and lighting formula the app
 * uses. It runs in two places:
 *
 * - inside `workers/render.worker.js` on a transferred `OffscreenCanvas`
 *   (`?offscreen=1`), so main-thread work cannot delay a frame;
 * - inline on the page (`?offscreen=1&inline=1`), the identical scene on the
 *   main thread, as the measurement baseline.
 *
 * The page never sends per-frame messages: it sends the clock (a simulation
 * instant anchored to a wall-clock instant plus a rate), the observer, and the
 * weather payload when they change, and the scene advances itself.
 *
 * Prototype scope (#193): no post-processing, clouds, star field, or ground
 * effects. Those still assume a `document`.
 */
import * as THREE from 'three';
import { DEFAULT_OPTIONS } from '../webgpu/RendererFactory.js';
import { GpuFrameTimer, quantile } from '../webgpu/GpuFrameTimer.js';
import { SCENE_LAYOUT } from '../scene-layout.js';
import { setupLights } from '../lights.js';
import { createSundial } from '../sundial.js';
import { createMoon, initMoonWebGPU, updateMoonVisuals } from '../moonPhase.js';
import { createGround } from '../ground.js';
import { AstronomyService } from '../astronomy.js';
import { getActiveWeatherData } from '../weather-simulation.js';
import { updateWeatherLighting } from '../weatherLighting.js';
import { createSkyMaterial, createSkyMaterialWebGPU } from '../webgpu/materials/SkyMaterial.js';
import { RainSystem } from '../effects/rain-system.js';
import { SnowSystem } from '../effects/snow-system.js';
import { SplashSystem } from '../effects/splash-system.js';
import { getPrecipitationParticleBudget } from '../effects/weather-effects.js';

export const RENDER_SCENE_CONFIG = Object.freeze({
    /** Frames kept for the frame-interval statistics. */
    intervalWindow: 240,
    /** Particle divisor per quality tier (as in `rendering.js#QUALITY_CONFIG`). */
    particleDivisor: /** @type {Record<string, number>} */ ({ low: 3, medium: 2, high: 1 }),
    /** New York, the app's own fallback observer. */
    fallbackLatitude: 40.7128,
    fallbackLongitude: -74.006
});

/**
 * Everything the page tells the scene. Partial updates merge.
 * @typedef {Object} RenderSceneState
 * @property {number} simulationMs   Simulation instant at `anchorWallMs`.
 * @property {number} anchorWallMs   `Date.now()` when `simulationMs` was true (shared by page and worker).
 * @property {number} rate           Simulated ms per wall ms (1 real time, 1440 time warp, 0 frozen).
 * @property {number|null} latitude
 * @property {number|null} longitude
 * @property {WeatherData|null} weatherData
 */

/**
 * @typedef {Object} RenderSceneOptions
 * @property {HTMLCanvasElement|OffscreenCanvas} canvas
 * @property {number} width   CSS pixels.
 * @property {number} height
 * @property {number} pixelRatio
 * @property {'webgl'|'webgpu'} backend
 * @property {'low'|'medium'|'high'} [quality]
 */

/**
 * @param {number[]} values
 */
function summarize(values) {
    return {
        frames: values.length,
        medianMs: quantile(values, 0.5),
        p90Ms: quantile(values, 0.9),
        p99Ms: quantile(values, 0.99),
        maxMs: values.length ? Math.max(...values) : null,
        // Frames that took longer than 1.5 vsyncs at 60 Hz: a visible hitch.
        longFrames: values.filter((v) => v > 25).length
    };
}

/**
 * @param {RenderSceneOptions} options
 */
export async function createRenderScene(options) {
    const { canvas, backend } = options;
    const quality = options.quality ?? 'low';
    const isWebGPU = backend === 'webgpu';
    const o = DEFAULT_OPTIONS;

    /** @type {any} WebGLRenderer or WebGPURenderer; both take an OffscreenCanvas. */
    let renderer;
    if (isWebGPU) {
        const { WebGPURenderer } = await import('three/webgpu');
        renderer = new WebGPURenderer({
            canvas: /** @type {HTMLCanvasElement} */ (canvas),
            antialias: o.antialias,
            alpha: o.alpha,
            logarithmicDepthBuffer: o.logarithmicDepthBuffer,
            trackTimestamp: true
        });
        await renderer.init();
    } else {
        renderer = new THREE.WebGLRenderer({
            canvas,
            antialias: o.antialias,
            alpha: o.alpha,
            stencil: o.stencil,
            logarithmicDepthBuffer: o.logarithmicDepthBuffer,
            powerPreference: o.powerPreference
        });
    }
    renderer.setClearColor(o.clearColor);
    renderer.outputColorSpace = o.outputColorSpace;
    renderer.toneMapping = o.toneMapping;
    renderer.toneMappingExposure = o.toneMappingExposure;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = o.shadowMapType;
    renderer.setPixelRatio(options.pixelRatio);
    // OffscreenCanvas has no style; never touch it.
    renderer.setSize(options.width, options.height, false);

    const scene = new THREE.Scene();
    scene.fog = new THREE.FogExp2(0xaaaaaa, 0.0001);
    const { camera: cam } = SCENE_LAYOUT;
    const camera = new THREE.PerspectiveCamera(cam.fov, options.width / options.height, cam.near, cam.far);
    camera.position.set(cam.position.x, cam.position.y, cam.position.z);
    camera.lookAt(cam.lookAt.x, cam.lookAt.y, cam.lookAt.z);

    const { ambientLight, sunLight, moonLight } = setupLights(scene, quality);

    const skyMaterial = isWebGPU ? await createSkyMaterialWebGPU() : createSkyMaterial();
    const sky = /** @type {THREE.Mesh & {material: THREE.Material & {uniforms: Record<string, {value: any}>}}} */ (
        new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), skyMaterial)
    );
    sky.scale.setScalar(SCENE_LAYOUT.sky.scale);
    sky.renderOrder = -1;
    sky.frustumCulled = false;

    const sundial = createSundial();
    const moonGroup = createMoon();
    if (isWebGPU) await initMoonWebGPU(moonGroup);
    const ground = createGround(isWebGPU);
    scene.add(sky, sundial.group, moonGroup, ground.mesh);

    const precipRenderer = isWebGPU ? renderer : null;
    const divisor = RENDER_SCENE_CONFIG.particleDivisor[quality] ?? 1;
    const budget = getPrecipitationParticleBudget(quality, isWebGPU, divisor);
    const splash = new SplashSystem(scene, precipRenderer, isWebGPU ? 5000 : 1000);
    const zones = /** @type {const} */ (['past', 'current', 'future']);
    const rain = zones.map((z) => new RainSystem(scene, SCENE_LAYOUT.zones[z], budget.rain, precipRenderer));
    const snow = zones.map((z) => new SnowSystem(scene, SCENE_LAYOUT.zones[z], budget.snow, precipRenderer));
    rain[1].setSplashSystem(splash);
    await Promise.all([splash, ...rain, ...snow].map((s) => s.initWebGPU()));

    const astronomy = new AstronomyService();
    const gpuTimer = new GpuFrameTimer(renderer, isWebGPU);

    /** @type {RenderSceneState} */
    const state = {
        simulationMs: Date.now(),
        anchorWallMs: Date.now(),
        rate: 1,
        latitude: null,
        longitude: null,
        weatherData: null
    };
    /** @type {number[]} */
    const intervals = [];
    /** @type {number[]} */
    const cpuMs = [];
    let lastFrameAt = /** @type {number|null} */ (null);
    let lastWall = /** @type {number|null} */ (null);
    let frames = 0;

    /** @param {number} wallMs */
    const simulationAt = (wallMs) => new Date(state.simulationMs + (wallMs - state.anchorWallMs) * state.rate);

    /**
     * One frame: advance, light, step particles, render.
     * @param {number} now  This thread's `performance.now()` (rAF timestamp).
     */
    function frame(now) {
        if (lastFrameAt !== null) {
            intervals.push(now - lastFrameAt);
            if (intervals.length > RENDER_SCENE_CONFIG.intervalWindow) intervals.shift();
        }
        lastFrameAt = now;
        const started = performance.now();
        const wall = Date.now();
        const delta = lastWall === null ? 1 / 60 : Math.min(0.1, (wall - lastWall) / 1000);
        lastWall = wall;
        frames++;

        const time = simulationAt(wall);
        const astro = astronomy.update(time, state.latitude, state.longitude, 20);
        sundial.update(time, astro);
        sunLight.position.copy(astro.sunPosition);
        moonGroup.position.copy(astro.moonPosition);
        moonGroup.lookAt(0, 0, 0);
        moonLight.position.copy(astro.moonPosition);
        updateMoonVisuals(moonGroup, astro.sunPosition, astro.moonlight, { lunar: astro.eclipse?.lunar ?? null });

        const active = state.weatherData ? getActiveWeatherData(time, state.weatherData) : null;
        if (active) {
            updateWeatherLighting(scene, sunLight, moonLight, ambientLight, sky, active, astro);
            const snaps = [active.past, active.current, active.forecast];
            snaps.forEach((snap, i) => {
                const wind = snap?.windSpeed ?? 0;
                const dir = snap?.windDirection ?? 0;
                const rainI = snap?.rainIntensity ?? Math.min(1, ((snap?.rain || 0) + (snap?.showers || 0)) / 5);
                const snowI = snap?.snowIntensity ?? Math.min(1, (snap?.snowfall || 0) / 3);
                rain[i].update(delta, wind, dir, rainI, null, null, null, ambientLight.color);
                snow[i].update(delta, wind, dir, snowI, ambientLight.color);
            });
            splash.update(ambientLight.color, delta);
        }

        gpuTimer.begin();
        renderer.render(scene, camera);
        gpuTimer.end();
        cpuMs.push(performance.now() - started);
        if (cpuMs.length > RENDER_SCENE_CONFIG.intervalWindow) cpuMs.shift();
    }

    return {
        renderer,
        scene,
        camera,
        isWebGPU,
        frame,
        /** @param {Partial<RenderSceneState>} patch */
        setState(patch) {
            Object.assign(state, patch);
        },
        /** @returns {Date} */
        getSimulationTime: () => simulationAt(Date.now()),
        /**
         * @param {number} width
         * @param {number} height
         * @param {number} pixelRatio
         */
        resize(width, height, pixelRatio) {
            camera.aspect = width / height;
            camera.updateProjectionMatrix();
            renderer.setPixelRatio(pixelRatio);
            renderer.setSize(width, height, false);
        },
        /** Frame cadence, per-frame CPU cost, and measured GPU time. */
        getFrameTiming() {
            return {
                frames,
                interval: summarize(intervals),
                cpu: summarize(cpuMs),
                gpu: gpuTimer.getStats()
            };
        },
        resetFrameTiming() {
            intervals.length = 0;
            cpuMs.length = 0;
            lastFrameAt = null;
            gpuTimer.reset();
        },
        getRendererInfo() {
            return {
                backend: isWebGPU ? 'webgpu' : 'webgl',
                quality,
                particles: {
                    rain: rain.reduce((n, s) => n + s.activeCount, 0),
                    snow: snow.reduce((n, s) => n + s.activeCount, 0)
                }
            };
        },
        dispose() {
            for (const s of [...rain, ...snow, splash]) s.dispose();
            renderer.dispose();
        }
    };
}

/** @typedef {Awaited<ReturnType<typeof createRenderScene>>} RenderScene */
