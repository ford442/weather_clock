/**
 * Post-processing pipeline abstraction.
 *
 * Hides the difference between WebGL (EffectComposer + UnrealBloomPass) and
 * WebGPU (TSL-based PostProcessing + bloom node).
 *
 * Usage:
 *   const pipeline = await createPostProcessingPipeline(renderer, scene, camera, isWebGPU);
 *   pipeline.render();
 *   pipeline.setSize(width, height);
 */

import * as THREE from 'three';

/**
 * The contract both backends implement, and the only surface callers may use.
 * Every member is present on every branch below — including the WebGPU
 * fallback returned when bloom setup throws — so call sites do not need to
 * feature-detect individual methods.
 *
 * @typedef {object} PostProcessingPipeline
 * @property {() => void} render Draw one frame (composited, or direct when bloom is off).
 * @property {(width: number, height: number) => void} setSize
 * @property {(pixelRatio: number) => void} setPixelRatio
 * @property {(options?: {enabled?: boolean, strength?: number, radius?: number, threshold?: number}) => void} setBloom
 * @property {(options?: {enabled?: boolean, intensity?: number}) => void} setHeatShimmer
 * @property {() => void} dispose
 */

/**
 * Build a post-processing pipeline appropriate for the active renderer.
 *
 * @param {THREE.WebGLRenderer|import('three/webgpu').WebGPURenderer} renderer
 * @param {THREE.Scene} scene
 * @param {THREE.Camera} camera
 * @param {boolean} isWebGPU
 * @param {{strength?: number, radius?: number, threshold?: number, disableBloom?: boolean, fxaa?: boolean}} [bloomOptions]
 *   `fxaa` runs FXAA as the last pass, for contexts created without MSAA; the chain then
 *   always renders through post-processing, bloom or not.
 * @returns {Promise<PostProcessingPipeline>}
 */
export async function createPostProcessingPipeline(renderer, scene, camera, isWebGPU, bloomOptions = {}) {
    const strength = bloomOptions.strength ?? 0.5;
    const radius = bloomOptions.radius ?? 0.4;
    const threshold = bloomOptions.threshold ?? 0.85;
    const disableBloom = bloomOptions.disableBloom ?? false;
    const useFxaa = bloomOptions.fxaa ?? false;

    if (isWebGPU) {
        try {
            const { PostProcessing } = await import('three/webgpu');
            const { pass, uniform, uv, vec2, sin, time, smoothstep, renderOutput } = await import('three/tsl');
            const { bloom } = await import('three/addons/tsl/display/BloomNode.js');
            const fxaa = useFxaa ? (await import('three/addons/tsl/display/FXAANode.js')).fxaa : null;

            // isWebGPU guarantees a WebGPURenderer; the public signature accepts either backend.
            const pp = new PostProcessing(/** @type {import('three/webgpu').WebGPURenderer} */ (renderer));
            const scenePass = pass(scene, camera);
            const scenePassColor = scenePass.getTextureNode('output');

            const shimmerEnabled = uniform(0);
            const shimmerIntensity = uniform(0);
            const groundMask = smoothstep(0.0, 0.4, uv().y.oneMinus());
            const shimmerOffset = sin(uv().x.mul(40.0).add(time.mul(3.0)))
                .mul(0.004)
                .mul(shimmerIntensity)
                .mul(shimmerEnabled)
                .mul(groundMask);
            const shimmeredUv = uv().add(vec2(shimmerOffset, 0));
            const shimmeredScenePassColor = scenePassColor.uv(shimmeredUv);

            const bloomPass = bloom(scenePassColor, strength, radius, threshold);
            let bloomEnabled = !disableBloom;
            // FXAA wants display-referred input, so tone map + colour-convert
            // first and switch off the chain's own output transform.
            const finish = (/** @type {any} */ node) => (fxaa ? fxaa(renderOutput(node)) : node);
            const withBloom = finish(shimmeredScenePassColor.add(bloomPass));
            const withoutBloom = fxaa ? finish(shimmeredScenePassColor) : null;
            if (fxaa) pp.outputColorTransform = false;
            const selectOutput = () => {
                pp.outputNode = bloomEnabled || !withoutBloom ? withBloom : withoutBloom;
                pp.needsUpdate = true;
            };
            selectOutput();

            return {
                render: () => (bloomEnabled || fxaa ? pp.render() : renderer.render(scene, camera)),
                setSize: (w, h) => {
                    renderer.setSize(w, h);
                    pp.needsUpdate = true;
                },
                setPixelRatio: () => {
                    pp.needsUpdate = true;
                },
                setBloom: (options = {}) => {
                    const next = options.enabled ?? bloomEnabled;
                    if (next !== bloomEnabled) {
                        bloomEnabled = next;
                        if (fxaa) selectOutput();
                    }
                    if (options.strength != null) bloomPass.strength.value = options.strength;
                    if (options.radius != null) bloomPass.radius.value = options.radius;
                    if (options.threshold != null) bloomPass.threshold.value = options.threshold;
                },
                setHeatShimmer: (options = {}) => {
                    if (options.enabled != null) shimmerEnabled.value = options.enabled ? 1 : 0;
                    if (options.intensity != null) shimmerIntensity.value = options.intensity;
                },
                dispose: () => {
                    pp.dispose();
                }
            };
        } catch (err) {
            console.warn('[PostProcessingPipeline] WebGPU bloom setup failed, using direct render:', err);
            return {
                render: () => renderer.render(scene, camera),
                setSize: (w, h) => renderer.setSize(w, h),
                setPixelRatio: () => {},
                setBloom: () => {},
                setHeatShimmer: () => {},
                dispose: () => {}
            };
        }
    }

    // WebGL path — EffectComposer + UnrealBloomPass + heat-shimmer ShaderPass
    const { EffectComposer } = await import('three/addons/postprocessing/EffectComposer.js');
    const { RenderPass } = await import('three/addons/postprocessing/RenderPass.js');
    const { ShaderPass } = await import('three/addons/postprocessing/ShaderPass.js');
    const { UnrealBloomPass } = await import('three/addons/postprocessing/UnrealBloomPass.js');

    // !isWebGPU guarantees a WebGLRenderer; the public signature accepts either backend.
    const composer = new EffectComposer(/** @type {THREE.WebGLRenderer} */ (renderer));
    composer.addPass(new RenderPass(scene, camera));

    const bloomPass = new UnrealBloomPass(new THREE.Vector2(window.innerWidth, window.innerHeight), 1.5, 0.4, 0.85);
    bloomPass.threshold = threshold;
    bloomPass.strength = strength;
    bloomPass.radius = radius;
    composer.addPass(bloomPass);
    let bloomEnabled = !disableBloom;

    const heatShimmerShader = {
        uniforms: {
            tDiffuse: { value: null },
            uTime: { value: 0 },
            uEnabled: { value: 0 },
            uIntensity: { value: 0 }
        },
        vertexShader: `
            varying vec2 vUv;
            void main() {
                vUv = uv;
                gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 );
            }
        `,
        fragmentShader: `
            uniform sampler2D tDiffuse;
            uniform float uTime;
            uniform float uEnabled;
            uniform float uIntensity;
            varying vec2 vUv;
            void main() {
                float groundMask = smoothstep(0.0, 0.4, 1.0 - vUv.y);
                float offset = sin(vUv.x * 40.0 + uTime * 3.0) * 0.004 * uIntensity * uEnabled * groundMask;
                vec2 distortedUv = vUv + vec2(offset, 0.0);
                gl_FragColor = texture2D(tDiffuse, distortedUv);
            }
        `
    };
    const heatShimmerPass = new ShaderPass(heatShimmerShader);
    composer.addPass(heatShimmerPass);

    /** @type {any} */
    let fxaaPass = null;
    if (useFxaa) {
        const { FXAAShader } = await import('three/addons/shaders/FXAAShader.js');
        fxaaPass = new ShaderPass(FXAAShader);
        composer.addPass(fxaaPass);
    }
    const updateFxaaResolution = () => {
        if (!fxaaPass) return;
        const ratio = renderer.getPixelRatio();
        fxaaPass.material.uniforms.resolution.value.set(
            1 / (window.innerWidth * ratio),
            1 / (window.innerHeight * ratio)
        );
    };
    updateFxaaResolution();
    bloomPass.enabled = !disableBloom;

    let shimmerClockMs = 0;

    return {
        render: () => {
            shimmerClockMs = performance.now();
            heatShimmerPass.uniforms.uTime.value = shimmerClockMs * 0.001;
            return bloomEnabled || fxaaPass ? composer.render() : renderer.render(scene, camera);
        },
        setSize: (w, h) => {
            composer.setSize(w, h);
            updateFxaaResolution();
        },
        setPixelRatio: (pixelRatio) => {
            composer.setPixelRatio(pixelRatio);
            updateFxaaResolution();
        },
        setBloom: (options = {}) => {
            bloomEnabled = options.enabled ?? bloomEnabled;
            bloomPass.enabled = bloomEnabled;
            if (options.strength != null) bloomPass.strength = options.strength;
            if (options.radius != null) bloomPass.radius = options.radius;
            if (options.threshold != null) bloomPass.threshold = options.threshold;
        },
        setHeatShimmer: (options = {}) => {
            if (options.enabled != null) heatShimmerPass.uniforms.uEnabled.value = options.enabled ? 1 : 0;
            if (options.intensity != null) heatShimmerPass.uniforms.uIntensity.value = options.intensity;
        },
        dispose: () => {
            composer.dispose();
        }
    };
}
