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
import { getNativeRuntime } from '../native/native-runtime.js';
import { CloudVolume } from '../effects/clouds/cloud-volume.js';
import { isSoftwareRasterizer } from '../webgpu/RendererFactory.js';

/**
 * Create the renderer, the native kernel runtime, the lights, and every scene
 * object, and add them to the scene.
 * @returns {Promise<{scene3d: any, clock: any, isWebGPU: boolean, quality: string}>}
 *     `scene3d` is the bag the animation loop, renderer recovery and quality tiers share.
 */
export async function createScene3d() {
    // Rendering — async because WebGPU path requires async init
    const { scene, camera, renderer, pipeline, clock, controls, isWebGPU } = await setupRendering();

    // JS kernels are the source of truth (#152). The WASM experiment lives under
    // bench/ and is not importable from the app.
    const nativeRuntime = getNativeRuntime();
    window.__NATIVE_BACKEND__ = nativeRuntime.backend;
    window.__NATIVE_BACKENDS__ = nativeRuntime.backends;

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
    // `isWebGPU` is true only when the renderer is a WebGPURenderer.
    const weatherEffects = await setupWeatherEffects(
        scene,
        sundial,
        camera,
        isWebGPU,
        /** @type {import('three/webgpu').WebGPURenderer} */ (renderer)
    );
    if (isWebGPU) {
        await initMoonWebGPU(moonGroup);
    }
    const ground = setupGround(isWebGPU);
    const groundEffects = await setupGroundEffects(scene, ground, sundial, camera, renderer, isWebGPU);
    addToScene(scene, { sky, sundial, moonGroup, ground });

    // Volumetric clouds (#194): medium/high tiers on real GPUs; billboards otherwise.
    const gpuTimer = new GpuFrameTimer(renderer, isWebGPU);
    const clouds = new CloudVolume({
        renderer,
        camera,
        isWebGPU,
        sunLight,
        moonLight,
        ambientLight,
        sky,
        quality,
        software: isSoftwareRasterizer(renderer),
        controls,
        timer: gpuTimer
    });
    gpuTimer.registerScope('clouds', (ms) => clouds.recordGpuTime(ms));
    weatherEffects.setCloudVolume(clouds);
    try {
        await pipeline.setClouds(clouds);
    } catch (error) {
        console.warn('[clouds] volumetric pass unavailable; keeping billboard clouds:', error);
        clouds.backendError = String(/** @type {any} */ (error)?.message ?? error);
    }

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
        clouds,
        gpuTimer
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
