import { GpuFrameTimer } from '../webgpu/GpuFrameTimer.js';
import Stats from 'three/addons/libs/stats.module.js';

import { setupRendering, getQualityTier } from '../rendering.js';
import { setupLights } from '../lights.js';
import {
    setupSky,
    setupSundial,
    setupMoon,
    setupWeatherEffects,
    setupGround,
    setupGroundEffects,
    addToScene
} from '../scene-objects.js';
import { initMoonWebGPU } from '../moonPhase.js';
import { AtmosphereController } from '../atmosphere.js';
import { getRequestedNativeKernels, initializeNativeRuntime } from '../native/native-runtime.js';

/**
 * Create the renderer, the native kernel runtime, the lights, and every scene
 * object, and add them to the scene.
 * @returns {Promise<{scene3d: any, clock: any, isWebGPU: boolean, quality: string}>}
 *     `scene3d` is the bag the animation loop, renderer recovery and quality tiers share.
 */
export async function createScene3d() {
    // Rendering — async because WebGPU path requires async init
    const { scene, camera, renderer, pipeline, clock, controls, isWebGPU } = await setupRendering();

    // Experimental SIMD kernels are opt-in until the benchmark clears the 2x gate.
    // A failed import/instantiation leaves the JS paths active.
    const nativeRuntime = await initializeNativeRuntime({ kernels: getRequestedNativeKernels(window.location.search) });
    window.__NATIVE_BACKEND__ = nativeRuntime.backend;
    window.__NATIVE_BACKENDS__ = nativeRuntime.backends;
    if (new URLSearchParams(window.location.search).get('nativeBenchmark') === '1') {
        const { runBrowserNativeBenchmarks } = await import('../native/browser-benchmark.js');
        window.runNativeBenchmarks = runBrowserNativeBenchmarks;
    }

    // Expose WebGPU status for debug / material factories
    window.__IS_WEBGPU__ = isWebGPU;

    // Lighting
    const quality = getQualityTier();
    const { ambientLight, sunLight, moonLight } = setupLights(scene, quality);

    // Scene Objects
    const sky = await setupSky(isWebGPU);
    // Physically based atmosphere on medium/high; low keeps the analytic sky.
    const atmosphere = new AtmosphereController(sky, renderer, { isWebGPU });
    try {
        await atmosphere.setQuality(quality);
    } catch (error) {
        console.warn('Atmosphere LUTs unavailable; keeping the analytic sky:', error);
        await atmosphere.setQuality('low');
    }
    const sundial = setupSundial();
    const { moonGroup } = setupMoon();
    const weatherEffects = await setupWeatherEffects(scene, sundial, camera, isWebGPU, renderer);
    if (isWebGPU) {
        await initMoonWebGPU(moonGroup);
    }
    const ground = setupGround(isWebGPU);
    const groundEffects = await setupGroundEffects(scene, ground, sundial, camera, renderer, isWebGPU);
    addToScene(scene, { sky, sundial, moonGroup, ground });

    const scene3d = {
        scene,
        camera,
        renderer,
        pipeline,
        sky,
        atmosphere,
        sundial,
        moonGroup,
        weatherEffects,
        ground,
        groundEffects,
        sunLight,
        moonLight,
        ambientLight,
        controls,
        gpuTimer: new GpuFrameTimer(renderer, isWebGPU)
    };
    return { scene3d, clock, isWebGPU, quality };
}

/**
 * The FPS panel and quality-tier badge, hidden until the backtick key toggles them.
 * @param {string} quality
 * @returns {Stats}
 */
export function setupStats(quality) {
    const stats = new Stats();
    stats.dom.style.display = 'none';
    if (document.body) {
        document.body.appendChild(stats.dom);
    }

    const qualityLabel = document.createElement('div');
    qualityLabel.id = 'quality-stats-badge';
    Object.assign(qualityLabel.style, {
        position: 'absolute',
        left: '80px',
        top: '0px',
        background: 'rgba(0, 0, 0, 0.7)',
        color: '#00ffcc',
        fontFamily: 'monospace',
        fontSize: '9px',
        padding: '4px 8px',
        borderRadius: '3px',
        zIndex: '10001',
        display: 'none',
        pointerEvents: 'none'
    });
    qualityLabel.textContent = `TIER: ${quality.toUpperCase()}`;
    if (document.body) {
        document.body.appendChild(qualityLabel);
    }

    window.addEventListener('keydown', (e) => {
        if (e.key === '`') {
            const isHidden = stats.dom.style.display === 'none';
            stats.dom.style.display = isHidden ? 'block' : 'none';
            qualityLabel.style.display = isHidden ? 'block' : 'none';
        }
    });
    return stats;
}
