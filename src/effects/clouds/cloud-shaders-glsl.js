/**
 * WebGL (GLSL ES 3) shaders for the volumetric clouds (#194), generated from
 * the kernels in `webgpu/materials/cloud-kernels.js` — the same kernels the
 * WebGPU node (`CloudVolumeNode.js`) builds TSL from and the unit tests run in
 * JS. This file only writes what a kernel cannot: the loops, the early-outs,
 * and the texture fetches.
 *
 * Three full-screen passes:
 * - march   (reduced resolution): low and mid ray-marched, high as one cirrus
 *   sample, lit with Beer–Powder + dual-lobe HG + multi-scatter octaves.
 * - resolve (reduced resolution): temporal accumulation of the blue-noise
 *   jittered march, reprojected and clamped to the current neighbourhood.
 * - composite (full resolution): the resolved clouds over the scene colour,
 *   clipped analytically wherever scene geometry is nearer than any cloud.
 */

import { bindGLSLInputs, createGLSLOps, glslFloat } from '../../webgpu/kernel-ops.js';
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

/** @typedef {import('../../webgpu/kernel-ops.js').GLSLType} GLSLType */
/** @typedef {import('../../webgpu/kernel-ops.js').GLSLValue} GLSLValue */

/**
 * @typedef {Object} CloudMarchOptions
 * @property {number} lowSteps
 * @property {number} midSteps
 * @property {number} lightSteps
 * @property {boolean} detail  Erode the low layer with the detail noise.
 * @property {boolean} aerial  Aerial perspective on each layer.
 */

/**
 * Generate a GLSL function whose body is a kernel.
 * @param {string} name
 * @param {GLSLType} returnType
 * @param {Array<[GLSLType, string]>} params
 * @param {(k: ReturnType<typeof createGLSLOps>, args: Record<string, GLSLValue>) => GLSLValue|number} body
 */
function kernelFunction(name, returnType, params, body) {
    const k = createGLSLOps({ prefix: `_${name}` });
    const args = bindGLSLInputs(k, Object.fromEntries(params.map(([type, param]) => [param, type])));
    const result = body(k, args);
    const value = typeof result === 'number' ? glslFloat(result) : result.s;
    const signature = params.map(([type, param]) => `${type} ${param}`).join(', ');
    return `${returnType} ${name}(${signature}) {\n${k.emit()}\n    return ${value};\n}`;
}

/**
 * Emit a kernel inline: statements, then `type name = value;` for each output.
 * @param {string} prefix
 * @param {Record<string, GLSLType>} inputs
 * @param {(k: ReturnType<typeof createGLSLOps>, args: Record<string, GLSLValue>) => Record<string, GLSLValue|number>} body
 * @param {string} [indent]
 */
function kernelInline(prefix, inputs, body, indent = '        ') {
    const k = createGLSLOps({ prefix });
    const outputs = body(k, bindGLSLInputs(k, inputs));
    const lines = [...k.statements];
    for (const [name, value] of Object.entries(outputs)) {
        if (typeof value === 'number') lines.push(`float ${name} = ${glslFloat(value)};`);
        else lines.push(`${value.type} ${name} = ${value.s};`);
    }
    return lines.map((line) => indent + line).join('\n');
}

const FULLSCREEN_VERTEX = /* glsl */ `
varying vec2 vUv;
void main() {
    vUv = uv;
    gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

/** Uniforms every pass needs to rebuild the view ray and the scene distance. */
const RAY_UNIFORMS = /* glsl */ `
uniform sampler2D uDepth;
uniform mat4 uInvProjection;
uniform mat4 uCameraWorld;
uniform vec3 uCameraPos;
uniform float uLogDepthBufFC;
uniform float uCurvature;
uniform float uNearStart;
uniform float uNearEnd;
uniform float uFadeStart;
uniform float uMaxDistance;
uniform vec3 uLowBase;
uniform vec3 uLowTop;
uniform float uMidBase;
uniform float uMidTop;
uniform float uHighBase;
uniform float uHighTop;
`;

/** Ray helpers: view-space direction for a uv, and the scene's distance along it from log depth. */
const RAY_FUNCTIONS = /* glsl */ `
vec3 viewRay(vec2 uv) {
    vec4 farPoint = uInvProjection * vec4(uv * 2.0 - 1.0, 1.0, 1.0);
    return normalize(farPoint.xyz / farPoint.w);
}
float sceneDistance(vec2 uv, vec3 viewDir) {
    float depth = texture(uDepth, uv).x;
    if (depth >= 0.99999) return 1.0e9;
    // Logarithmic depth: depth = log2(1 + w) / log2(far + 1).
    float w = exp2(depth * uLogDepthBufFC) - 1.0;
    return w / max(-viewDir.z, 1.0e-4);
}
`;

/**
 * The analytic distance at which a ray could first meet any cloud: the
 * composite clips there and the resolve reprojects there.
 */
function firstCloudFunction() {
    return kernelFunction(
        'firstCloudDistance',
        'float',
        [
            ['vec3', 'o'],
            ['vec3', 'd']
        ],
        (k, a) => {
            const lowBase = k.min(
                k.min(k.x(k.input('uLowBase', 'vec3')), k.y(k.input('uLowBase', 'vec3'))),
                k.z(k.input('uLowBase', 'vec3'))
            );
            const lowTop = k.max(
                k.max(k.x(k.input('uLowTop', 'vec3')), k.y(k.input('uLowTop', 'vec3'))),
                k.z(k.input('uLowTop', 'vec3'))
            );
            const curvature = k.input('uCurvature', 'float');
            const tMin = k.input('uNearStart', 'float');
            const tMax = k.input('uMaxDistance', 'float');
            const low = layerIntervalKernel(k, a.o, a.d, lowBase, lowTop, curvature, tMin, tMax);
            const mid = layerIntervalKernel(
                k,
                a.o,
                a.d,
                k.input('uMidBase', 'float'),
                k.input('uMidTop', 'float'),
                curvature,
                tMin,
                tMax
            );
            const high = layerIntervalKernel(
                k,
                a.o,
                a.d,
                k.input('uHighBase', 'float'),
                k.input('uHighTop', 'float'),
                curvature,
                tMin,
                tMax
            );
            const big = 1.0e9;
            const lowStart = k.select(k.lt(low.start, low.end), low.start, big);
            const midStart = k.select(k.lt(mid.start, mid.end), mid.start, big);
            const highStart = k.select(k.lt(high.start, high.end), high.start, big);
            return k.min(k.min(lowStart, midStart), highStart);
        }
    );
}

/** Uniforms of the cloud field itself: what the march and the shadow both sample. */
const FIELD_UNIFORMS = /* glsl */ `
uniform highp sampler3D uNoise;
uniform float uOverlap;
uniform vec3 uLightDir;
uniform vec3 uLowCoverage;
uniform vec3 uLowConvective;
uniform vec3 uLowOffset;
uniform float uLowSigma;
uniform vec3 uMidCoverage;
uniform vec3 uMidConvective;
uniform vec3 uMidOffset;
uniform float uMidSigma;
uniform vec3 uHighCoverage;
uniform vec2 uHighOffset;
uniform vec2 uJetDir;
uniform float uHighSigma;
`;

/**
 * GLSL helpers for the field, generated from the kernels: zone weights, shell
 * height and crossing, the layer noise fetches, base and cirrus density.
 * @param {typeof CLOUD_SHADING} s
 */
function fieldFunctions(s) {
    const lowTile = glslFloat(s.lowTile);
    const lowVertical = glslFloat(s.lowTile / s.lowVerticalScale);
    const midTile = glslFloat(s.midTile);
    const midVertical = glslFloat(s.midTile / s.midVerticalScale);

    const zoneFn = kernelFunction('zoneWeights', 'vec3', [['vec3', 'p']], (k, a) =>
        zoneWeightsKernel(k, zoneCoordinateKernel(k, a.p, s), k.input('uOverlap', 'float'), s)
    );
    const heightFn = kernelFunction('shellHeight', 'float', [['vec3', 'p']], (k, a) =>
        shellHeightKernel(k, a.p, k.input('uCurvature', 'float'))
    );
    /** Base (no detail) density: the light march's and the shadow's sample. */
    const baseDensityFn = kernelFunction(
        'baseDensity',
        'float',
        [
            ['vec4', 'n'],
            ['float', 'hn'],
            ['float', 'coverage'],
            ['float', 'convective']
        ],
        (k, a) =>
            layerDensityKernel(
                k,
                {
                    n0: k.x(a.n),
                    n1: k.y(a.n),
                    n2: k.z(a.n),
                    n3: k.expr('float', `${a.n.s}.w`),
                    hn: a.hn,
                    coverage: a.coverage,
                    convective: a.convective,
                    ice: 0
                },
                s
            ).base
    );
    const cirrusFn = kernelFunction(
        'cirrusDensity',
        'float',
        [
            ['vec4', 'n'],
            ['float', 'coverage']
        ],
        (k, a) => cirrusDensityKernel(k, { n0: k.x(a.n), n1: k.y(a.n), coverage: a.coverage })
    );
    const crossingFn = kernelFunction(
        'shellCrossing',
        'float',
        [
            ['vec3', 'o'],
            ['vec3', 'd'],
            ['float', 'height']
        ],
        (k, a) => {
            const c = shellCrossingKernel(k, a.o, a.d, a.height, k.input('uCurvature', 'float'));
            // From below the far root; from above the near one (if the ray comes down to it).
            return k.select(c.inside, c.far, k.select(c.hit, c.near, -1));
        }
    );
    return `${zoneFn}
${heightFn}
${baseDensityFn}
${cirrusFn}
${crossingFn}

vec4 lowNoise(vec3 p, float h) {
    return texture(uNoise, vec3((p.x + uLowOffset.x) / ${lowTile}, (h + uLowOffset.y) / ${lowVertical}, (p.z + uLowOffset.z) / ${lowTile}));
}
vec4 midNoise(vec3 p, float h) {
    return texture(uNoise, vec3((p.x + uMidOffset.x) / ${midTile}, (h + uMidOffset.y) / ${midVertical}, (p.z + uMidOffset.z) / ${midTile}));
}
/** Cirrus density at a point on the high shell: Worley streaks stretched along the jet. */
float cirrusAt(vec3 p, float coverage) {
    vec2 q = p.xz + uHighOffset;
    vec2 jet = normalize(uJetDir);
    vec2 streak = vec2(dot(q, jet) / ${glslFloat(s.highAlongTile)}, dot(q, vec2(-jet.y, jet.x)) / ${glslFloat(s.highAcrossTile)});
    return cirrusDensity(texture(uNoise, vec3(streak, 0.37)), coverage);
}
`;
}

/**
 * Cloud shadow at a world point: the transmittance of direct light through
 * each layer where the light ray crosses its middle (`layerShadowKernel`).
 * @param {typeof CLOUD_SHADING} s
 */
function shadowFunction(s) {
    const layerShadowFn = kernelFunction(
        'layerShadow',
        'float',
        [
            ['float', 'density'],
            ['float', 'thickness'],
            ['float', 'sigma'],
            ['float', 'lightY']
        ],
        (k, a) => layerShadowKernel(k, { density: a.density, thickness: a.thickness, sigma: a.sigma, lightY: a.lightY })
    );
    return `${layerShadowFn}

float cloudShadow(vec3 p) {
    vec3 L = uLightDir;
    float T = 1.0;
    vec3 wp = zoneWeights(p);
    float lowBase = dot(wp, uLowBase);
    float lowTop = dot(wp, uLowTop);
    float sLow = shellCrossing(p, L, mix(lowBase, lowTop, ${glslFloat(s.shadowLowHeight)}));
    if (sLow > 0.0 && dot(uLowCoverage, vec3(1.0)) > 0.001) {
        vec3 q = p + L * sLow;
        vec3 w = zoneWeights(q);
        float d = baseDensity(lowNoise(q, shellHeight(q)), ${glslFloat(s.shadowLowHeight)}, dot(w, uLowCoverage), dot(w, uLowConvective));
        T *= layerShadow(d, lowTop - lowBase, uLowSigma, L.y);
    }
    float sMid = shellCrossing(p, L, 0.5 * (uMidBase + uMidTop));
    if (sMid > 0.0 && dot(uMidCoverage, vec3(1.0)) > 0.001) {
        vec3 q = p + L * sMid;
        vec3 w = zoneWeights(q);
        float d = baseDensity(midNoise(q, shellHeight(q)), 0.5, dot(w, uMidCoverage), dot(w, uMidConvective));
        T *= layerShadow(d, uMidTop - uMidBase, uMidSigma, L.y);
    }
    float sHigh = shellCrossing(p, L, 0.5 * (uHighBase + uHighTop));
    if (sHigh > 0.0 && dot(uHighCoverage, vec3(1.0)) > 0.001) {
        vec3 q = p + L * sHigh;
        T *= layerShadow(cirrusAt(q, dot(zoneWeights(q), uHighCoverage)), uHighTop - uHighBase, uHighSigma, L.y);
    }
    return T;
}
`;
}

/**
 * The ray-march fragment shader.
 * @param {CloudMarchOptions} options
 * @param {typeof CLOUD_SHADING} [s]
 */
export function buildCloudMarchFragment(options, s = CLOUD_SHADING) {
    const detailTile = glslFloat(s.lowDetailTile);

    const intervalFn = kernelFunction(
        'layerInterval',
        'vec2',
        [
            ['vec3', 'o'],
            ['vec3', 'd'],
            ['float', 'base'],
            ['float', 'top'],
            ['float', 'tMin'],
            ['float', 'tMax']
        ],
        (k, a) => {
            const r = layerIntervalKernel(k, a.o, a.d, a.base, a.top, k.input('uCurvature', 'float'), a.tMin, a.tMax);
            return k.vec2(r.start, r.end);
        }
    );
    const fadeFn = kernelFunction('distanceFade', 'float', [['float', 't']], (k, a) =>
        distanceFadeKernel(k, a.t, {
            nearStart: k.input('uNearStart', 'float'),
            nearEnd: k.input('uNearEnd', 'float'),
            fadeStart: k.input('uFadeStart', 'float'),
            maxDistance: k.input('uMaxDistance', 'float')
        })
    );
    const detailDensityFn = kernelFunction(
        'detailDensity',
        'float',
        [
            ['vec4', 'n'],
            ['vec4', 'dn'],
            ['float', 'hn'],
            ['float', 'coverage'],
            ['float', 'convective'],
            ['float', 'ice']
        ],
        (k, a) =>
            layerDensityKernel(
                k,
                {
                    n0: k.x(a.n),
                    n1: k.y(a.n),
                    n2: k.z(a.n),
                    n3: k.expr('float', `${a.n.s}.w`),
                    d1: k.y(a.dn),
                    d2: k.z(a.dn),
                    d3: k.expr('float', `${a.dn.s}.w`),
                    hn: a.hn,
                    coverage: a.coverage,
                    convective: a.convective,
                    ice: a.ice
                },
                s
            ).density
    );
    const energyFn = kernelFunction(
        'lightEnergy',
        'float',
        [
            ['float', 'tauLight'],
            ['float', 'cosTheta'],
            ['float', 'localDensity']
        ],
        (k, a) =>
            lightEnergyKernel(k, { tauLight: a.tauLight, cosTheta: a.cosTheta, localDensity: a.localDensity }, 3, s)
    );
    const scatterFn = kernelFunction(
        'sampleScattering',
        'vec3',
        [
            ['vec3', 'lightColor'],
            ['float', 'energy'],
            ['vec3', 'ambient'],
            ['float', 'hn'],
            ['vec3', 'tint'],
            ['float', 'density'],
            ['float', 'sigma']
        ],
        (k, a) =>
            sampleScatteringKernel(
                k,
                {
                    lightColor: a.lightColor,
                    energy: a.energy,
                    ambient: a.ambient,
                    hn: a.hn,
                    tint: a.tint,
                    density: a.density,
                    sigma: a.sigma
                },
                s
            )
    );
    const aerialFn = kernelFunction(
        'aerial',
        'vec3',
        [
            ['vec3', 'color'],
            ['float', 'alpha'],
            ['float', 'distance']
        ],
        (k, a) =>
            aerialPerspectiveKernel(k, {
                color: a.color,
                alpha: a.alpha,
                distance: a.distance,
                fogColor: k.input('uFogColor', 'vec3'),
                fogDensity: k.input('uFogDensity', 'float')
            })
    );
    const cirrusEnergyFn = kernelFunction(
        'cirrusEnergy',
        'float',
        [
            ['float', 'tau'],
            ['float', 'cosTheta']
        ],
        (k, a) => cirrusEnergyKernel(k, { tau: a.tau, cosTheta: a.cosTheta }, s)
    );

    /**
     * The integration step, inline (vec3 + float outputs).
     * @param {string} prefix
     */
    const integrate = (/** @type {string} */ prefix) =>
        kernelInline(
            `_${prefix}I`,
            { [`${prefix}S`]: 'vec3', [`${prefix}SigmaT`]: 'float', [`${prefix}Ds`]: 'float' },
            (k, a) => {
                const r = integrateStepKernel(k, {
                    scattering: a[`${prefix}S`],
                    sigmaT: a[`${prefix}SigmaT`],
                    ds: a[`${prefix}Ds`]
                });
                return { [`${prefix}Integrated`]: r.integrated, [`${prefix}Step`]: r.transmittance };
            },
            '                    '
        );

    const lightSteps = Math.max(1, options.lightSteps | 0);

    return /* glsl */ `
precision highp float;
precision highp sampler3D;

#define LOW_STEPS ${Math.max(1, options.lowSteps | 0)}
#define MID_STEPS ${Math.max(1, options.midSteps | 0)}
#define LIGHT_STEPS ${lightSteps}

varying vec2 vUv;

${RAY_UNIFORMS}
${FIELD_UNIFORMS}
uniform sampler2D uBlueNoise;
uniform float uBlueNoiseSize;
uniform float uFrameJitter;
uniform vec3 uLightLow;
uniform vec3 uLightMid;
uniform vec3 uLightHigh;
uniform vec3 uAmbient;
uniform vec3 uTintPast;
uniform vec3 uTintCurrent;
uniform vec3 uTintFuture;
uniform vec3 uLowIce;
uniform float uLightStep;
uniform vec3 uFogColor;
uniform float uFogDensity;

${RAY_FUNCTIONS}
${fieldFunctions(s)}
${intervalFn}
${fadeFn}
${detailDensityFn}
${energyFn}
${scatterFn}
${aerialFn}
${cirrusEnergyFn}

void main() {
    vec3 viewDir = viewRay(vUv);
    vec3 dir = normalize(mat3(uCameraWorld) * viewDir);
    vec3 origin = uCameraPos;
    float tMax = min(sceneDistance(vUv, viewDir), uMaxDistance);
    float jitter = fract(texelFetch(uBlueNoise, ivec2(mod(gl_FragCoord.xy, uBlueNoiseSize)), 0).r + uFrameJitter);
    float cosTheta = dot(dir, uLightDir);
    float tMin = uNearStart;

    vec3 color = vec3(0.0);
    float transmittance = 1.0;

    // ── Low layer: cumulus / stratus, ray-marched with detail erosion ──
    float lowBaseMin = min(min(uLowBase.x, uLowBase.y), uLowBase.z);
    float lowTopMax = max(max(uLowTop.x, uLowTop.y), uLowTop.z);
    vec2 lowSpan = layerInterval(origin, dir, lowBaseMin, lowTopMax, tMin, tMax);
    if (lowSpan.y > lowSpan.x && dot(uLowCoverage, vec3(1.0)) > 0.001) {
        float ds = (lowSpan.y - lowSpan.x) / float(LOW_STEPS);
        float t = lowSpan.x + ds * jitter;
        vec3 layerColor = vec3(0.0);
        float layerT = 1.0;
        float depthSum = 0.0;
        float depthWeight = 0.0;
        for (int i = 0; i < LOW_STEPS; i++) {
            if (t > lowSpan.y || layerT < 0.02) break;
            vec3 p = origin + dir * t;
            float h = shellHeight(p);
            vec3 w = zoneWeights(p);
            float base = dot(w, uLowBase);
            float top = dot(w, uLowTop);
            float hn = (h - base) / max(top - base, 0.05);
            float coverage = dot(w, uLowCoverage);
            if (hn > 0.0 && hn < 1.0 && coverage > 0.002) {
                float convective = dot(w, uLowConvective);
                vec4 n = lowNoise(p, h);
                float density = baseDensity(n, hn, coverage, convective);
                if (density > 0.002) {
${
    options.detail
        ? `                    vec4 dn = texture(uNoise, (p + uLowOffset * 1.35) / ${detailTile});
                    density = detailDensity(n, dn, hn, coverage, convective, dot(w, uLowIce));`
        : ''
}
                    density *= distanceFade(t);
                    // Light march toward the sun or moon, base noise only.
                    float tau = 0.0;
                    float lt = 0.0;
                    float lstep = uLightStep;
                    for (int j = 0; j < LIGHT_STEPS; j++) {
                        lt += lstep;
                        vec3 lp = p + uLightDir * (lt - lstep * 0.5);
                        float lh = shellHeight(lp);
                        float lhn = (lh - base) / max(top - base, 0.05);
                        tau += baseDensity(lowNoise(lp, lh), lhn, coverage, convective) * uLowSigma * lstep;
                        lstep *= 1.8;
                    }
                    vec3 tint = w.x * uTintPast + w.y * uTintCurrent + w.z * uTintFuture;
                    float energy = lightEnergy(tau, cosTheta, density * uLowSigma);
                    vec3 lowS = sampleScattering(uLightLow, energy, uAmbient, hn, tint, density, uLowSigma);
                    float lowSigmaT = density * uLowSigma;
                    float lowDs = ds;
${integrate('low')}
                    layerColor += layerT * lowIntegrated;
                    float absorbed = layerT * (1.0 - lowStep);
                    depthSum += t * absorbed;
                    depthWeight += absorbed;
                    layerT *= lowStep;
                }
            }
            t += ds;
        }
${
    options.aerial
        ? `        if (depthWeight > 0.0) layerColor = aerial(layerColor, 1.0 - layerT, depthSum / depthWeight);`
        : ''
}
        color += transmittance * layerColor;
        transmittance *= layerT;
    }

    // ── Mid layer: altocumulus / altostratus, fewer steps, no detail ──
    vec2 midSpan = layerInterval(origin, dir, uMidBase, uMidTop, tMin, tMax);
    if (transmittance > 0.02 && midSpan.y > midSpan.x && dot(uMidCoverage, vec3(1.0)) > 0.001) {
        float ds = (midSpan.y - midSpan.x) / float(MID_STEPS);
        float t = midSpan.x + ds * jitter;
        vec3 layerColor = vec3(0.0);
        float layerT = 1.0;
        float depthSum = 0.0;
        float depthWeight = 0.0;
        for (int i = 0; i < MID_STEPS; i++) {
            if (t > midSpan.y || layerT < 0.02) break;
            vec3 p = origin + dir * t;
            float h = shellHeight(p);
            vec3 w = zoneWeights(p);
            float hn = (h - uMidBase) / (uMidTop - uMidBase);
            float coverage = dot(w, uMidCoverage);
            if (hn > 0.0 && hn < 1.0 && coverage > 0.002) {
                float convective = dot(w, uMidConvective);
                float density = baseDensity(midNoise(p, h), hn, coverage, convective) * distanceFade(t);
                if (density > 0.002) {
                    float tau = 0.0;
                    float lstep = uLightStep * 1.5;
                    for (int j = 0; j < 2; j++) {
                        vec3 lp = p + uLightDir * (lstep * (float(j) + 0.5));
                        float lh = shellHeight(lp);
                        tau += baseDensity(midNoise(lp, lh), (lh - uMidBase) / (uMidTop - uMidBase), coverage, convective) * uMidSigma * lstep;
                    }
                    vec3 tint = w.x * uTintPast + w.y * uTintCurrent + w.z * uTintFuture;
                    float energy = lightEnergy(tau, cosTheta, density * uMidSigma);
                    vec3 midS = sampleScattering(uLightMid, energy, uAmbient, hn, tint, density, uMidSigma);
                    float midSigmaT = density * uMidSigma;
                    float midDs = ds;
${integrate('mid')}
                    layerColor += layerT * midIntegrated;
                    float absorbed = layerT * (1.0 - midStep);
                    depthSum += t * absorbed;
                    depthWeight += absorbed;
                    layerT *= midStep;
                }
            }
            t += ds;
        }
${
    options.aerial
        ? `        if (depthWeight > 0.0) layerColor = aerial(layerColor, 1.0 - layerT, depthSum / depthWeight);`
        : ''
}
        color += transmittance * layerColor;
        transmittance *= layerT;
    }

    // ── High layer: cirrus as one sample where the ray crosses the shell ──
    float highMid = 0.5 * (uHighBase + uHighTop);
    float tHigh = shellCrossing(origin, dir, highMid);
    if (transmittance > 0.02 && tHigh > tMin && tHigh < tMax && dot(uHighCoverage, vec3(1.0)) > 0.001) {
        vec3 p = origin + dir * tHigh;
        vec3 w = zoneWeights(p);
        float density = cirrusAt(p, dot(w, uHighCoverage)) * distanceFade(tHigh);
        if (density > 0.002) {
            vec3 normal = normalize(vec3(p.x / uCurvature, 1.0, p.z / uCurvature));
            float path = min((uHighTop - uHighBase) / max(abs(dot(dir, normal)), 0.06), ${glslFloat(s.cirrusMaxPath)});
            vec3 tint = w.x * uTintPast + w.y * uTintCurrent + w.z * uTintFuture;
            float energy = cirrusEnergy(density * uHighSigma * path, cosTheta);
            vec3 highS = sampleScattering(uLightHigh, energy, uAmbient, 0.85, tint, density, uHighSigma);
            float highSigmaT = density * uHighSigma;
            float highDs = path;
${integrate('high')}
${options.aerial ? `            highIntegrated = aerial(highIntegrated, 1.0 - highStep, tHigh);` : ''}
            color += transmittance * highIntegrated;
            transmittance *= highStep;
        }
    }

    gl_FragColor = vec4(color, 1.0 - transmittance);
}
`;
}

/** The temporal resolve fragment shader. */
export function buildCloudResolveFragment() {
    return /* glsl */ `
precision highp float;

varying vec2 vUv;

${RAY_UNIFORMS}
uniform sampler2D uCurrent;
uniform sampler2D uHistory;
uniform vec2 uTexel;
uniform float uBlend;
uniform float uHistoryValid;
uniform mat4 uPrevViewProjection;

${RAY_FUNCTIONS}
${firstCloudFunction()}

void main() {
    vec4 current = texture(uCurrent, vUv);
    vec4 lo = current;
    vec4 hi = current;
    for (int y = -1; y <= 1; y++) {
        for (int x = -1; x <= 1; x++) {
            vec4 s = texture(uCurrent, vUv + vec2(float(x), float(y)) * uTexel);
            lo = min(lo, s);
            hi = max(hi, s);
        }
    }
    vec3 viewDir = viewRay(vUv);
    vec3 dir = normalize(mat3(uCameraWorld) * viewDir);
    // Reproject at the cloud's first possible distance (or the scene, if nearer).
    float tCloud = firstCloudDistance(uCameraPos, dir);
    float tRep = min(sceneDistance(vUv, viewDir), min(tCloud, uMaxDistance));
    vec4 prev = uPrevViewProjection * vec4(uCameraPos + dir * tRep, 1.0);
    vec2 prevUv = prev.xy / max(prev.w, 1.0e-4) * 0.5 + 0.5;
    bool valid = uHistoryValid > 0.5 && prev.w > 0.0 && all(greaterThanEqual(prevUv, vec2(0.0))) && all(lessThanEqual(prevUv, vec2(1.0)));
    vec4 history = clamp(texture(uHistory, prevUv), lo, hi);
    gl_FragColor = valid ? mix(history, current, uBlend) : current;
}
`;
}

/**
 * The full-resolution composite fragment shader: cloud shadows on the scene's
 * geometry (the dial, the ground), then the resolved clouds over it.
 * @param {typeof CLOUD_SHADING} [s]
 */
export function buildCloudCompositeFragment(s = CLOUD_SHADING) {
    return /* glsl */ `
precision highp float;
precision highp sampler3D;

varying vec2 vUv;

${RAY_UNIFORMS}
${FIELD_UNIFORMS}
uniform sampler2D tDiffuse;
uniform sampler2D uClouds;
uniform float uOpacity;
uniform float uShadowStrength;
uniform float uShadowDirect;

${RAY_FUNCTIONS}
${firstCloudFunction()}
${fieldFunctions(s)}
${shadowFunction(s)}

void main() {
    vec4 scene = texture(tDiffuse, vUv);
    vec4 cloud = texture(uClouds, vUv) * uOpacity;
    vec3 viewDir = viewRay(vUv);
    vec3 dir = normalize(mat3(uCameraWorld) * viewDir);
    float sceneT = sceneDistance(vUv, viewDir);
    vec3 color = scene.rgb;
    // Shadow: only the direct share of the light is blocked; the sky's ambient still lands.
    float shade = uShadowStrength * uShadowDirect;
    if (shade > 0.001 && sceneT < 1.0e8) {
        color *= 1.0 - shade * (1.0 - cloudShadow(uCameraPos + dir * sceneT));
    }
    // Geometry nearer than any cloud could be keeps its own edge, crisp at full resolution.
    float keep = step(firstCloudDistance(uCameraPos, dir), sceneT);
    gl_FragColor = vec4(color * (1.0 - cloud.a * keep) + cloud.rgb * keep, scene.a);
}
`;
}

export { FULLSCREEN_VERTEX };
