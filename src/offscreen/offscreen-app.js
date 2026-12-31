/**
 * `?offscreen=1`: the page half of the render-worker prototype (#193).
 *
 * The canvas is handed to `workers/render.worker.js` with
 * `transferControlToOffscreen()`; the worker renders `render-scene.js` on its
 * own `requestAnimationFrame`. The page keeps the DOM (time display, weather
 * fetch) and tells the worker only what changed: the clock, the observer, the
 * weather payload. `window.aetherDebug` becomes a proxy whose renderer calls
 * are async round trips to the worker.
 *
 * Flags (all opt-in, measurement only):
 * - `inline=1`   run the same render scene on the main thread (baseline);
 * - `jank=<ms>`  busy-wait this long in every main-thread frame, standing in
 *                for heavy DOM / UI work.
 *
 * Prototype scope: clock mode only, no post-processing, clouds, star field,
 * timeline/forecast modes, capture, or quality switching.
 */
import { createRenderScene } from './render-scene.js';
import { RpcClient } from '../workers/rpc.js';
import { WeatherService } from '../weather.js';
import { updateTimeDisplay } from '../ui/time-display.js';
import { generateDebugTimeline, createDebugWeatherData } from '../debug.js';
import { quantile } from '../webgpu/GpuFrameTimer.js';

/** @returns {'webgl'|'webgpu'} */
function pickBackend() {
    const params = new URLSearchParams(window.location.search);
    if (params.get('forceWebGL') === '1') return 'webgl';
    return 'gpu' in navigator ? 'webgpu' : 'webgl';
}

/**
 * A full-window canvas in `#canvas-container`.
 * @returns {HTMLCanvasElement}
 */
function createCanvas() {
    const container = document.getElementById('canvas-container') ?? document.body;
    const canvas = document.createElement('canvas');
    canvas.className = 'offscreen-render-canvas';
    Object.assign(canvas.style, { width: '100%', height: '100%', display: 'block' });
    container.appendChild(canvas);
    return canvas;
}

function viewport() {
    return {
        width: window.innerWidth,
        height: window.innerHeight,
        pixelRatio: Math.min(window.devicePixelRatio || 1, 2)
    };
}

/**
 * The renderer, wherever it runs: the same calls, answered by the worker or inline.
 * @typedef {{
 *   mode: 'worker'|'inline',
 *   backend: 'webgl'|'webgpu',
 *   setState: (patch: Partial<import('./render-scene.js').RenderSceneState>) => void,
 *   resize: (size: {width: number, height: number, pixelRatio: number}) => void,
 *   call: (kind: 'frameTiming'|'resetFrameTiming'|'rendererInfo') => Promise<any>
 * }} RenderHost
 */

/**
 * @param {'webgl'|'webgpu'} backend
 * @returns {Promise<RenderHost>}
 */
async function startWorkerHost(backend) {
    const canvas = createCanvas();
    const offscreen = canvas.transferControlToOffscreen();
    const { default: RenderWorker } = await import('../workers/render.worker.js?worker');
    const rpc = new RpcClient(/** @type {Worker} */ (new RenderWorker()));
    try {
        await rpc.call('init', { canvas: offscreen, ...viewport(), backend, quality: 'low' }, [offscreen]);
    } catch (error) {
        rpc.terminate();
        canvas.remove();
        throw error;
    }
    return {
        mode: 'worker',
        backend,
        setState: (patch) => void rpc.call('state', patch),
        resize: (size) => void rpc.call('resize', size),
        call: (kind) => rpc.call(kind)
    };
}

/**
 * @param {'webgl'|'webgpu'} backend
 * @returns {Promise<RenderHost>}
 */
async function startInlineHost(backend) {
    const canvas = createCanvas();
    const scene = await createRenderScene({ canvas, ...viewport(), backend, quality: 'low' }).catch((error) => {
        canvas.remove();
        throw error;
    });
    /** @param {number} now */
    const loop = (now) => {
        scene.frame(now);
        requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
    return {
        mode: 'inline',
        backend,
        setState: (patch) => scene.setState(patch),
        resize: ({ width, height, pixelRatio }) => scene.resize(width, height, pixelRatio),
        call: async (kind) => {
            if (kind === 'frameTiming') return scene.getFrameTiming();
            if (kind === 'resetFrameTiming') return scene.resetFrameTiming();
            return scene.getRendererInfo();
        }
    };
}

/**
 * @param {AppState} state
 */
export async function bootstrapOffscreen(state) {
    const params = new URLSearchParams(window.location.search);
    const inline = params.get('inline') === '1';
    const jankMs = Math.max(0, Number(params.get('jank')) || 0);
    const start = inline ? startInlineHost : startWorkerHost;
    let backend = pickBackend();
    /** @type {RenderHost} */
    let host;
    try {
        host = await start(backend);
    } catch (error) {
        if (backend !== 'webgpu') throw error;
        console.warn('[offscreen] WebGPU unavailable in the render scene, using WebGL:', error);
        backend = 'webgl';
        host = await start(backend);
    }
    console.log(`[offscreen] rendering in ${host.mode} on ${host.backend}`);
    document.body.dataset.offscreen = host.mode;

    // Clock: the page owns the simulation instant; the scene extrapolates it.
    let anchor = { simulationMs: state.simulationTime.getTime(), anchorWallMs: Date.now() };
    const rate = () => (state.isTimeFrozen ? 0 : state.isTimeWarping ? 1440 : 1);
    const now = () => new Date(anchor.simulationMs + (Date.now() - anchor.anchorWallMs) * rate());
    const pushClock = () => {
        anchor = { simulationMs: state.simulationTime.getTime(), anchorWallMs: Date.now() };
        host.setState({ ...anchor, rate: rate() });
    };
    pushClock();

    const weatherService = new WeatherService();
    /** @param {WeatherData|null} data */
    const setWeather = (data) => {
        state.weatherData = data;
        host.setState({ weatherData: data });
    };

    window.addEventListener('resize', () => host.resize(viewport()));

    // Main-thread frames: the DOM clock, plus the synthetic load when asked.
    /** @type {number[]} */
    const mainIntervals = [];
    let lastMain = /** @type {number|null} */ (null);
    /** @param {number} t */
    const mainLoop = (t) => {
        if (lastMain !== null) {
            mainIntervals.push(t - lastMain);
            if (mainIntervals.length > 240) mainIntervals.shift();
        }
        lastMain = t;
        state.simulationTime = now();
        updateTimeDisplay(state.simulationTime, state.isTimeWarping);
        if (jankMs) {
            const until = performance.now() + jankMs;
            while (performance.now() < until) {
                // Busy: stands in for layout, style, and app logic.
            }
        }
        requestAnimationFrame(mainLoop);
    };
    requestAnimationFrame(mainLoop);

    window.setDebugTime = (/** @type {number} */ hour) => {
        state.simulationTime = now();
        state.simulationTime.setHours(Math.floor(hour), Math.round((hour % 1) * 60), 0, 0);
        state.isTimeFrozen = true;
        pushClock();
    };
    window.setDebugWeather = (/** @type {number} */ code) => {
        state.isDebugMode = true;
        const timeline = generateDebugTimeline(state.simulationTime, code);
        setWeather(/** @type {WeatherData} */ (createDebugWeatherData(state.simulationTime, code, timeline)));
    };
    // The proxy: renderer state lives in the worker, so those calls are async.
    window.aetherDebug = /** @type {any} */ ({
        offscreen: { mode: host.mode, backend: host.backend, jankMs },
        getSimulationTime: () => now(),
        getWeatherData: () => state.weatherData,
        getRendererInfo: () => host.call('rendererInfo'),
        getFrameTiming: () => host.call('frameTiming'),
        resetFrameTiming: () => {
            mainIntervals.length = 0;
            lastMain = null;
            return host.call('resetFrameTiming');
        },
        getMainThreadTiming: () => ({
            frames: mainIntervals.length,
            medianMs: quantile(mainIntervals, 0.5),
            p90Ms: quantile(mainIntervals, 0.9)
        })
    });

    try {
        await weatherService.getLocation();
        host.setState({ latitude: weatherService.latitude ?? null, longitude: weatherService.longitude ?? null });
        if (!state.isDebugMode) setWeather(await weatherService.fetchWeather());
    } catch (error) {
        console.warn('[offscreen] weather unavailable; use setDebugWeather():', error);
    }
}
