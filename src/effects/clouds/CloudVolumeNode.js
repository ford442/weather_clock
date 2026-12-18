/**
 * The volumetric clouds on WebGPU (#194): a TSL node between the scene pass and
 * bloom, the twin of `cloud-pass-webgl.js`. Lazy (`clouds-webgpu` chunk): only a
 * WebGPU tier that runs the volume loads it.
 *
 * The per-sample arithmetic comes from the kernels in
 * `webgpu/materials/cloud-kernels.js` through the TSL executor, the same
 * kernels the GLSL path is generated from and the unit tests run in JS. This
 * file only writes the loops, the early-outs, and the texture fetches.
 *
 * Per frame (`updateBefore`): march at `CloudVolume.renderScale` with a
 * blue-noise start offset rotating by the golden ratio, resolve into a
 * ping-ponged history (reprojected, neighbourhood-clamped), and hand the
 * resolved texture to `composite(uv)`, which the pipeline puts where the scene
 * colour used to be, so bloom, shimmer, and FXAA see the clouds.
 *
 * Every noise fetch inside the march uses an explicit LOD: WGSL forbids
 * implicit-derivative sampling in the non-uniform control flow an early-out
 * creates. The depth and blue-noise textures are unfilterable and load texels.
 */

import { HalfFloatType, LinearFilter, Matrix4, Vector2, Vector3 } from 'three';
import { NodeMaterial, QuadMesh, RenderTarget, RendererUtils, TempNode } from 'three/webgpu';
import * as TSL from 'three/tsl';
import { createTSLOps } from '../../webgpu/kernel-ops.js';
import {
    CLOUD_SHADING,
    aerialPerspectiveKernel,
    cirrusDensityKernel,
    cirrusEnergyKernel,
    distanceFadeKernel,
    integrateStepKernel,
    layerDensityKernel,
    layerIntervalKernel,
    layerShadowKernel,
    lightEnergyKernel,
    sampleScatteringKernel,
    shellCrossingKernel,
    shellHeightKernel,
    zoneCoordinateKernel,
    zoneWeightsKernel
} from '../../webgpu/materials/cloud-kernels.js';
import { CLOUD_FLOAT_UNIFORMS, CLOUD_VOLUME_CONFIG } from './cloud-volume.js';

/** @typedef {import('./cloud-volume.js').CloudVolume} CloudVolume */
/** @typedef {import('./cloud-volume.js').CloudVolumeTier} CloudVolumeTier */

// TSL helpers are dynamically typed by design (see kernel-ops.js); talk to them as `any`.
const T = /** @type {any} */ (TSL);
const { Fn, If, Loop, Break, float, vec2, vec3, vec4, uniform, uv, texture, texture3D, passTexture } = T;
const { screenCoordinate, normalize, dot, min, max, abs, fract, clamp, mix, step, exp2, NodeUpdateType } = T;

const _size = new Vector2();
/** Saved renderer state between the march and the chain (undefined until first saved). */
/** @type {any} */
let _rendererState;

function cloudTarget() {
    const target = new RenderTarget(1, 1, {
        type: HalfFloatType,
        minFilter: LinearFilter,
        magFilter: LinearFilter,
        depthBuffer: false,
        generateMipmaps: false
    });
    target.texture.name = 'CloudVolume';
    return target;
}

/**
 * @param {string} name
 */
function quadMaterial(name) {
    const material = new NodeMaterial();
    material.name = name;
    material.depthTest = false;
    material.depthWrite = false;
    return material;
}

export class CloudVolumeNode extends TempNode {
    static get type() {
        return 'CloudVolumeNode';
    }

    /**
     * @param {CloudVolume} volume
     * @param {import('three').PerspectiveCamera} camera
     * @param {any} scenePass  The scene's `PassNode`: its depth stops the march, its colour is composited.
     */
    constructor(volume, camera, scenePass) {
        super('vec4');
        this.volume = volume;
        this.camera = camera;
        this.scenePass = scenePass;
        this.updateBeforeType = NodeUpdateType.FRAME;
        /** @type {any} */
        this.depthNode = scenePass.getTextureNode('depth');
        /** @type {any} */
        this.colorNode = scenePass.getTextureNode('output');

        this.marchTarget = cloudTarget();
        this.history = [cloudTarget(), cloudTarget()];
        this.historyIndex = 0;
        this.historyValid = false;
        this.prevViewProjection = new Matrix4();
        this._viewProjection = new Matrix4();
        this._builtVersion = -1;
        this._builtScale = -1;
        this._width = 1;
        this._height = 1;

        /** Uniform nodes. Vectors share the volume's objects; floats are copied each frame. */
        /** @type {Record<string, any>} */
        const u = {};
        for (const [name, entry] of Object.entries(volume.uniforms)) {
            const value = /** @type {any} */ (entry).value;
            if (value && (value.isVector2 || value.isVector3)) u[name] = uniform(value);
        }
        for (const name of CLOUD_FLOAT_UNIFORMS) {
            u[name] = uniform(Number(/** @type {any} */ (volume.uniforms)[name].value) || 0);
        }
        u.invProjection = uniform(new Matrix4());
        u.cameraWorld = uniform(new Matrix4());
        u.cameraPos = uniform(new Vector3());
        u.near = uniform(0.1);
        u.logRatio = uniform(1);
        u.prevViewProjection = uniform(new Matrix4());
        u.historyValid = uniform(0);
        u.blend = uniform(CLOUD_VOLUME_CONFIG.temporalBlend);
        u.texel = uniform(new Vector2(1, 1));
        this.u = u;

        /** @type {any} */
        this.currentNode = texture(this.marchTarget.texture);
        /** @type {any} */
        this.historyNode = texture(this.history[1].texture);
        /** The resolved clouds; its value swaps to whichever history target was written last. */
        /** @type {any} */
        this.resolvedNode = passTexture(this, this.history[0].texture);
        /** @type {any} */
        this._noiseNode = null;
        /** @type {any} */
        this._blueNode = null;

        this.k = createTSLOps(TSL);
        this.marchMaterial = quadMaterial('CloudVolume.march');
        this.resolveMaterial = quadMaterial('CloudVolume.resolve');
        this.resolveMaterial.fragmentNode = this._buildResolve();
        this.quad = new QuadMesh();
    }

    /** The resolved cloud texture (sample it with `.sample(uv)`). */
    getTextureNode() {
        return this.resolvedNode;
    }

    // ── Shared ray helpers ────────────────────────────────────────────────

    /**
     * View-space direction through a screen uv (TSL post uvs run top-down).
     * @param {any} uvNode
     */
    _viewRay(uvNode) {
        const ndc = vec2(uvNode.x, uvNode.y.oneMinus()).mul(2).sub(1);
        const farPoint = this.u.invProjection.mul(vec4(ndc, 1, 1));
        return normalize(farPoint.xyz.div(farPoint.w));
    }

    /** @param {any} viewDir */
    _worldDir(viewDir) {
        return normalize(this.u.cameraWorld.mul(vec4(viewDir, 0)).xyz);
    }

    /**
     * Distance to scene geometry along the ray, from WebGPU's logarithmic depth
     * (`depth = log2(−z/near) / log2(far/near)`); the cleared far plane is "none".
     * @param {any} uvNode
     * @param {any} viewDir
     */
    _sceneDistance(uvNode, viewDir) {
        const depth = this.depthNode.sample(uvNode).x;
        const viewZ = this.u.near.mul(exp2(depth.mul(this.u.logRatio)));
        return this.k.select(depth.greaterThanEqual(0.99999), 1.0e9, viewZ.div(max(viewDir.z.negate(), 1.0e-4)));
    }

    /**
     * The analytic distance at which a ray could first meet any cloud.
     * @param {any} origin
     * @param {any} dir
     */
    _firstCloudDistance(origin, dir) {
        const k = this.k;
        const u = this.u;
        const lowBase = min(min(u.uLowBase.x, u.uLowBase.y), u.uLowBase.z);
        const lowTop = max(max(u.uLowTop.x, u.uLowTop.y), u.uLowTop.z);
        const big = 1.0e9;
        /** @param {any} base @param {any} top */
        const startOf = (base, top) => {
            const span = layerIntervalKernel(k, origin, dir, base, top, u.uCurvature, u.uNearStart, u.uMaxDistance);
            return k.select(k.lt(span.start, span.end), span.start, big);
        };
        return min(min(startOf(lowBase, lowTop), startOf(u.uMidBase, u.uMidTop)), startOf(u.uHighBase, u.uHighTop));
    }

    // ── The cloud field (shared by the march and the shadow) ──────────────

    /** Noise fetches and densities, from the kernels. Needs the noise (call inside a `Fn`). */
    _field() {
        const k = this.k;
        const u = this.u;
        const s = CLOUD_SHADING;
        const noise = this._noiseNode;
        /** @param {any} p */
        const zone = (p) => zoneWeightsKernel(k, zoneCoordinateKernel(k, p, s), u.uOverlap, s);
        /** @param {any} p */
        const height = (p) => shellHeightKernel(k, p, u.uCurvature);
        /** @param {any} p @param {any} h */
        const lowNoise = (p, h) =>
            noise
                .sample(
                    vec3(
                        p.x.add(u.uLowOffset.x).div(s.lowTile),
                        h.add(u.uLowOffset.y).div(s.lowTile / s.lowVerticalScale),
                        p.z.add(u.uLowOffset.z).div(s.lowTile)
                    )
                )
                .level(0);
        /** @param {any} p @param {any} h */
        const midNoise = (p, h) =>
            noise
                .sample(
                    vec3(
                        p.x.add(u.uMidOffset.x).div(s.midTile),
                        h.add(u.uMidOffset.y).div(s.midTile / s.midVerticalScale),
                        p.z.add(u.uMidOffset.z).div(s.midTile)
                    )
                )
                .level(0);
        /** @param {any} n @param {any} hn @param {any} coverage @param {any} convective */
        const baseDensity = (n, hn, coverage, convective) =>
            layerDensityKernel(k, { n0: n.x, n1: n.y, n2: n.z, n3: n.w, hn, coverage, convective, ice: 0 }, s).base;
        /**
         * Cirrus density on the high shell: Worley streaks stretched along the jet.
         * @param {any} p @param {any} coverage
         */
        const cirrusAt = (p, coverage) => {
            const q = p.xz.add(u.uHighOffset).toVar();
            const jet = normalize(u.uJetDir).toVar();
            const streak = vec2(
                dot(q, jet).div(s.highAlongTile),
                dot(q, vec2(jet.y.negate(), jet.x)).div(s.highAcrossTile)
            );
            const n = noise.sample(vec3(streak, 0.37)).level(0).toVar();
            return cirrusDensityKernel(k, { n0: n.x, n1: n.y, coverage });
        };
        return { zone, height, lowNoise, midNoise, baseDensity, cirrusAt };
    }

    /**
     * Cloud shadow at a world point: the transmittance of direct light through
     * each layer where the light ray crosses its middle (`layerShadowKernel`).
     * Call inside a `Fn`.
     * @param {any} p
     */
    _cloudShadow(p) {
        const k = this.k;
        const u = this.u;
        const s = CLOUD_SHADING;
        const { zone, height, lowNoise, midNoise, baseDensity, cirrusAt } = this._field();
        const L = u.uLightDir;
        /** @param {any} height */
        const crossing = (height) => {
            const c = shellCrossingKernel(k, p, L, height, u.uCurvature);
            return float(k.select(c.inside, c.far, k.select(c.hit, c.near, -1))).toVar();
        };
        const T = float(1).toVar();
        const wp = zone(p).toVar();
        const lowBase = dot(wp, u.uLowBase).toVar();
        const lowTop = dot(wp, u.uLowTop).toVar();
        const sLow = crossing(mix(lowBase, lowTop, s.shadowLowHeight));
        If(sLow.greaterThan(0).and(dot(u.uLowCoverage, vec3(1)).greaterThan(0.001)), () => {
            const q = p.add(L.mul(sLow)).toVar();
            const w = zone(q).toVar();
            const d = baseDensity(
                lowNoise(q, height(q)),
                s.shadowLowHeight,
                dot(w, u.uLowCoverage),
                dot(w, u.uLowConvective)
            );
            T.mulAssign(
                layerShadowKernel(k, { density: d, thickness: lowTop.sub(lowBase), sigma: u.uLowSigma, lightY: L.y })
            );
        });
        const sMid = crossing(u.uMidBase.add(u.uMidTop).mul(0.5));
        If(sMid.greaterThan(0).and(dot(u.uMidCoverage, vec3(1)).greaterThan(0.001)), () => {
            const q = p.add(L.mul(sMid)).toVar();
            const w = zone(q).toVar();
            const d = baseDensity(midNoise(q, height(q)), 0.5, dot(w, u.uMidCoverage), dot(w, u.uMidConvective));
            T.mulAssign(
                layerShadowKernel(k, {
                    density: d,
                    thickness: u.uMidTop.sub(u.uMidBase),
                    sigma: u.uMidSigma,
                    lightY: L.y
                })
            );
        });
        const sHigh = crossing(u.uHighBase.add(u.uHighTop).mul(0.5));
        If(sHigh.greaterThan(0).and(dot(u.uHighCoverage, vec3(1)).greaterThan(0.001)), () => {
            const q = p.add(L.mul(sHigh)).toVar();
            const d = cirrusAt(q, dot(zone(q), u.uHighCoverage));
            T.mulAssign(
                layerShadowKernel(k, {
                    density: d,
                    thickness: u.uHighTop.sub(u.uHighBase),
                    sigma: u.uHighSigma,
                    lightY: L.y
                })
            );
        });
        return T;
    }

    // ── Passes ────────────────────────────────────────────────────────────

    /**
     * The ray march for one tier.
     * @param {CloudVolumeTier} tier
     */
    _buildMarch(tier) {
        const k = this.k;
        const u = this.u;
        const s = CLOUD_SHADING;
        const noise = this._noiseNode;
        const blue = this._blueNode;
        const lightSteps = Math.max(1, tier.lightSteps | 0);
        const lowSteps = Math.max(1, tier.lowSteps | 0);
        const midSteps = Math.max(1, tier.midSteps | 0);

        /** @param {any} t */
        const fade = (t) =>
            distanceFadeKernel(k, t, {
                nearStart: u.uNearStart,
                nearEnd: u.uNearEnd,
                fadeStart: u.uFadeStart,
                maxDistance: u.uMaxDistance
            });
        const { zone, height, lowNoise, midNoise, baseDensity, cirrusAt } = this._field();
        /** @param {any} w */
        const tint = (w) => u.uTintPast.mul(w.x).add(u.uTintCurrent.mul(w.y)).add(u.uTintFuture.mul(w.z));
        /** @param {any} color @param {any} alpha @param {any} distance */
        const aerial = (color, alpha, distance) =>
            aerialPerspectiveKernel(k, { color, alpha, distance, fogColor: u.uFogColor, fogDensity: u.uFogDensity });

        return Fn(() => {
            const uvNode = uv();
            const viewDir = this._viewRay(uvNode).toVar();
            const dir = this._worldDir(viewDir).toVar();
            const origin = u.cameraPos;
            const tMin = u.uNearStart;
            const tMax = min(this._sceneDistance(uvNode, viewDir), u.uMaxDistance).toVar();
            const jitter = fract(
                blue.sample(fract(screenCoordinate.xy.div(u.uBlueNoiseSize))).x.add(u.uFrameJitter)
            ).toVar();
            const cosTheta = dot(dir, u.uLightDir).toVar();
            const color = vec3(0).toVar();
            const transmittance = float(1).toVar();

            // ── Low layer: cumulus / stratus, ray-marched with detail erosion ──
            const lowBaseMin = min(min(u.uLowBase.x, u.uLowBase.y), u.uLowBase.z);
            const lowTopMax = max(max(u.uLowTop.x, u.uLowTop.y), u.uLowTop.z);
            const lowSpan = layerIntervalKernel(k, origin, dir, lowBaseMin, lowTopMax, u.uCurvature, tMin, tMax);
            const lowStart = float(lowSpan.start).toVar();
            const lowEnd = float(lowSpan.end).toVar();
            If(lowEnd.greaterThan(lowStart).and(dot(u.uLowCoverage, vec3(1)).greaterThan(0.001)), () => {
                const ds = lowEnd.sub(lowStart).div(lowSteps).toVar();
                const t = lowStart.add(ds.mul(jitter)).toVar();
                const layerColor = vec3(0).toVar();
                const layerT = float(1).toVar();
                const depthSum = float(0).toVar();
                const depthWeight = float(0).toVar();
                Loop(lowSteps, () => {
                    If(t.greaterThan(lowEnd).or(layerT.lessThan(0.02)), () => {
                        Break();
                    });
                    const p = origin.add(dir.mul(t)).toVar();
                    const h = height(p).toVar();
                    const w = zone(p).toVar();
                    const base = dot(w, u.uLowBase).toVar();
                    const span = max(dot(w, u.uLowTop).sub(base), 0.05).toVar();
                    const hn = h.sub(base).div(span).toVar();
                    const coverage = dot(w, u.uLowCoverage).toVar();
                    If(hn.greaterThan(0).and(hn.lessThan(1)).and(coverage.greaterThan(0.002)), () => {
                        const convective = dot(w, u.uLowConvective).toVar();
                        const n = lowNoise(p, h).toVar();
                        const density = float(baseDensity(n, hn, coverage, convective)).toVar();
                        If(density.greaterThan(0.002), () => {
                            if (tier.detail) {
                                const dn = noise
                                    .sample(p.add(u.uLowOffset.mul(1.35)).div(s.lowDetailTile))
                                    .level(0)
                                    .toVar();
                                const eroded = layerDensityKernel(
                                    k,
                                    {
                                        n0: n.x,
                                        n1: n.y,
                                        n2: n.z,
                                        n3: n.w,
                                        d1: dn.y,
                                        d2: dn.z,
                                        d3: dn.w,
                                        hn,
                                        coverage,
                                        convective,
                                        ice: dot(w, u.uLowIce)
                                    },
                                    s
                                ).density;
                                density.assign(eroded);
                            }
                            density.mulAssign(fade(t));
                            // Light march toward the sun or moon, base noise only (unrolled).
                            const tau = float(0).toVar();
                            let stepFactor = 1;
                            let travelled = 0;
                            for (let j = 0; j < lightSteps; j++) {
                                travelled += stepFactor;
                                const lp = p.add(u.uLightDir.mul(u.uLightStep.mul(travelled - stepFactor * 0.5)));
                                const lh = height(lp);
                                const lhn = lh.sub(base).div(span);
                                tau.addAssign(
                                    float(baseDensity(lowNoise(lp, lh), lhn, coverage, convective))
                                        .mul(u.uLowSigma)
                                        .mul(u.uLightStep.mul(stepFactor))
                                );
                                stepFactor *= 1.8;
                            }
                            const sigmaT = density.mul(u.uLowSigma).toVar();
                            const energy = lightEnergyKernel(
                                k,
                                { tauLight: tau, cosTheta, localDensity: sigmaT },
                                3,
                                s
                            );
                            const scattering = sampleScatteringKernel(
                                k,
                                {
                                    lightColor: u.uLightLow,
                                    energy,
                                    ambient: u.uAmbient,
                                    hn,
                                    tint: tint(w),
                                    density,
                                    sigma: u.uLowSigma
                                },
                                s
                            );
                            const stepped = integrateStepKernel(k, { scattering, sigmaT, ds });
                            const stepT = float(stepped.transmittance).toVar();
                            layerColor.addAssign(layerT.mul(stepped.integrated));
                            const absorbed = layerT.mul(stepT.oneMinus()).toVar();
                            depthSum.addAssign(t.mul(absorbed));
                            depthWeight.addAssign(absorbed);
                            layerT.mulAssign(stepT);
                        });
                    });
                    t.addAssign(ds);
                });
                if (tier.aerial) {
                    If(depthWeight.greaterThan(0), () => {
                        layerColor.assign(aerial(layerColor, layerT.oneMinus(), depthSum.div(depthWeight)));
                    });
                }
                color.addAssign(transmittance.mul(layerColor));
                transmittance.mulAssign(layerT);
            });

            // ── Mid layer: altocumulus / altostratus, fewer steps, no detail ──
            const midSpan = layerIntervalKernel(k, origin, dir, u.uMidBase, u.uMidTop, u.uCurvature, tMin, tMax);
            const midStart = float(midSpan.start).toVar();
            const midEnd = float(midSpan.end).toVar();
            If(
                transmittance
                    .greaterThan(0.02)
                    .and(midEnd.greaterThan(midStart))
                    .and(dot(u.uMidCoverage, vec3(1)).greaterThan(0.001)),
                () => {
                    const ds = midEnd.sub(midStart).div(midSteps).toVar();
                    const t = midStart.add(ds.mul(jitter)).toVar();
                    const layerColor = vec3(0).toVar();
                    const layerT = float(1).toVar();
                    const depthSum = float(0).toVar();
                    const depthWeight = float(0).toVar();
                    const thickness = u.uMidTop.sub(u.uMidBase);
                    Loop(midSteps, () => {
                        If(t.greaterThan(midEnd).or(layerT.lessThan(0.02)), () => {
                            Break();
                        });
                        const p = origin.add(dir.mul(t)).toVar();
                        const h = height(p).toVar();
                        const w = zone(p).toVar();
                        const hn = h.sub(u.uMidBase).div(thickness).toVar();
                        const coverage = dot(w, u.uMidCoverage).toVar();
                        If(hn.greaterThan(0).and(hn.lessThan(1)).and(coverage.greaterThan(0.002)), () => {
                            const convective = dot(w, u.uMidConvective).toVar();
                            const density = float(baseDensity(midNoise(p, h), hn, coverage, convective))
                                .mul(fade(t))
                                .toVar();
                            If(density.greaterThan(0.002), () => {
                                const tau = float(0).toVar();
                                const lstep = u.uLightStep.mul(1.5);
                                for (let j = 0; j < 2; j++) {
                                    const lp = p.add(u.uLightDir.mul(lstep.mul(j + 0.5)));
                                    const lh = height(lp);
                                    tau.addAssign(
                                        float(
                                            baseDensity(
                                                midNoise(lp, lh),
                                                lh.sub(u.uMidBase).div(thickness),
                                                coverage,
                                                convective
                                            )
                                        )
                                            .mul(u.uMidSigma)
                                            .mul(lstep)
                                    );
                                }
                                const sigmaT = density.mul(u.uMidSigma).toVar();
                                const energy = lightEnergyKernel(
                                    k,
                                    { tauLight: tau, cosTheta, localDensity: sigmaT },
                                    3,
                                    s
                                );
                                const scattering = sampleScatteringKernel(
                                    k,
                                    {
                                        lightColor: u.uLightMid,
                                        energy,
                                        ambient: u.uAmbient,
                                        hn,
                                        tint: tint(w),
                                        density,
                                        sigma: u.uMidSigma
                                    },
                                    s
                                );
                                const stepped = integrateStepKernel(k, { scattering, sigmaT, ds });
                                const stepT = float(stepped.transmittance).toVar();
                                layerColor.addAssign(layerT.mul(stepped.integrated));
                                const absorbed = layerT.mul(stepT.oneMinus()).toVar();
                                depthSum.addAssign(t.mul(absorbed));
                                depthWeight.addAssign(absorbed);
                                layerT.mulAssign(stepT);
                            });
                        });
                        t.addAssign(ds);
                    });
                    if (tier.aerial) {
                        If(depthWeight.greaterThan(0), () => {
                            layerColor.assign(aerial(layerColor, layerT.oneMinus(), depthSum.div(depthWeight)));
                        });
                    }
                    color.addAssign(transmittance.mul(layerColor));
                    transmittance.mulAssign(layerT);
                }
            );

            // ── High layer: cirrus as one sample where the ray crosses the shell ──
            const crossing = shellCrossingKernel(k, origin, dir, u.uHighBase.add(u.uHighTop).mul(0.5), u.uCurvature);
            const tHigh = float(
                k.select(crossing.inside, crossing.far, k.select(crossing.hit, crossing.near, -1))
            ).toVar();
            If(
                transmittance
                    .greaterThan(0.02)
                    .and(tHigh.greaterThan(tMin))
                    .and(tHigh.lessThan(tMax))
                    .and(dot(u.uHighCoverage, vec3(1)).greaterThan(0.001)),
                () => {
                    const p = origin.add(dir.mul(tHigh)).toVar();
                    const w = zone(p).toVar();
                    const density = float(cirrusAt(p, dot(w, u.uHighCoverage)))
                        .mul(fade(tHigh))
                        .toVar();
                    If(density.greaterThan(0.002), () => {
                        const normal = normalize(vec3(p.x.div(u.uCurvature), 1, p.z.div(u.uCurvature)));
                        const path = min(
                            u.uHighTop.sub(u.uHighBase).div(max(abs(dot(dir, normal)), 0.06)),
                            s.cirrusMaxPath
                        ).toVar();
                        const sigmaT = density.mul(u.uHighSigma).toVar();
                        const energy = cirrusEnergyKernel(k, { tau: sigmaT.mul(path), cosTheta }, s);
                        const scattering = sampleScatteringKernel(
                            k,
                            {
                                lightColor: u.uLightHigh,
                                energy,
                                ambient: u.uAmbient,
                                hn: 0.85,
                                tint: tint(w),
                                density,
                                sigma: u.uHighSigma
                            },
                            s
                        );
                        const stepped = integrateStepKernel(k, { scattering, sigmaT, ds: path });
                        const stepT = float(stepped.transmittance).toVar();
                        const integrated = tier.aerial
                            ? aerial(stepped.integrated, stepT.oneMinus(), tHigh)
                            : stepped.integrated;
                        color.addAssign(transmittance.mul(integrated));
                        transmittance.mulAssign(stepT);
                    });
                }
            );

            return vec4(color, transmittance.oneMinus());
        })();
    }

    /** Temporal resolve: reproject the history at the first cloud distance, clamp to the new neighbourhood. */
    _buildResolve() {
        const k = this.k;
        const u = this.u;
        return Fn(() => {
            const uvNode = uv();
            const current = this.currentNode.sample(uvNode).toVar();
            const lo = vec4(current).toVar();
            const hi = vec4(current).toVar();
            for (let y = -1; y <= 1; y++) {
                for (let x = -1; x <= 1; x++) {
                    if (x === 0 && y === 0) continue;
                    const neighbour = this.currentNode.sample(uvNode.add(vec2(x, y).mul(u.texel)));
                    lo.assign(min(lo, neighbour));
                    hi.assign(max(hi, neighbour));
                }
            }
            const viewDir = this._viewRay(uvNode).toVar();
            const dir = this._worldDir(viewDir).toVar();
            const tCloud = this._firstCloudDistance(u.cameraPos, dir);
            const tRep = min(this._sceneDistance(uvNode, viewDir), min(tCloud, u.uMaxDistance));
            const prev = u.prevViewProjection.mul(vec4(u.cameraPos.add(dir.mul(tRep)), 1)).toVar();
            const ndc = prev.xy.div(max(prev.w, 1.0e-4));
            const prevUv = vec2(ndc.x.mul(0.5).add(0.5), ndc.y.mul(0.5).add(0.5).oneMinus()).toVar();
            const inside = prevUv.x
                .greaterThanEqual(0)
                .and(prevUv.y.greaterThanEqual(0))
                .and(prevUv.x.lessThanEqual(1))
                .and(prevUv.y.lessThanEqual(1));
            const valid = u.historyValid.greaterThan(0.5).and(prev.w.greaterThan(0)).and(inside);
            const history = clamp(this.historyNode.sample(prevUv), lo, hi);
            return k.select(valid, mix(history, current, u.blend), current);
        })();
    }

    /**
     * The clouds over the scene at a screen uv: the pipeline's new base colour.
     * Geometry nearer than any cloud could be keeps its own crisp full-resolution edge.
     * @param {any} uvNode
     */
    composite(uvNode) {
        const u = this.u;
        this._ensureNoiseNodes();
        return Fn((/** @type {any[]} */ [at]) => {
            const scene = this.colorNode.sample(at).toVar();
            const cloud = this.resolvedNode.sample(at).mul(u.uOpacity).toVar();
            const viewDir = this._viewRay(at).toVar();
            const dir = this._worldDir(viewDir).toVar();
            const sceneT = float(this._sceneDistance(at, viewDir)).toVar();
            const color = scene.rgb.toVar();
            // Shadow: only the direct share of the light is blocked; the sky's ambient still lands.
            const shade = u.uShadowStrength.mul(u.uShadowDirect).toVar();
            if (this._noiseNode) {
                If(shade.greaterThan(0.001).and(sceneT.lessThan(1.0e8)), () => {
                    const shadow = this._cloudShadow(u.cameraPos.add(dir.mul(sceneT)));
                    color.mulAssign(shade.mul(shadow.oneMinus()).oneMinus());
                });
            }
            // Geometry nearer than any cloud could be keeps its own crisp full-resolution edge.
            const keep = step(this._firstCloudDistance(u.cameraPos, dir), sceneT);
            return vec4(color.mul(cloud.a.mul(keep).oneMinus()).add(cloud.rgb.mul(keep)), scene.a);
        })(uvNode);
    }

    // ── Per frame ─────────────────────────────────────────────────────────

    /** Texture nodes for the noise, once the bake has delivered it. */
    _ensureNoiseNodes() {
        const volume = this.volume;
        if (!this._noiseNode && volume.noiseTexture && volume.blueNoiseTexture) {
            this._noiseNode = texture3D(volume.noiseTexture);
            this._blueNode = texture(volume.blueNoiseTexture);
        }
    }

    /**
     * Rebuild the march for the tier, and resize for the scale.
     * @param {number} width  Drawing-buffer pixels.
     * @param {number} height
     */
    _sync(width, height) {
        const volume = this.volume;
        this._ensureNoiseNodes();
        const tier = volume.tier ?? CLOUD_VOLUME_CONFIG.tiers.medium;
        if (this._noiseNode && volume.version !== this._builtVersion) {
            this.marchMaterial.fragmentNode = this._buildMarch(tier);
            this.marchMaterial.needsUpdate = true;
            this._builtVersion = volume.version;
        }
        const scale = volume.renderScale;
        if (scale !== this._builtScale || width !== this._width || height !== this._height) {
            this._builtScale = scale;
            this._width = width;
            this._height = height;
            const w = Math.max(1, Math.floor(width * scale));
            const h = Math.max(1, Math.floor(height * scale));
            this.marchTarget.setSize(w, h);
            this.history[0].setSize(w, h);
            this.history[1].setSize(w, h);
            this.u.texel.value.set(1 / w, 1 / h);
            this.historyValid = false;
        }
    }

    /** @param {any} frame  The renderer's NodeFrame. */
    updateBefore(frame) {
        const { renderer } = frame;
        const volume = this.volume;
        const camera = this.camera;
        const u = this.u;
        // The march reads this frame's depth: make sure the scene pass has run.
        frame.updateBeforeNode(this.scenePass);
        const vu = /** @type {Record<string, {value: any}>} */ (/** @type {unknown} */ (volume.uniforms));
        for (const name of CLOUD_FLOAT_UNIFORMS) u[name].value = vu[name].value;
        u.invProjection.value.copy(camera.projectionMatrixInverse);
        u.cameraWorld.value.copy(camera.matrixWorld);
        u.cameraPos.value.setFromMatrixPosition(camera.matrixWorld);
        u.near.value = camera.near;
        u.logRatio.value = Math.log2(camera.far / camera.near);

        const size = renderer.getDrawingBufferSize(_size);
        this._sync(size.width, size.height);

        if (volume.opacity > 0 && this._noiseNode) {
            _rendererState = RendererUtils.resetRendererState(renderer, _rendererState);
            this.quad.material = this.marchMaterial;
            renderer.setRenderTarget(this.marchTarget);
            this.quad.render(renderer);

            const read = this.history[this.historyIndex];
            const write = this.history[1 - this.historyIndex];
            this.historyNode.value = read.texture;
            u.historyValid.value = this.historyValid ? 1 : 0;
            u.prevViewProjection.value.copy(this.prevViewProjection);
            this.quad.material = this.resolveMaterial;
            renderer.setRenderTarget(write);
            this.quad.render(renderer);
            this.historyIndex = 1 - this.historyIndex;
            this.historyValid = true;
            this.resolvedNode.value = write.texture;
            RendererUtils.restoreRendererState(renderer, _rendererState);
        } else {
            this.historyValid = false;
        }
        this.prevViewProjection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    }

    /** Forget the history (camera cut, mode switch). */
    resetHistory() {
        this.historyValid = false;
    }

    dispose() {
        this.marchMaterial.dispose();
        this.resolveMaterial.dispose();
        this.marchTarget.dispose();
        this.history[0].dispose();
        this.history[1].dispose();
    }
}
