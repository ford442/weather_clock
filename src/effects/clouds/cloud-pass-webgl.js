/**
 * The volumetric clouds on WebGL (#194): an EffectComposer pass between the
 * scene render and bloom. Lazy (`clouds` chunk): only a tier that runs the
 * volume ever loads it.
 *
 * Per frame: march at `CloudVolume.renderScale` (½ or ¼ resolution) with a
 * blue-noise start offset that rotates by the golden ratio every frame,
 * resolve it into a ping-ponged history (reprojected, neighbourhood-clamped),
 * then composite the history over the scene at full resolution. The march
 * reads the scene's logarithmic depth so it stops at geometry.
 */

import * as THREE from 'three';
import { FullScreenQuad, Pass } from 'three/addons/postprocessing/Pass.js';
import {
    FULLSCREEN_VERTEX,
    buildCloudCompositeFragment,
    buildCloudMarchFragment,
    buildCloudResolveFragment
} from './cloud-shaders-glsl.js';
import { CLOUD_VOLUME_CONFIG } from './cloud-volume.js';

/** @typedef {import('./cloud-volume.js').CloudVolume} CloudVolume */

/**
 * @param {number} width
 * @param {number} height
 */
function cloudTarget(width, height) {
    const target = new THREE.WebGLRenderTarget(width, height, {
        type: THREE.HalfFloatType,
        format: THREE.RGBAFormat,
        minFilter: THREE.LinearFilter,
        magFilter: THREE.LinearFilter,
        depthBuffer: false,
        stencilBuffer: false,
        generateMipmaps: false
    });
    target.texture.name = 'CloudVolume';
    return target;
}

export class CloudVolumePass extends Pass {
    /**
     * @param {CloudVolume} volume
     * @param {THREE.PerspectiveCamera} camera
     */
    constructor(volume, camera) {
        super();
        this.volume = volume;
        this.camera = camera;
        this.needsSwap = true;
        this.fullWidth = 1;
        this.fullHeight = 1;
        this.marchTarget = cloudTarget(1, 1);
        this.history = [cloudTarget(1, 1), cloudTarget(1, 1)];
        this.historyIndex = 0;
        this.historyValid = false;
        this.prevViewProjection = new THREE.Matrix4();
        this._viewProjection = new THREE.Matrix4();
        this._builtVersion = -1;
        this._builtScale = -1;
        /** Uniforms shared by the three materials: the volume's plus the pass's own. */
        this.uniforms = {
            ...volume.uniforms,
            uDepth: { value: /** @type {THREE.Texture|null} */ (null) },
            uInvProjection: { value: new THREE.Matrix4() },
            uCameraWorld: { value: new THREE.Matrix4() },
            uCameraPos: { value: new THREE.Vector3() },
            uLogDepthBufFC: { value: 1 },
            uCurrent: { value: /** @type {THREE.Texture|null} */ (null) },
            uHistory: { value: /** @type {THREE.Texture|null} */ (null) },
            uTexel: { value: new THREE.Vector2(1, 1) },
            uBlend: { value: CLOUD_VOLUME_CONFIG.temporalBlend },
            uHistoryValid: { value: 0 },
            uPrevViewProjection: { value: new THREE.Matrix4() },
            tDiffuse: { value: /** @type {THREE.Texture|null} */ (null) },
            uClouds: { value: /** @type {THREE.Texture|null} */ (null) }
        };
        /** @type {THREE.ShaderMaterial|null} */
        this.marchMaterial = null;
        this.resolveMaterial = this._material(buildCloudResolveFragment());
        this.compositeMaterial = this._material(buildCloudCompositeFragment());
        this.quad = new FullScreenQuad();
    }

    /** @param {string} fragmentShader */
    _material(fragmentShader) {
        // No `glslVersion`: on WebGL 2 three compiles ES 3.00 with its own output
        // and `varying` defines, and the shaders use `texture()`/`texelFetch` directly.
        return new THREE.ShaderMaterial({
            uniforms: this.uniforms,
            vertexShader: FULLSCREEN_VERTEX,
            fragmentShader,
            depthTest: false,
            depthWrite: false,
            blending: THREE.NoBlending
        });
    }

    /** Rebuild the march for the current tier, and resize for the current scale. */
    _sync() {
        const volume = this.volume;
        const tier = volume.tier;
        if (tier && volume.version !== this._builtVersion) {
            this.marchMaterial?.dispose();
            this.marchMaterial = this._material(buildCloudMarchFragment(tier));
            this._builtVersion = volume.version;
        }
        const scale = volume.renderScale;
        if (scale !== this._builtScale) {
            this._builtScale = scale;
            this._resizeTargets();
        }
    }

    _resizeTargets() {
        const scale = this._builtScale > 0 ? this._builtScale : this.volume.renderScale;
        const w = Math.max(1, Math.floor(this.fullWidth * scale));
        const h = Math.max(1, Math.floor(this.fullHeight * scale));
        this.marchTarget.setSize(w, h);
        this.history[0].setSize(w, h);
        this.history[1].setSize(w, h);
        this.uniforms.uTexel.value.set(1 / w, 1 / h);
        this.historyValid = false;
    }

    /**
     * @param {number} width  Drawing-buffer pixels (the composer applies the pixel ratio).
     * @param {number} height
     */
    setSize(width, height) {
        this.fullWidth = width;
        this.fullHeight = height;
        this._resizeTargets();
    }

    /**
     * @param {THREE.WebGLRenderer} renderer
     * @param {THREE.WebGLRenderTarget} writeBuffer
     * @param {THREE.WebGLRenderTarget} readBuffer
     */
    render(renderer, writeBuffer, readBuffer) {
        this._sync();
        const u = this.uniforms;
        const camera = this.camera;
        u.uDepth.value = readBuffer.depthTexture;
        u.uInvProjection.value.copy(camera.projectionMatrixInverse);
        u.uCameraWorld.value.copy(camera.matrixWorld);
        u.uCameraPos.value.setFromMatrixPosition(camera.matrixWorld);
        u.uLogDepthBufFC.value = Math.log2(camera.far + 1);

        const timer = this.volume.timer;
        const timing = timer?.beginScope?.('clouds') ?? false;

        if (this.marchMaterial && readBuffer.depthTexture) {
            this.quad.material = this.marchMaterial;
            renderer.setRenderTarget(this.marchTarget);
            this.quad.render(renderer);

            const read = this.history[this.historyIndex];
            const write = this.history[1 - this.historyIndex];
            u.uCurrent.value = this.marchTarget.texture;
            u.uHistory.value = read.texture;
            u.uHistoryValid.value = this.historyValid ? 1 : 0;
            u.uPrevViewProjection.value.copy(this.prevViewProjection);
            this.quad.material = this.resolveMaterial;
            renderer.setRenderTarget(write);
            this.quad.render(renderer);
            this.historyIndex = 1 - this.historyIndex;
            this.historyValid = true;
        }

        u.tDiffuse.value = readBuffer.texture;
        u.uClouds.value = this.history[this.historyIndex].texture;
        this.quad.material = this.compositeMaterial;
        renderer.setRenderTarget(this.renderToScreen ? null : writeBuffer);
        this.quad.render(renderer);

        if (timing) timer?.endScope?.('clouds');

        this.prevViewProjection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    }

    /** Forget the history (camera cut, mode switch). */
    resetHistory() {
        this.historyValid = false;
    }

    dispose() {
        this.marchMaterial?.dispose();
        this.resolveMaterial.dispose();
        this.compositeMaterial.dispose();
        this.marchTarget.dispose();
        this.history[0].dispose();
        this.history[1].dispose();
        this.quad.dispose();
    }
}
