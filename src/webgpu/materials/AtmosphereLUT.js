import * as THREE from 'three';
import { FullScreenQuad } from 'three/addons/postprocessing/Pass.js';
import {
    ATMOSPHERE_PASS_VERTEX,
    ATMOSPHERE_TRANSMITTANCE_FRAGMENT,
    ATMOSPHERE_MULTISCATTER_FRAGMENT,
    ATMOSPHERE_SKYVIEW_FRAGMENT,
    ATMOSPHERE_SKY_VERTEX,
    ATMOSPHERE_SKY_FRAGMENT
} from '../../shaders.js';
import { HILLAIRE_EARTH, OBSERVER_ALTITUDE_KM, getAtmosphereParamsKey } from '../../sky/atmosphere-params.js';
import { SKY_MATERIAL_CONFIG } from './SkyMaterial.js';
import { ATMOSPHERE_MARCH } from './atmosphere-march.js';

/**
 * Hillaire 2020 look-up tables on the GPU, and the sky material that reads
 * them.
 *
 * Three passes, both backends:
 * 1. **Transmittance** (r, μ) → RGB, 256×64.
 * 2. **Multiple scattering** (sun μ, r) → Ψ_ms, 32×32 (64 directions × 20 steps).
 * 3. **Sky view** (azimuth from the sun, horizon-dense zenith) → radiance, 192×108.
 *
 * On WebGL each is a fragment pass into a half-float `WebGLRenderTarget`
 * (GLSL in `shaders.js`); on WebGPU each is a TSL compute pass writing a
 * `StorageTexture`. Passes 1–2 only rerun when the aerosol/ozone parameters
 * change; pass 3 only when the light source has moved past
 * `ATMOSPHERE_LUT_CONFIG.sunMoveThresholdDeg` or its illuminance changed.
 * Nothing runs every frame by default.
 */
export const ATMOSPHERE_LUT_CONFIG = Object.freeze({
    transmittance: { width: 256, height: 64 },
    multiScatter: { width: 32, height: 32 },
    skyView: { width: 192, height: 108 },
    // Shared with the GLSL passes in shaders.js; see atmosphere-march.js.
    ...ATMOSPHERE_MARCH,
    /** Recompute the sky view once the source has moved this far. */
    sunMoveThresholdDeg: 0.5,
    /** Relative illuminance change that triggers a sky-view recompute. */
    illuminanceThreshold: 0.02,
    /** Pre-tonemap scale from radiance (sun illuminance 1) to the scene's range. */
    exposure: 5,
    /**
     * sin(elevation) the dome never samples below. The camera looks down on
     * the dial, so most of the frame is "below the horizon"; it shows the sky
     * ~2° up rather than the extreme horizon line, as the analytic sky did.
     */
    horizonLift: 0.035,
    /** Angular radius of the drawn disc (a little larger than the real 0.27°). */
    sunDiscCos: 0.99996,
    sunDiscIntensity: 60
});

/**
 * @typedef {Object} AtmosphereUniformSet
 * @property {{value: number}} uBottomRadius
 * @property {{value: number}} uTopRadius
 * @property {{value: THREE.Vector3}} uRayleighScattering
 * @property {{value: number}} uRayleighScaleHeight
 * @property {{value: THREE.Vector3}} uMieScattering
 * @property {{value: THREE.Vector3}} uMieAbsorption
 * @property {{value: number}} uMieScaleHeight
 * @property {{value: number}} uMieG
 * @property {{value: THREE.Vector3}} uOzoneAbsorption
 * @property {{value: number}} uOzoneCenter
 * @property {{value: number}} uOzoneHalfWidth
 * @property {{value: THREE.Vector3}} uGroundAlbedo
 */

/**
 * Plain `{value}` uniforms for the GLSL path (the TSL path wraps the same
 * values in `uniform()` nodes).
 * @returns {AtmosphereUniformSet}
 */
function createParamUniforms() {
    return {
        uBottomRadius: { value: HILLAIRE_EARTH.bottomRadius },
        uTopRadius: { value: HILLAIRE_EARTH.topRadius },
        uRayleighScattering: { value: new THREE.Vector3(...HILLAIRE_EARTH.rayleighScattering) },
        uRayleighScaleHeight: { value: HILLAIRE_EARTH.rayleighScaleHeight },
        uMieScattering: { value: new THREE.Vector3(...HILLAIRE_EARTH.mieScattering) },
        uMieAbsorption: { value: new THREE.Vector3(...HILLAIRE_EARTH.mieAbsorption) },
        uMieScaleHeight: { value: HILLAIRE_EARTH.mieScaleHeight },
        uMieG: { value: HILLAIRE_EARTH.mieG },
        uOzoneAbsorption: { value: new THREE.Vector3(...HILLAIRE_EARTH.ozoneAbsorption) },
        uOzoneCenter: { value: HILLAIRE_EARTH.ozoneCenter },
        uOzoneHalfWidth: { value: HILLAIRE_EARTH.ozoneHalfWidth },
        uGroundAlbedo: { value: new THREE.Vector3(...HILLAIRE_EARTH.groundAlbedo) }
    };
}

/**
 * Copy a parameter set into a uniform set (works for `{value}` objects and TSL
 * uniform nodes alike).
 * @param {AtmosphereUniformSet} u
 * @param {import('../../sky/atmosphere-params.js').AtmosphereParams} p
 */
function writeParams(u, p) {
    u.uBottomRadius.value = p.bottomRadius;
    u.uTopRadius.value = p.topRadius;
    u.uRayleighScattering.value.set(...p.rayleighScattering);
    u.uRayleighScaleHeight.value = p.rayleighScaleHeight;
    u.uMieScattering.value.set(...p.mieScattering);
    u.uMieAbsorption.value.set(...p.mieAbsorption);
    u.uMieScaleHeight.value = p.mieScaleHeight;
    u.uMieG.value = p.mieG;
    u.uOzoneAbsorption.value.set(...p.ozoneAbsorption);
    u.uOzoneCenter.value = p.ozoneCenter;
    u.uOzoneHalfWidth.value = p.ozoneHalfWidth;
    u.uGroundAlbedo.value.set(...p.groundAlbedo);
}

/** @param {{width: number, height: number}} size */
function createLutTarget(size) {
    const target = new THREE.WebGLRenderTarget(size.width, size.height, {
        type: THREE.HalfFloatType,
        format: THREE.RGBAFormat,
        minFilter: THREE.LinearFilter,
        magFilter: THREE.LinearFilter,
        wrapS: THREE.ClampToEdgeWrapping,
        wrapT: THREE.ClampToEdgeWrapping,
        depthBuffer: false,
        stencilBuffer: false,
        generateMipmaps: false
    });
    target.texture.colorSpace = THREE.NoColorSpace;
    return target;
}

export class AtmosphereLUT {
    /**
     * @param {any} renderer WebGLRenderer or WebGPURenderer.
     * @param {{isWebGPU?: boolean}} [options]
     */
    constructor(renderer, { isWebGPU = false } = {}) {
        this.renderer = renderer;
        this.isWebGPU = isWebGPU;
        this.backend = isWebGPU ? 'webgpu' : 'webgl';
        /** @type {AtmosphereUniformSet} */
        this.params = createParamUniforms();
        this.sunDirection = new THREE.Vector3(0, 1, 0);
        this.illuminance = new THREE.Vector3(1, 1, 1);
        /** @type {string|null} */
        this._paramsKey = null;
        /** Direction and illuminance the sky view was last computed for. */
        this._viewSun = new THREE.Vector3(0, -2, 0);
        this._viewIlluminance = new THREE.Vector3(-1, -1, -1);
        this._baseDirty = true;
        this._viewDirty = true;
        /** The sky-view pass's sun-elevation uniform (a plain GLSL uniform, replaced by a TSL uniform node on WebGPU). */
        this.sunMu = { value: 1 };
        this.stats = { transmittanceRuns: 0, multiScatterRuns: 0, skyViewRuns: 0 };
        /** @type {any} */
        this.material = null;
        this._ready = false;
        /** @type {any} */
        this._gl = null;
        /** @type {any} */
        this._gpu = null;
    }

    /** Build the passes and the sky material for this backend. */
    async init() {
        if (this._ready) return this;
        if (this.isWebGPU) {
            await this._initWebGPU();
        } else {
            this._initWebGL();
        }
        this._ready = true;
        return this;
    }

    _initWebGL() {
        const cfg = ATMOSPHERE_LUT_CONFIG;
        const transmittance = createLutTarget(cfg.transmittance);
        const multiScatter = createLutTarget(cfg.multiScatter);
        const skyView = createLutTarget(cfg.skyView);
        const p = this.params;
        const tSize = new THREE.Vector2(cfg.transmittance.width, cfg.transmittance.height);
        const msSize = new THREE.Vector2(cfg.multiScatter.width, cfg.multiScatter.height);
        const svSize = new THREE.Vector2(cfg.skyView.width, cfg.skyView.height);
        /** @param {string} fragmentShader @param {Record<string, {value: any}>} extra */
        const pass = (fragmentShader, extra) =>
            new THREE.ShaderMaterial({
                uniforms: { ...p, ...extra },
                vertexShader: ATMOSPHERE_PASS_VERTEX,
                fragmentShader,
                depthTest: false,
                depthWrite: false
            });
        this.sunMu = { value: 1 };
        const sampleT = { uTransmittanceLut: { value: transmittance.texture }, uTransmittanceSize: { value: tSize } };
        const passes = {
            transmittance: pass(ATMOSPHERE_TRANSMITTANCE_FRAGMENT, { uSize: { value: tSize } }),
            multiScatter: pass(ATMOSPHERE_MULTISCATTER_FRAGMENT, { ...sampleT, uSize: { value: msSize } }),
            skyView: pass(ATMOSPHERE_SKYVIEW_FRAGMENT, {
                ...sampleT,
                uMultiScatterLut: { value: multiScatter.texture },
                uMultiScatterSize: { value: msSize },
                uSize: { value: svSize },
                uObserverAltitude: { value: OBSERVER_ALTITUDE_KM },
                uSunMu: this.sunMu,
                uSourceIlluminance: { value: this.illuminance }
            })
        };
        this._gl = { targets: { transmittance, multiScatter, skyView }, passes, quad: new FullScreenQuad() };

        const material = new THREE.ShaderMaterial({
            uniforms: {
                ...p,
                ...sampleT,
                uSkyViewLut: { value: skyView.texture },
                sunPosition: { value: this.sunDirection },
                uSourceIlluminance: { value: this.illuminance },
                uObserverAltitude: { value: OBSERVER_ALTITUDE_KM },
                uExposure: { value: cfg.exposure },
                uSunDiscCos: { value: cfg.sunDiscCos },
                uSunDiscIntensity: { value: cfg.sunDiscIntensity },
                uHorizonLift: { value: cfg.horizonLift },
                maxRadiance: { value: SKY_MATERIAL_CONFIG.maxRadiance }
            },
            vertexShader: ATMOSPHERE_SKY_VERTEX,
            fragmentShader: ATMOSPHERE_SKY_FRAGMENT
        });
        applyAtmosphereSkyRenderState(material);
        this.material = material;
    }

    async _initWebGPU() {
        const cfg = ATMOSPHERE_LUT_CONFIG;
        const { NodeMaterial, StorageTexture } = await import('three/webgpu');
        const tsl = await import('three/tsl');
        const {
            Fn,
            Loop,
            If,
            float,
            int,
            vec2,
            vec3,
            vec4,
            uvec2,
            uniform,
            instanceIndex,
            texture,
            textureStore,
            exp,
            sqrt,
            max,
            min,
            abs,
            clamp,
            pow,
            sin,
            cos,
            acos,
            asin,
            dot,
            length,
            normalize,
            select,
            smoothstep,
            positionWorld,
            cameraPosition
        } = tsl;

        // TSL uniform nodes carry the same names and `.value`s as the GLSL set.
        const u = /** @type {any} */ ({});
        for (const [name, entry] of Object.entries(this.params)) u[name] = uniform(entry.value);
        this.params = u;
        const sunMu = uniform(1);
        this.sunMu = sunMu;
        const sunPosition = uniform(this.sunDirection);
        const illuminance = uniform(this.illuminance);
        const exposure = uniform(cfg.exposure);
        const maxRadiance = uniform(SKY_MATERIAL_CONFIG.maxRadiance);
        const observerAltitude = uniform(OBSERVER_ALTITUDE_KM);
        const PI = Math.PI;

        /** @param {{width: number, height: number}} size */
        const storage = (size) => {
            const tex = new StorageTexture(size.width, size.height);
            tex.type = THREE.HalfFloatType;
            tex.minFilter = THREE.LinearFilter;
            tex.magFilter = THREE.LinearFilter;
            tex.generateMipmaps = false;
            return tex;
        };
        const transmittanceTex = storage(cfg.transmittance);
        const multiScatterTex = storage(cfg.multiScatter);
        const skyViewTex = storage(cfg.skyView);

        // --- shared helpers (node builders, mirroring ATMOSPHERE_COMMON_GLSL) ---
        /** @param {any} h */
        const medium = (h) => {
            const hc = max(h, 0.0);
            const rayleigh = exp(hc.negate().div(u.uRayleighScaleHeight));
            const mie = exp(hc.negate().div(u.uMieScaleHeight));
            const ozone = max(0.0, float(1).sub(abs(hc.sub(u.uOzoneCenter)).div(u.uOzoneHalfWidth)));
            const scatteringR = u.uRayleighScattering.mul(rayleigh);
            const scatteringM = u.uMieScattering.mul(mie);
            const extinction = scatteringR
                .add(scatteringM)
                .add(u.uMieAbsorption.mul(mie))
                .add(u.uOzoneAbsorption.mul(ozone));
            return { scatteringR, scatteringM, extinction };
        };
        /** Far intersection with a sphere from inside, or the near one from outside; -1 if missed. */
        const raySphere = (/** @type {any} */ r, /** @type {any} */ mu, /** @type {any} */ radius) => {
            const disc = r.mul(r).mul(mu.mul(mu).sub(1)).add(radius.mul(radius));
            const s = sqrt(max(disc, 0.0));
            const t0 = r.mul(mu).negate().sub(s);
            const t1 = r.mul(mu).negate().add(s);
            const hit = select(t0.greaterThan(0), t0, select(t1.greaterThan(0), t1, float(-1)));
            return select(disc.lessThan(0), float(-1), hit);
        };
        /** @returns {{len: any, hitGround: any}} */
        const rayLength = (/** @type {any} */ r, /** @type {any} */ mu) => {
            const ground = select(mu.lessThan(0), raySphere(r, mu, u.uBottomRadius), float(-1));
            const hitGround = ground.greaterThan(0);
            const len = select(hitGround, ground, max(0.0, raySphere(r, mu, u.uTopRadius)));
            return { len, hitGround };
        };
        const subUv = (/** @type {any} */ uv, /** @type {{width: number, height: number}} */ size) =>
            uv
                .mul(vec2((size.width - 1) / size.width, (size.height - 1) / size.height))
                .add(vec2(0.5 / size.width, 0.5 / size.height));
        const sampleTransmittance = (/** @type {any} */ r, /** @type {any} */ mu) => {
            const rr = min(r, u.uTopRadius);
            const H = sqrt(u.uTopRadius.mul(u.uTopRadius).sub(u.uBottomRadius.mul(u.uBottomRadius)));
            const rho = sqrt(max(0.0, rr.mul(rr).sub(u.uBottomRadius.mul(u.uBottomRadius))));
            const disc = rr.mul(rr).mul(mu.mul(mu).sub(1)).add(u.uTopRadius.mul(u.uTopRadius));
            const d = max(
                0.0,
                rr
                    .mul(mu)
                    .negate()
                    .add(sqrt(max(0.0, disc)))
            );
            const dMin = u.uTopRadius.sub(rr);
            const dMax = rho.add(H);
            const uv = clamp(vec2(d.sub(dMin).div(max(1e-4, dMax.sub(dMin))), rho.div(H)), 0.0, 1.0);
            return texture(transmittanceTex, subUv(uv, cfg.transmittance)).level(float(0)).rgb;
        };
        const sampleMultiScatter = (/** @type {any} */ r, /** @type {any} */ mu) => {
            const uv = clamp(
                vec2(mu.mul(0.5).add(0.5), r.sub(u.uBottomRadius).div(u.uTopRadius.sub(u.uBottomRadius))),
                0.0,
                1.0
            );
            return texture(multiScatterTex, subUv(uv, cfg.multiScatter)).level(float(0)).rgb;
        };
        const hg = (/** @type {any} */ c, /** @type {any} */ g) => {
            const g2 = g.mul(g);
            return float(1)
                .sub(g2)
                .div(float(4 * PI).mul(pow(max(1e-4, float(1).add(g2).sub(g.mul(2).mul(c))), 1.5)));
        };
        const horizonAngle = (/** @type {any} */ r) => float(PI).sub(asin(clamp(u.uBottomRadius.div(r), 0.0, 1.0)));
        /** @param {{width: number, height: number}} size */
        const texel = (size) => {
            const x = instanceIndex.mod(size.width);
            const y = instanceIndex.div(size.width);
            const unit = vec2(float(x).div(size.width - 1), float(y).div(size.height - 1));
            return { coord: uvec2(x, y), unit };
        };

        // --- pass 1: transmittance ---
        const transmittancePass = Fn(() => {
            const { coord, unit } = texel(cfg.transmittance);
            const H = sqrt(u.uTopRadius.mul(u.uTopRadius).sub(u.uBottomRadius.mul(u.uBottomRadius)));
            const rho = H.mul(unit.y);
            const r = sqrt(rho.mul(rho).add(u.uBottomRadius.mul(u.uBottomRadius)));
            const dMin = u.uTopRadius.sub(r);
            const dMax = rho.add(H);
            const d = dMin.add(unit.x.mul(dMax.sub(dMin)));
            const mu = select(
                d.lessThanEqual(0),
                float(1),
                clamp(H.mul(H).sub(rho.mul(rho)).sub(d.mul(d)).div(r.mul(d).mul(2)), -1.0, 1.0)
            );
            const depth = vec3(0).toVar();
            const previous = float(0).toVar();
            const steps = cfg.transmittanceSteps;
            Loop({ start: int(1), end: int(steps + 1), type: 'int' }, ({ i }) => {
                const t = d.mul(pow(float(i).div(steps), 2.0));
                const mid = previous.add(t).mul(0.5);
                const h = sqrt(r.mul(r).add(mid.mul(mid)).add(r.mul(mu).mul(mid).mul(2))).sub(u.uBottomRadius);
                depth.addAssign(medium(h).extinction.mul(t.sub(previous)));
                previous.assign(t);
            });
            textureStore(transmittanceTex, coord, vec4(exp(depth.negate()), 1.0)).toWriteOnly();
        })().compute(cfg.transmittance.width * cfg.transmittance.height);

        // --- pass 2: multiple scattering ---
        const multiScatterPass = Fn(() => {
            const { coord, unit } = texel(cfg.multiScatter);
            const sMu = unit.x.mul(2).sub(1);
            const r = u.uBottomRadius.add(max(0.01, unit.y.mul(u.uTopRadius.sub(u.uBottomRadius))));
            const sunDir = vec3(sqrt(max(0.0, float(1).sub(sMu.mul(sMu)))), sMu, 0.0);
            const origin = vec3(0.0, r, 0.0);
            const lum = vec3(0).toVar();
            const fms = vec3(0).toVar();
            const DIRS = cfg.multiScatterDirections;
            const STEPS = cfg.multiScatterSteps;
            Loop({ start: int(0), end: int(DIRS), type: 'int' }, ({ i: k }) => {
                const kf = float(k);
                const z = float(1).sub(kf.mul(2).add(1).div(DIRS));
                const ring = sqrt(max(0.0, float(1).sub(z.mul(z))));
                const phi = kf.mul(2.399963229728653);
                const dir = vec3(ring.mul(cos(phi)), z, ring.mul(sin(phi)));
                const { len, hitGround } = rayLength(r, dir.y);
                const dt = len.div(STEPS);
                const throughput = vec3(1).toVar();
                Loop({ start: int(0), end: int(STEPS), type: 'int' }, ({ i }) => {
                    const p = origin.add(dir.mul(float(i).add(0.5).mul(dt)));
                    const pr = length(p);
                    const up = p.div(pr);
                    const m = medium(pr.sub(u.uBottomRadius));
                    const scattering = m.scatteringR.add(m.scatteringM);
                    const stepT = exp(m.extinction.mul(dt).negate());
                    const sunT = sampleTransmittance(pr, dot(up, sunDir));
                    const integral = vec3(1)
                        .sub(stepT)
                        .div(max(m.extinction, vec3(1e-6)));
                    lum.addAssign(
                        throughput
                            .mul(sunT)
                            .mul(scattering)
                            .mul(integral)
                            .div(4 * PI)
                    );
                    fms.addAssign(throughput.mul(scattering).mul(integral));
                    throughput.mulAssign(stepT);
                });
                If(hitGround, () => {
                    const p = origin.add(dir.mul(len));
                    const up = normalize(p);
                    const nDotL = max(0.0, dot(up, sunDir));
                    lum.addAssign(
                        throughput
                            .mul(sampleTransmittance(u.uBottomRadius, nDotL))
                            .mul(nDotL)
                            .mul(u.uGroundAlbedo)
                            .div(PI)
                    );
                });
            });
            const avgLum = lum.div(DIRS);
            const avgFms = fms.div(DIRS);
            textureStore(
                multiScatterTex,
                coord,
                vec4(avgLum.div(max(vec3(1e-4), vec3(1).sub(avgFms))), 1.0)
            ).toWriteOnly();
        })().compute(cfg.multiScatter.width * cfg.multiScatter.height);

        // --- pass 3: sky view ---
        const skyViewPass = Fn(() => {
            const { coord, unit } = texel(cfg.skyView);
            const r = u.uBottomRadius.add(observerAltitude);
            const azimuth = unit.x.mul(PI);
            const hAngle = horizonAngle(r);
            const cAbove = float(1).sub(unit.y.mul(2));
            const cBelow = unit.y.mul(2).sub(1);
            const zenith = select(
                unit.y.lessThan(0.5),
                hAngle.mul(float(1).sub(cAbove.mul(cAbove))),
                hAngle.add(float(PI).sub(hAngle).mul(cBelow.mul(cBelow)))
            );
            const dir = vec3(sin(zenith).mul(cos(azimuth)), cos(zenith), sin(zenith).mul(sin(azimuth)));
            const sunDir = vec3(sqrt(max(0.0, float(1).sub(sunMu.mul(sunMu)))), sunMu, 0.0);
            const cosTheta = dot(dir, sunDir);
            const phaseR = float(3 / (16 * PI)).mul(float(1).add(cosTheta.mul(cosTheta)));
            const phaseM = hg(cosTheta, u.uMieG);
            const { len: rawLen } = rayLength(r, dir.y);
            const len = min(rawLen, 400.0);
            const origin = vec3(0.0, r, 0.0);
            const throughput = vec3(1).toVar();
            const radiance = vec3(0).toVar();
            const previous = float(0).toVar();
            const STEPS = cfg.skyViewSteps;
            Loop({ start: int(1), end: int(STEPS + 1), type: 'int' }, ({ i }) => {
                const t = len.mul(pow(float(i).div(STEPS), 2.0));
                const dt = t.sub(previous);
                const p = origin.add(dir.mul(previous.add(t).mul(0.5)));
                previous.assign(t);
                const pr = length(p);
                const up = p.div(pr);
                const sunMuHere = dot(up, sunDir);
                const m = medium(pr.sub(u.uBottomRadius));
                const sunT = sampleTransmittance(pr, sunMuHere);
                const inscatter = sunT
                    .mul(m.scatteringR.mul(phaseR).add(m.scatteringM.mul(phaseM)))
                    .add(sampleMultiScatter(pr, sunMuHere).mul(m.scatteringR.add(m.scatteringM)));
                const stepT = exp(m.extinction.mul(dt).negate());
                radiance.addAssign(
                    throughput
                        .mul(inscatter)
                        .mul(vec3(1).sub(stepT))
                        .div(max(m.extinction, vec3(1e-6)))
                );
                throughput.mulAssign(stepT);
            });
            textureStore(skyViewTex, coord, vec4(radiance.mul(illuminance), 1.0)).toWriteOnly();
        })().compute(cfg.skyView.width * cfg.skyView.height);

        // --- the sky material ---
        const colorNode = Fn(() => {
            const dir = normalize(positionWorld.sub(cameraPosition));
            const sunDir = normalize(sunPosition);
            const r = u.uBottomRadius.add(observerAltitude);
            // Below the horizon: the horizon's colour, as in the GLSL twin.
            const zenith = acos(clamp(dir.y, cfg.horizonLift, 1.0));
            const hAngle = horizonAngle(r);
            const v = select(
                zenith.lessThan(hAngle),
                float(0.5).mul(float(1).sub(sqrt(max(0.0, float(1).sub(zenith.div(hAngle)))))),
                float(0.5).add(float(0.5).mul(sqrt(max(0.0, zenith.sub(hAngle).div(float(PI).sub(hAngle))))))
            );
            const dXZ = vec2(dir.x, dir.z);
            const sXZ = vec2(sunDir.x, sunDir.z);
            const valid = length(dXZ).greaterThan(1e-5).and(length(sXZ).greaterThan(1e-5));
            const cosAz = select(valid, dot(normalize(dXZ), normalize(sXZ)), float(1));
            const uv = vec2(acos(clamp(cosAz, -1.0, 1.0)).div(PI), v);
            const radiance = texture(skyViewTex, uv).rgb.toVar();
            const disc = smoothstep(cfg.sunDiscCos, cfg.sunDiscCos + 0.00002, dot(dir, sunDir));
            radiance.addAssign(illuminance.mul(sampleTransmittance(r, dir.y)).mul(disc).mul(cfg.sunDiscIntensity));
            return vec4(min(radiance.mul(exposure), vec3(maxRadiance)), 1.0);
        })();

        const material = /** @type {any} */ (new NodeMaterial());
        material.colorNode = colorNode;
        material.uniforms = { ...u, sunPosition, uSourceIlluminance: illuminance, uExposure: exposure, maxRadiance };
        applyAtmosphereSkyRenderState(material);
        this.material = material;
        this._gpu = {
            textures: { transmittance: transmittanceTex, multiScatter: multiScatterTex, skyView: skyViewTex },
            passes: { transmittance: transmittancePass, multiScatter: multiScatterPass, skyView: skyViewPass }
        };
    }

    /**
     * New aerosol/ozone parameters. Marks every LUT dirty only if they changed.
     * @param {import('../../sky/atmosphere-params.js').AtmosphereParams} params
     * @returns {boolean} Whether anything will be recomputed.
     */
    setParams(params) {
        const key = getAtmosphereParamsKey(params);
        if (key === this._paramsKey) return false;
        this._paramsKey = key;
        writeParams(this.params, params);
        this._baseDirty = true;
        this._viewDirty = true;
        return true;
    }

    /**
     * Where the scattering source is and how bright. The sky view is only
     * recomputed once the source moved past the threshold.
     * @param {{x: number, y: number, z: number}} direction Scene-space direction (Y up).
     * @param {number|[number, number, number]} illuminance
     */
    setSource(direction, illuminance = 1) {
        this.sunDirection.set(direction.x, direction.y, direction.z).normalize();
        if (Array.isArray(illuminance)) this.illuminance.set(...illuminance);
        else this.illuminance.setScalar(illuminance);
        const cfg = ATMOSPHERE_LUT_CONFIG;
        const moved = this.sunDirection.angleTo(this._viewSun) > THREE.MathUtils.degToRad(cfg.sunMoveThresholdDeg);
        const prev = Math.max(1e-6, this._viewIlluminance.length());
        const changed = Math.abs(this.illuminance.length() - prev) / prev > cfg.illuminanceThreshold;
        if (moved || changed || this._viewIlluminance.x < 0) this._viewDirty = true;
    }

    /** Mark every LUT stale although the inputs did not change (their textures were lost). */
    invalidate() {
        this._baseDirty = true;
        this._viewDirty = true;
    }

    /**
     * Run whichever passes are dirty. Cheap no-op when nothing changed.
     * @returns {{transmittance: boolean, multiScatter: boolean, skyView: boolean}}
     */
    update() {
        const ran = { transmittance: false, multiScatter: false, skyView: false };
        if (!this._ready) return ran;
        if (this._baseDirty) {
            this._run('transmittance');
            this._run('multiScatter');
            this.stats.transmittanceRuns++;
            this.stats.multiScatterRuns++;
            ran.transmittance = ran.multiScatter = true;
            this._baseDirty = false;
        }
        if (this._viewDirty) {
            this.sunMu.value = this.sunDirection.y;
            this._run('skyView');
            this.stats.skyViewRuns++;
            ran.skyView = true;
            this._viewSun.copy(this.sunDirection);
            this._viewIlluminance.copy(this.illuminance);
            this._viewDirty = false;
        }
        return ran;
    }

    /** @param {'transmittance'|'multiScatter'|'skyView'} name */
    _run(name) {
        if (this._gpu) {
            this.renderer.compute(this._gpu.passes[name]);
            return;
        }
        const { targets, passes, quad } = this._gl;
        const previous = this.renderer.getRenderTarget?.() ?? null;
        quad.material = passes[name];
        this.renderer.setRenderTarget(targets[name]);
        quad.render(this.renderer);
        this.renderer.setRenderTarget(previous);
    }

    getState() {
        return {
            backend: this.backend,
            ready: this._ready,
            paramsKey: this._paramsKey,
            sunDirection: this.sunDirection.toArray(),
            ...this.stats
        };
    }

    dispose() {
        if (this._gl) {
            for (const target of Object.values(this._gl.targets)) target.dispose();
            for (const pass of Object.values(this._gl.passes)) pass.dispose();
            this._gl.quad.dispose();
        }
        if (this._gpu) {
            for (const tex of Object.values(this._gpu.textures)) tex.dispose();
        }
        this.material?.dispose?.();
        this._ready = false;
    }
}

/**
 * Same render state as the analytic sky: inside-out, drawn first, no depth, no fog.
 * @param {THREE.Material & {fog?: boolean}} material
 */
function applyAtmosphereSkyRenderState(material) {
    material.side = THREE.BackSide;
    material.depthWrite = false;
    material.depthTest = false;
    material.fog = false;
    material.name = 'AetherAtmosphereSkyMaterial';
}
