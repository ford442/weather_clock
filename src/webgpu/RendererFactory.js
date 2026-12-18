/**
 * Renderer factory — creates the best-available renderer for the current browser.
 *
 * - Tries WebGPU first (via three/webgpu → WebGPURenderer) after inspecting
 *   adapter features/limits.
 * - Falls back to native WebGLRenderer if WebGPU is unavailable, the adapter
 *   cannot host compute particles, or init fails.
 *
 * IMPORTANT: WebGPURenderer requires `await renderer.init()` before first use.
 * Also, WebGPURenderer in WebGL fallback mode is significantly slower than
 * native WebGLRenderer, so we always fall back to native WebGLRenderer.
 */

import * as THREE from 'three';
import { inspectWebGPUAdapter, GPU_PARTICLE_REQUIRED_LIMITS } from './WebGPUCapabilities.js';
import { SCENE_LAYOUT } from '../scene-layout.js';

/**
 * Every GPU-context flag we pass, documented in one place so photo capture
 * and celestial-sky work do not "fix" them independently.
 *
 * - `preserveDrawingBuffer` stays false: `src/capture/photo.js` captures via
 *   same-task `canvas.toBlob()` and does not need a preserved buffer.
 * - `failIfMajorPerformanceCaveat` is true on the first WebGL attempt so
 *   SwiftShader / software GL does not silently look like a discrete GPU.
 *   Production then retries without the flag and reports `softwareRenderer`.
 *   `?test=1` skips the caveat so Playwright's SwiftShader baselines stay on
 *   the quality tier they were captured with.
 * - `premultipliedAlpha` / `depth` are explicit so WebGPU matches WebGL.
 * - `logarithmicDepthBuffer` follows `SCENE_LAYOUT.depth.mode` ('logarithmic'
 *   on both backends since the in-repo sky material replaced the Three.js `Sky`
 *   addon; that material never touches depth). Reverse-Z is not used: Three
 *   r181's `WebGPURenderer` has no `reversedDepthBuffer` option (only
 *   `WebGLRenderer` does, behind `EXT_clip_control`), so WebGPU runs log depth
 *   too. `reversedDepthBuffer` is reported as false for that reason. Camera
 *   far > sky scale > star sphere still holds.
 * - `outputColorSpace` is sRGB; Three r181 configures the WebGL drawing-buffer
 *   color space and the WebGPU `GPUCanvasContext` from this property.
 */
/**
 * @typedef {Object} RendererFactoryOptions
 * @property {boolean} antialias
 * @property {boolean} alpha
 * @property {boolean} premultipliedAlpha
 * @property {boolean} depth
 * @property {boolean} stencil
 * @property {boolean} preserveDrawingBuffer
 * @property {boolean} failIfMajorPerformanceCaveat
 * @property {boolean} logarithmicDepthBuffer
 * @property {'high-performance'|'low-power'|'default'} powerPreference
 * @property {number} clearColor
 * @property {import('three').ColorSpace} outputColorSpace
 * @property {import('three').ToneMapping} toneMapping
 * @property {number} toneMappingExposure
 * @property {import('three').ShadowMapType} shadowMapType
 * @property {number} [pixelRatioCap] The quality tier's render pixel-ratio cap; the AA policy keys on
 *     `min(devicePixelRatio, pixelRatioCap)`, the ratio the canvas is actually drawn at.
 */

export const DEFAULT_OPTIONS = Object.freeze(
    /** @type {RendererFactoryOptions} */ ({
        antialias: true,
        alpha: false,
        premultipliedAlpha: true,
        depth: true,
        stencil: false,
        preserveDrawingBuffer: false,
        failIfMajorPerformanceCaveat: true,
        logarithmicDepthBuffer: SCENE_LAYOUT.depth.mode !== 'linear',
        powerPreference: 'high-performance',
        clearColor: 0x000000,
        outputColorSpace: THREE.SRGBColorSpace,
        toneMapping: THREE.ACESFilmicToneMapping,
        toneMappingExposure: 0.5,
        shadowMapType: THREE.PCFSoftShadowMap
    })
);

/**
 * @typedef {Object} RendererInfo
 * @property {'webgpu'|'webgl'} backend
 * @property {'webgpu'|'webgl2'|null} [nodeBackend] Which backend the node renderer runs on: `'webgl2'` only under
 *     `?backend=webgl2-nodes` (WebGPURenderer with `forceWebGL`), `null` for the native WebGLRenderer.
 * @property {boolean} softwareRenderer
 * @property {boolean} logarithmicDepthBuffer
 * @property {boolean} reversedDepthBuffer
 * @property {'linear'|'logarithmic'} depthMode
 * @property {boolean} preserveDrawingBuffer
 * @property {boolean} failIfMajorPerformanceCaveat
 * @property {boolean} premultipliedAlpha
 * @property {boolean} depth
 * @property {boolean} stencil
 * @property {boolean} alpha
 * @property {string|null} adapterName
 * @property {string[]|null} features
 * @property {Record<string, number>|null} limits
 * @property {Record<string, boolean|number|string|undefined>|null} contextAttributes
 * @property {ContextPolicy|null} [contextPolicy]
 */

/** @type {RendererInfo|null} */
let lastRendererInfo = null;

/** @type {(() => Record<string, unknown>)|null} */
let frameTimingSource = null;

/**
 * Register where `getRendererInfo().frameTiming` reads from (the animation
 * loop's GPU frame timer and quality governor).
 * @param {(() => Record<string, unknown>)|null} source
 */
export function setFrameTimingSource(source) {
    frameTimingSource = source;
}

/** @returns {(RendererInfo & {frameTiming: Record<string, unknown>|null})|null} */
export function getRendererInfo() {
    if (!lastRendererInfo) return null;
    return { ...lastRendererInfo, frameTiming: frameTimingSource?.() ?? null };
}

function isTestMode() {
    if (typeof window === 'undefined' || !window.location) return false;
    try {
        return new URLSearchParams(window.location.search).get('test') === '1';
    } catch {
        return false;
    }
}

/**
 * @param {THREE.WebGLRenderer} renderer
 * @returns {boolean}
 */
function detectSoftwareWebGL(renderer) {
    try {
        const gl = renderer.getContext();
        if (!gl) return false;
        const debugInfo = gl.getExtension?.('WEBGL_debug_renderer_info');
        const rendererName = debugInfo
            ? String(gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL) || '')
            : String(gl.getParameter(gl.RENDERER) || '');
        return /swiftshader|llvmpipe|softpipe|microsoft basic render|cpu rasterizer|software/i.test(rendererName);
    } catch {
        return false;
    }
}

/**
 * Is this renderer rasterising in software (SwiftShader, llvmpipe, …)? Unlike
 * `softwareRenderer` in the factory's result, this also answers under
 * `?test=1`, where the factory keeps the requested tier so the baselines stay
 * comparable: features too slow for a CPU rasteriser (the volumetric clouds)
 * ask here so the SwiftShader baselines keep their cheap fallback.
 * @param {any} renderer
 * @returns {boolean}
 */
export function isSoftwareRasterizer(renderer) {
    if (lastRendererInfo?.softwareRenderer) return true;
    if (renderer?.isWebGPURenderer) {
        return /swiftshader|llvmpipe|softpipe|software|cpu/i.test(String(lastRendererInfo?.adapterName ?? ''));
    }
    return detectSoftwareWebGL(renderer);
}

/**
 * Probe, on a throwaway canvas, whether the browser will hand out a WebGL context under
 * `failIfMajorPerformanceCaveat: true` (i.e. hardware-backed). Lets us skip constructing a
 * `THREE.WebGLRenderer` that is doomed to fail: when `getContext` returns null three keeps
 * building and dies on an uninitialised internal with a misleading `TypeError`.
 *
 * Returns `true` when it cannot tell (no DOM), so the constructor's own try/catch still applies.
 * @returns {boolean}
 */
function canCreateHardwareWebGLContext() {
    if (typeof document === 'undefined' || typeof document.createElement !== 'function') return true;
    try {
        const probe = document.createElement('canvas');
        if (typeof probe.getContext !== 'function') return true;
        const attrs = { failIfMajorPerformanceCaveat: true };
        const gl = probe.getContext('webgl2', attrs) || probe.getContext('webgl', attrs);
        if (!gl) return false;
        /** @type {WEBGL_lose_context|null} */
        const lose = /** @type {any} */ (gl).getExtension?.('WEBGL_lose_context') ?? null;
        lose?.loseContext();
        return true;
    } catch {
        return true;
    }
}

/**
 * A fresh canvas for the retry, so nothing from the failed attempt (a context already bound
 * with different attributes) leaks into it. `undefined` lets three create its own.
 * @returns {HTMLCanvasElement|undefined}
 */
function freshCanvas() {
    if (typeof document === 'undefined' || typeof document.createElement !== 'function') return undefined;
    return document.createElement('canvas');
}

/**
 * @param {HTMLElement|null} container
 */
function showWebGLUnavailable(container) {
    if (!container || typeof document === 'undefined') return;
    const msg = document.createElement('div');
    msg.setAttribute('role', 'alert');
    msg.className = 'webgl-unavailable';
    msg.style.cssText =
        'position:absolute;inset:0;display:flex;align-items:center;justify-content:center;' +
        'padding:24px;text-align:center;color:#fff;font:16px system-ui,sans-serif;';
    msg.textContent = 'WebGL is unavailable in this browser, so the 3D weather clock cannot be shown.';
    container.appendChild(msg);
}

/**
 * @param {RendererFactoryOptions} options
 * @param {boolean} failIfMajorPerformanceCaveat
 */
function webglConstructorParams(options, failIfMajorPerformanceCaveat) {
    return {
        antialias: options.antialias,
        alpha: options.alpha,
        premultipliedAlpha: options.premultipliedAlpha,
        depth: options.depth,
        stencil: options.stencil,
        preserveDrawingBuffer: options.preserveDrawingBuffer,
        powerPreference: options.powerPreference,
        failIfMajorPerformanceCaveat,
        logarithmicDepthBuffer: options.logarithmicDepthBuffer
    };
}

/**
 * @param {THREE.WebGLRenderer|import('three/webgpu').WebGPURenderer} renderer
 * @param {RendererFactoryOptions} options
 */
function applySharedRendererState(renderer, options) {
    renderer.setClearColor(options.clearColor);
    renderer.outputColorSpace = options.outputColorSpace;
    renderer.toneMapping = options.toneMapping;
    renderer.toneMappingExposure = options.toneMappingExposure;
    renderer.setSize(window.innerWidth, window.innerHeight);
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = options.shadowMapType;
}

/**
 * @typedef {{
 *   powerPreference: 'high-performance'|'low-power',
 *   antialias: boolean,
 *   postAA: boolean,
 *   reason: string,
 *   aaOverride?: 'msaa'|'fxaa'|null
 * }} ContextPolicy
 */

export const CONTEXT_POLICY_CONFIG = Object.freeze({
    /** At or above this device pixel ratio, FXAA in the post chain replaces MSAA. */
    postAAMinDpr: 2,
    /** Never hold boot for the Battery API longer than this. */
    batteryTimeoutMs: 250
});

/**
 * Which context options this device should get. Pure, so it can be tested.
 *
 * - `powerPreference`: a kiosk (wall display, plugged in) asks for the
 *   high-performance GPU; a laptop or phone running on battery asks for
 *   low-power; anything else keeps high-performance.
 * - `antialias`: where the canvas is drawn at ≥ 2× (device DPR, capped by the
 *   quality tier's `pixelRatioCap`) the post chain runs FXAA on the final
 *   image, so MSAA on top would pay twice (multisampled targets are expensive
 *   at 3× DPR on mobile). Below that MSAA stays and FXAA is skipped. Measured
 *   on both backends (docs/WEBGPU_ARCHITECTURE.md, "Context options").
 *
 * `aa` (from `?aa=`) pins MSAA or FXAA regardless of DPR.
 *
 * @param {{devicePixelRatio?: number, pixelRatioCap?: number, kiosk?: boolean, discharging?: boolean|null, aa?: 'msaa'|'fxaa'|null}} device
 * @returns {ContextPolicy}
 */
export function resolveContextPolicy({
    devicePixelRatio = 1,
    pixelRatioCap = Infinity,
    kiosk = false,
    discharging = null,
    aa = null
} = {}) {
    const powerPreference = !kiosk && discharging === true ? 'low-power' : 'high-performance';
    // Key on the ratio the canvas is drawn at: a DPR-3 phone on a tier capped
    // at 1× has 1× pixels, which need MSAA, not FXAA.
    const renderRatio = Math.min(devicePixelRatio, pixelRatioCap);
    const postAA = aa ? aa === 'fxaa' : renderRatio >= CONTEXT_POLICY_CONFIG.postAAMinDpr;
    const reason = kiosk ? 'kiosk' : discharging === true ? 'battery' : discharging === false ? 'charging' : 'default';
    return { powerPreference, antialias: !postAA, postAA, reason, aaOverride: aa };
}

/**
 * `?aa=msaa|fxaa` pins the anti-aliasing choice, for measuring one against the
 * other at the same DPR (see docs/WEBGPU_ARCHITECTURE.md, "Context options").
 * @returns {'msaa'|'fxaa'|null}
 */
function readAntialiasOverride() {
    if (typeof window === 'undefined') return null;
    try {
        const aa = new URLSearchParams(window.location.search).get('aa');
        return aa === 'msaa' || aa === 'fxaa' ? aa : null;
    } catch {
        return null;
    }
}

/**
 * Is the page running as a kiosk? `?kiosk=1`, or launched fullscreen (the
 * installed PWA's `display: fullscreen`).
 * @returns {boolean}
 */
function isKioskLaunch() {
    if (typeof window === 'undefined') return false;
    try {
        if (new URLSearchParams(window.location.search).get('kiosk') === '1') return true;
        return !!window.matchMedia?.('(display-mode: fullscreen)').matches;
    } catch {
        return false;
    }
}

/**
 * Battery discharging? `null` when the Battery API is missing or slow.
 * @returns {Promise<boolean|null>}
 */
async function readBatteryDischarging() {
    const nav = /** @type {any} */ (typeof navigator !== 'undefined' ? navigator : null);
    if (typeof nav?.getBattery !== 'function') return null;
    try {
        const battery = await Promise.race([
            nav.getBattery(),
            new Promise((resolve) => setTimeout(() => resolve(null), CONTEXT_POLICY_CONFIG.batteryTimeoutMs))
        ]);
        return battery ? !battery.charging : null;
    } catch {
        return null;
    }
}

/** @type {ContextPolicy|null} */
let lastContextPolicy = null;

/** @returns {ContextPolicy|null} */
export function getContextPolicy() {
    return lastContextPolicy;
}

/**
 * Create a renderer and append its canvas to the given container.
 * @param {HTMLElement|null} canvasContainer
 * @param {Partial<RendererFactoryOptions>} [userOptions]
 * @returns {Promise<{renderer: THREE.WebGLRenderer|import('three/webgpu').WebGPURenderer, isWebGPU: boolean, softwareRenderer: boolean, info: RendererInfo}>}
 */
export async function createRenderer(canvasContainer, userOptions = {}) {
    const policy = resolveContextPolicy({
        devicePixelRatio: typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1,
        pixelRatioCap: userOptions.pixelRatioCap,
        kiosk: isKioskLaunch(),
        discharging: await readBatteryDischarging(),
        aa: readAntialiasOverride()
    });
    // Explicit options from the caller still win over the device policy.
    lastContextPolicy = {
        ...policy,
        powerPreference: /** @type {any} */ (userOptions.powerPreference ?? policy.powerPreference),
        antialias: userOptions.antialias ?? policy.antialias
    };
    const options = /** @type {RendererFactoryOptions} */ ({
        ...DEFAULT_OPTIONS,
        powerPreference: policy.powerPreference,
        antialias: policy.antialias,
        ...userOptions
    });
    const forceWebGL = hasForceWebGLParam() || consumeWebGLFallbackRequest();
    const testMode = isTestMode();

    if (!forceWebGL && hasNodeWebGL2Param()) {
        const nodeRenderer = await createNodeWebGL2Renderer(canvasContainer, options);
        if (nodeRenderer) return nodeRenderer;
    }

    /** @type {import('./WebGPUCapabilities.js').WebGPUAdapterInspection|null} */
    let inspection = null;
    if (!forceWebGL) {
        inspection = await inspectWebGPUAdapter();
        if (inspection.supported && !inspection.meetsParticleLimits) {
            console.warn(
                '[RendererFactory] WebGPU adapter rejected for GPU particles:',
                inspection.failedLimits,
                inspection.limits
            );
        } else if (inspection.supported) {
            console.log('[RendererFactory] WebGPU adapter', {
                info: inspection.info,
                features: inspection.features,
                limits: inspection.limits,
                requiredLimits: GPU_PARTICLE_REQUIRED_LIMITS
            });
        }
    }

    if (!forceWebGL && inspection?.supported && inspection.meetsParticleLimits) {
        try {
            const { WebGPURenderer } = await import('three/webgpu');
            // `premultipliedAlpha` is accepted by the renderer but missing from three's parameter typings.
            const renderer = new WebGPURenderer(
                /** @type {import('three/src/renderers/webgpu/WebGPURenderer.js').WebGPURendererParameters} */ ({
                    antialias: options.antialias,
                    alpha: options.alpha,
                    premultipliedAlpha: options.premultipliedAlpha,
                    depth: options.depth,
                    stencil: options.stencil,
                    preserveDrawingBuffer: options.preserveDrawingBuffer,
                    // 'default' is our own sentinel; three forwards it to the adapter request as-is.
                    powerPreference: /** @type {GPUPowerPreference|undefined} */ (options.powerPreference),
                    logarithmicDepthBuffer: options.logarithmicDepthBuffer,
                    requiredLimits: { ...GPU_PARTICLE_REQUIRED_LIMITS },
                    // Optional: three requests every feature the adapter has, and
                    // only times passes when 'timestamp-query' is among them.
                    trackTimestamp: true
                })
            );

            await renderer.init();

            applySharedRendererState(renderer, options);

            if (canvasContainer) {
                canvasContainer.appendChild(renderer.domElement);
            }

            lastRendererInfo = {
                contextPolicy: lastContextPolicy,
                backend: 'webgpu',
                nodeBackend: 'webgpu',
                softwareRenderer: false,
                logarithmicDepthBuffer: !!(renderer.logarithmicDepthBuffer ?? options.logarithmicDepthBuffer),
                reversedDepthBuffer: false,
                depthMode: SCENE_LAYOUT.depth.mode,
                preserveDrawingBuffer: false,
                failIfMajorPerformanceCaveat: false,
                premultipliedAlpha: !!options.premultipliedAlpha,
                depth: !!options.depth,
                stencil: !!options.stencil,
                alpha: !!options.alpha,
                adapterName: inspection.info?.description || inspection.info?.device || null,
                features: inspection.features,
                limits: inspection.limits,
                contextAttributes: {
                    antialias: !!options.antialias,
                    powerPreference: options.powerPreference,
                    outputColorSpace: String(options.outputColorSpace),
                    logarithmicDepthBuffer: !!options.logarithmicDepthBuffer
                }
            };

            console.log('[RendererFactory] Using WebGPU renderer');
            return { renderer, isWebGPU: true, softwareRenderer: false, info: lastRendererInfo };
        } catch (err) {
            console.warn('[RendererFactory] WebGPU init failed, falling back to WebGL:', err);
        }
    }

    // Only ask for a caveat-enforced context if the probe says one can exist; otherwise go
    // straight to the software path instead of letting three build a renderer that must fail.
    const tryCaveat = options.failIfMajorPerformanceCaveat && !testMode && canCreateHardwareWebGLContext();
    /** @type {THREE.WebGLRenderer} */
    let renderer;
    let usedCaveat = tryCaveat;
    let softwareRenderer = false;

    if (options.failIfMajorPerformanceCaveat && !testMode && !tryCaveat) {
        console.info('[RendererFactory] Hardware WebGL unavailable; using software WebGL');
        softwareRenderer = true;
    }

    try {
        renderer = new THREE.WebGLRenderer(webglConstructorParams(options, tryCaveat));
    } catch (err) {
        if (!tryCaveat) {
            showWebGLUnavailable(canvasContainer);
            throw new Error('WebGL unavailable: could not create a WebGL context', { cause: err });
        }
        console.info('[RendererFactory] Hardware WebGL unavailable; using software WebGL');
        try {
            renderer = new THREE.WebGLRenderer({
                ...webglConstructorParams(options, false),
                canvas: freshCanvas()
            });
        } catch (retryErr) {
            showWebGLUnavailable(canvasContainer);
            throw new Error('WebGL unavailable: could not create a WebGL context', { cause: retryErr });
        }
        usedCaveat = false;
        softwareRenderer = true;
    }

    if (!softwareRenderer && detectSoftwareWebGL(renderer) && !testMode) {
        softwareRenderer = true;
        console.warn('[RendererFactory] Software WebGL detected; session quality should drop to low.');
    }

    applySharedRendererState(renderer, options);

    if (canvasContainer) {
        canvasContainer.appendChild(renderer.domElement);
    }

    const gl = renderer.getContext?.();
    const contextAttributes = gl?.getContextAttributes?.() || null;

    /** @type {RendererInfo} */
    const webglInfo = {
        contextPolicy: lastContextPolicy,
        backend: 'webgl',
        nodeBackend: null,
        softwareRenderer,
        logarithmicDepthBuffer: !!(renderer.capabilities?.logarithmicDepthBuffer ?? options.logarithmicDepthBuffer),
        reversedDepthBuffer: !!renderer.capabilities?.reversedDepthBuffer,
        depthMode: SCENE_LAYOUT.depth.mode,
        preserveDrawingBuffer: false,
        failIfMajorPerformanceCaveat: usedCaveat,
        premultipliedAlpha: !!options.premultipliedAlpha,
        depth: !!options.depth,
        stencil: !!options.stencil,
        alpha: !!options.alpha,
        adapterName: null,
        features: null,
        limits: null,
        contextAttributes: contextAttributes
            ? {
                  alpha: contextAttributes.alpha,
                  depth: contextAttributes.depth,
                  stencil: contextAttributes.stencil,
                  antialias: contextAttributes.antialias,
                  premultipliedAlpha: contextAttributes.premultipliedAlpha,
                  preserveDrawingBuffer: contextAttributes.preserveDrawingBuffer,
                  failIfMajorPerformanceCaveat: contextAttributes.failIfMajorPerformanceCaveat,
                  powerPreference: contextAttributes.powerPreference
              }
            : null
    };

    lastRendererInfo = webglInfo;

    console.log('[RendererFactory] Using WebGL renderer', softwareRenderer ? '(software)' : '');
    return { renderer, isWebGPU: false, softwareRenderer, info: webglInfo };
}

/**
 * `?backend=webgl2-nodes`: run the node-material (TSL) path on
 * `WebGPURenderer`'s WebGL 2 backend (`forceWebGL: true`) instead of the native
 * `WebGLRenderer`. This is the "one renderer, TSL everywhere" candidate from
 * #193. It is opt-in only: the measurements in docs/WEBGPU_ARCHITECTURE.md
 * ("Single source of truth") are why it is not the default. Returns null on
 * failure so the caller falls through to the normal selection.
 *
 * @param {HTMLElement|null} canvasContainer
 * @param {RendererFactoryOptions} options
 * @returns {Promise<{renderer: import('three/webgpu').WebGPURenderer, isWebGPU: boolean, softwareRenderer: boolean, info: RendererInfo}|null>}
 */
async function createNodeWebGL2Renderer(canvasContainer, options) {
    try {
        const { WebGPURenderer } = await import('three/webgpu');
        const renderer = new WebGPURenderer({
            antialias: options.antialias,
            alpha: options.alpha,
            depth: options.depth,
            stencil: options.stencil,
            logarithmicDepthBuffer: options.logarithmicDepthBuffer,
            forceWebGL: true,
            trackTimestamp: true
        });
        await renderer.init();
        applySharedRendererState(renderer, options);
        if (canvasContainer) canvasContainer.appendChild(renderer.domElement);
        lastRendererInfo = {
            contextPolicy: lastContextPolicy,
            backend: 'webgpu',
            nodeBackend: 'webgl2',
            softwareRenderer: false,
            logarithmicDepthBuffer: !!options.logarithmicDepthBuffer,
            reversedDepthBuffer: false,
            depthMode: SCENE_LAYOUT.depth.mode,
            preserveDrawingBuffer: false,
            failIfMajorPerformanceCaveat: false,
            premultipliedAlpha: !!options.premultipliedAlpha,
            depth: !!options.depth,
            stencil: !!options.stencil,
            alpha: !!options.alpha,
            adapterName: null,
            features: null,
            limits: null,
            contextAttributes: { antialias: !!options.antialias, forceWebGL: true }
        };
        console.log('[RendererFactory] Using WebGPURenderer on its WebGL 2 backend (?backend=webgl2-nodes)');
        return { renderer, isWebGPU: true, softwareRenderer: false, info: lastRendererInfo };
    } catch (err) {
        console.warn('[RendererFactory] WebGL 2 node backend failed; using the normal selection:', err);
        return null;
    }
}

function hasNodeWebGL2Param() {
    if (typeof window === 'undefined' || !window.location) return false;
    try {
        return new URLSearchParams(window.location.search).get('backend') === 'webgl2-nodes';
    } catch {
        return false;
    }
}

const FORCE_WEBGL_ONCE_KEY = 'weatherclock_force_webgl_once';

/**
 * `?forceWebGL=1` pins the session to the native WebGL renderer.
 *
 * Unlike the one-shot sessionStorage request below, this is sticky for as long as
 * the parameter is in the URL, so the WebGL path can be compared side by side with
 * the default (WebGPU-first) path on the same machine.
 */
function hasForceWebGLParam() {
    if (typeof window === 'undefined' || !window.location) return false;
    try {
        return new URLSearchParams(window.location.search).get('forceWebGL') === '1';
    } catch (error) {
        console.warn('[RendererFactory] Could not read forceWebGL parameter:', error);
        return false;
    }
}

function consumeWebGLFallbackRequest() {
    if (typeof sessionStorage === 'undefined') return false;
    try {
        const requested = sessionStorage.getItem(FORCE_WEBGL_ONCE_KEY) === '1';
        if (requested) sessionStorage.removeItem(FORCE_WEBGL_ONCE_KEY);
        return requested;
    } catch (error) {
        console.warn('[RendererFactory] Could not read WebGL fallback request:', error);
        return false;
    }
}

/** Reload once with native WebGL after an unrecoverable WebGPU device loss. */
export function requestWebGLFallback() {
    sessionStorage.setItem(FORCE_WEBGL_ONCE_KEY, '1');
    window.location.reload();
}
