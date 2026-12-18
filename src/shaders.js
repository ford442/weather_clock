import * as THREE from 'three';
import { ATMOSPHERE_MARCH } from './webgpu/materials/atmosphere-march.js';
import { createGLSLOps, glslFloat } from './webgpu/kernel-ops.js';
import { SKY_LAYER_SHADING, auroraKernel, horizonFadeKernel, milkyWayKernel } from './webgpu/materials/sky-kernels.js';

// src/shaders.js
// Aether Architect: Verified

/**
 * Logarithmic-depth glue for hand-written `ShaderMaterial`s. Built-in
 * materials get these chunks automatically; custom shaders have to opt in, or
 * they write linear depth while everything else writes log depth and the two
 * sort against each other wrongly (see `SCENE_LAYOUT.depth`). Every chunk is
 * guarded by `USE_LOGARITHMIC_DEPTH_BUFFER`, so it compiles to nothing when
 * the renderer runs linear depth.
 *
 * The vertex side avoids `#include <common>` (which `logdepthbuf_vertex`
 * needs for `isPerspectiveMatrix`) so it cannot clash with local helpers.
 */
export const LOG_DEPTH_VERTEX_PARS = `
#ifdef USE_LOGARITHMIC_DEPTH_BUFFER
varying float vFragDepth;
varying float vIsPerspective;
#endif
`;
export const LOG_DEPTH_VERTEX = `
#ifdef USE_LOGARITHMIC_DEPTH_BUFFER
    vFragDepth = 1.0 + gl_Position.w;
    vIsPerspective = projectionMatrix[2][3] == -1.0 ? 1.0 : 0.0;
#endif
`;
export const LOG_DEPTH_FRAGMENT_PARS = '#include <logdepthbuf_pars_fragment>\n';
export const LOG_DEPTH_FRAGMENT = '#include <logdepthbuf_fragment>\n';

export const rainVertexShader = `
uniform float uOpacity;
varying float vOpacity;

${LOG_DEPTH_VERTEX_PARS}
void main() {
    vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * mvPosition;
${LOG_DEPTH_VERTEX}    float dist = length(mvPosition.xyz);
    // Fade out if too close (< 1.0) or too far (> 30.0)
    // "Fade out close particles" - prompt requirement
    // Tuned for immersion: allow rain closer (1.0-4.0 fade)
    float alpha = smoothstep(1.0, 4.0, dist) * (1.0 - smoothstep(30.0, 50.0, dist));
    vOpacity = alpha * uOpacity;
}
`;

export const rainFragmentShader = `
uniform vec3 uColor;
varying float vOpacity;

${LOG_DEPTH_FRAGMENT_PARS}
void main() {
${LOG_DEPTH_FRAGMENT}
    gl_FragColor = vec4(uColor, vOpacity);
}
`;

export const splashVertexShader = `
attribute float life;
varying float vLife;

${LOG_DEPTH_VERTEX_PARS}
void main() {
    vLife = life;
    vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * mvPosition;
${LOG_DEPTH_VERTEX}
    // Attenuate size based on distance
    float dist = length(mvPosition.xyz);
    float size = 6.0 * (1.0 + (1.0 - life) * 1.0);
    gl_PointSize = size * (20.0 / max(dist, 1.0));
}
`;

export const splashFragmentShader = `
uniform vec3 uColor;
varying float vLife;

${LOG_DEPTH_FRAGMENT_PARS}
void main() {
${LOG_DEPTH_FRAGMENT}
    float alpha = vLife;
    if (alpha <= 0.0) discard;

    // Circular particle
    vec2 coord = gl_PointCoord - vec2(0.5);
    float len = length(coord);
    if(len > 0.5) discard;

    // Aether Architect: Ripple Effect (Hollow Ring)
    // Ring fades in at 0.25, fades out at 0.5
    float ripple = smoothstep(0.25, 0.35, len) - smoothstep(0.4, 0.5, len);
    // Center impact dot
    float center = 1.0 - smoothstep(0.0, 0.2, len);

    // Combine center and ripple
    float strength = max(ripple, center * 0.5);

    gl_FragColor = vec4(uColor, alpha * strength);
}
`;

// Cloud Shader Logic
// We will use onBeforeCompile to inject this into MeshBasicMaterial
export const cloudShaderInjection = {
    uniforms: {
        uSunPosition: { value: new THREE.Vector3(0, 100, 0) },
        uSunColor: { value: new THREE.Color(0xffffff) },
        uMoonPosition: { value: new THREE.Vector3(0, -100, 0) },
        uMoonColor: { value: new THREE.Color(0x000000) },
        uAmbientColor: { value: new THREE.Color(0xffffff) },
        uCloudColor: { value: new THREE.Color(0xffffff) } // Base cloud tint
    },
    /** @param {import('three').WebGLProgramParametersWithUniforms} shader */
    onBeforeCompile: (shader) => {
        // Link uniforms
        Object.assign(shader.uniforms, cloudShaderInjection.uniforms);

        // Inject Vertex Logic to pass World Position
        shader.vertexShader = shader.vertexShader.replace(
            '#include <common>',
            `
            #include <common>
            varying vec3 vWorldPosition;
            `
        );
        shader.vertexShader = shader.vertexShader.replace(
            '#include <project_vertex>',
            `
            vec4 myWorldPosition = vec4(transformed, 1.0);
            #ifdef USE_INSTANCING
                myWorldPosition = instanceMatrix * myWorldPosition;
            #endif
            myWorldPosition = modelMatrix * myWorldPosition;
            vWorldPosition = myWorldPosition.xyz;

            #include <project_vertex>
            `
        );

        // Inject Fragment Logic for Lighting
        shader.fragmentShader = shader.fragmentShader.replace(
            '#include <common>',
            `
            #include <common>
            varying vec3 vWorldPosition;
            uniform vec3 uSunPosition;
            uniform vec3 uSunColor;
            uniform vec3 uMoonPosition;
            uniform vec3 uMoonColor;
            uniform vec3 uAmbientColor;
            uniform vec3 uCloudColor;
            `
        );

        shader.fragmentShader = shader.fragmentShader.replace(
            '#include <map_fragment>',
            `
            #include <map_fragment>

            // --- Volumetric/Lighting Approximation ---
            vec3 viewDir = normalize(cameraPosition - vWorldPosition);

            // Sun Interaction
            vec3 sunDir = normalize(uSunPosition - vWorldPosition);
            float sunDot = dot(sunDir, viewDir);

            // Forward Scattering (Silver Lining) - when looking towards sun (dot > 0)
            // Higher power for sharper rim
            float sunScat = pow(max(0.0, sunDot), 12.0) * 1.5;

            // Back Scattering (Diffuse) - when sun is behind camera (dot < 0)
            // Clouds are bright when fully lit
            float sunDiff = 0.5 + 0.5 * max(0.0, dot(vec3(0.0, 1.0, 0.0), sunDir)); // Simple top-down fake

            // Combine Sun
            vec3 sunLight = uSunColor * (sunDiff * 0.4 + sunScat * 0.8 + 0.1);

            // Moon Interaction (Similar but weaker)
            vec3 moonDir = normalize(uMoonPosition - vWorldPosition);
            float moonDot = dot(moonDir, viewDir);
            float moonScat = pow(max(0.0, moonDot), 8.0) * 1.0;
            vec3 moonLight = uMoonColor * (0.1 + moonScat * 0.5);

            // Ambient
            vec3 ambient = uAmbientColor * 0.6; // Base ambient

            // Final Light
            vec3 totalLight = ambient + sunLight + moonLight;

            // Vertical gradient: top of cloud = bright highlight, base = blue-grey shadow.
            // Clouds are placed from y≈4 (stratus base) to y≈18 (cirrus top).
            // vertGrad = (y - minY) / (maxY - minY) = (y - 4.0) / (18.0 - 4.0)
            float vertGrad = clamp((vWorldPosition.y - 4.0) / 14.0, 0.0, 1.0);
            vec3 topHighlight = vec3(1.02, 1.02, 1.05);   // slight warm-white peak
            vec3 baseShadow   = vec3(0.72, 0.76, 0.88);   // cool blue-grey underside
            vec3 heightTint   = mix(baseShadow, topHighlight, vertGrad);

            // Apply to cloud (instance color already baked into diffuseColor.rgb by Three.js)
            diffuseColor.rgb *= uCloudColor * totalLight * heightTint;
            `
        );
    }
};

export const starFieldVertexShader = `
uniform float uTime;
uniform float uOpacity;
uniform float uHorizonRadius;
attribute float size;
attribute vec3 aColor;
varying float vOpacity;
varying vec3 vColor;

${LOG_DEPTH_VERTEX_PARS}
void main() {
    vec4 worldPosition = modelMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * viewMatrix * worldPosition;
${LOG_DEPTH_VERTEX}
#ifdef STAR_TWINKLE
    // Twinkle logic: Random offset based on position
    float random = sin(position.x * 12.9898 + position.y * 78.233 + position.z * 45.164);

    // Twinkle speed and intensity
    float twinkle = 0.7 + 0.3 * sin(uTime * 2.0 + random * 100.0);
#else
    // Satellites shine by reflected sunlight and move, so a position-hashed
    // twinkle would read as flicker.
    float twinkle = 1.0;
#endif

    // The catalog covers the whole celestial sphere, so half of it is underfoot
    // at any moment. Fade it out through the horizon instead of letting stars
    // shine up through the ground.
    float horizon = smoothstep(-0.03, 0.04, worldPosition.y / max(1.0, uHorizonRadius));

    vOpacity = uOpacity * twinkle * horizon;
    vColor = aColor;
    gl_PointSize = size;
}
`;

export const starFieldFragmentShader = `
varying float vOpacity;
varying vec3 vColor;
${LOG_DEPTH_FRAGMENT_PARS}
void main() {
${LOG_DEPTH_FRAGMENT}
    if (vOpacity <= 0.01) discard;

    // Circular soft point
    vec2 coord = gl_PointCoord - vec2(0.5);
    float dist = length(coord);
    if (dist > 0.5) discard;

    // Soft core
    float strength = 1.0 - (dist * 2.0);
    strength = pow(strength, 1.5);

    gl_FragColor = vec4(vColor, vOpacity * strength);
}
`;

/**
 * The Milky Way band. A ribbon on the star sphere, parented to the star
 * field's sky group; the texture carries the band's tint (rgb) and surface
 * brightness (a). Depth comes from the log-depth chunks like every other sky
 * shader — nothing here writes `gl_FragDepth` or pins `gl_Position.z`.
 */
/**
 * Vertex half shared by the Milky Way and the aurora: world position, uv, and
 * the horizon fade (kernel: webgpu/materials/sky-kernels.js#horizonFadeKernel).
 * @param {string} [extraDeclarations]
 * @param {string} [extraBody]
 */
function skyLayerVertexShader(extraDeclarations = '', extraBody = '') {
    const k = createGLSLOps({ prefix: '_h' });
    const horizon = horizonFadeKernel(k, k.input('worldPosition.y', 'float'), k.input('uHorizonRadius', 'float'));
    return `
uniform float uHorizonRadius;
${extraDeclarations}varying vec2 vUv;
varying float vHorizon;

${LOG_DEPTH_VERTEX_PARS}
void main() {
    vec4 worldPosition = modelMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * viewMatrix * worldPosition;
${LOG_DEPTH_VERTEX}
    vUv = uv;
${extraBody}${k.emit()}
    vHorizon = ${horizon.s};
}
`;
}

/** @param {ReturnType<typeof createGLSLOps>} k @param {{color: {s: string}, alpha: {s: string}}} out */
function skyLayerFragmentTail(k, out) {
    return `${k.emit()}
    if (${out.alpha.s} <= ${glslFloat(SKY_LAYER_SHADING.discardBelow)}) discard;
    gl_FragColor = vec4(${out.color.s}, ${out.alpha.s});`;
}

/** Generated from webgpu/materials/sky-kernels.js — edit the kernel, not this text. */
export const milkyWayVertexShader = skyLayerVertexShader();

export const milkyWayFragmentShader = (() => {
    const k = createGLSLOps();
    const out = milkyWayKernel(k, {
        bandColor: k.input('band.rgb', 'vec3'),
        bandAlpha: k.input('band.a', 'float'),
        uOpacity: k.input('uOpacity', 'float'),
        uIntensity: k.input('uIntensity', 'float'),
        horizon: k.input('vHorizon', 'float')
    });
    return `
uniform sampler2D uMap;
uniform float uOpacity;
uniform float uIntensity;
varying vec2 vUv;
varying float vHorizon;
${LOG_DEPTH_FRAGMENT_PARS}
void main() {
${LOG_DEPTH_FRAGMENT}
    vec4 band = texture2D(uMap, vUv);
${skyLayerFragmentTail(k, out)}
}
`;
})();

/**
 * The aurora curtain. Ribbons standing on the sky toward the geomagnetic pole,
 * in the local (alt/az) frame rather than the star field's equatorial group.
 * Shading lives in webgpu/materials/sky-kernels.js#auroraKernel (uv.x along a
 * ribbon, uv.y from the bright lower hem up into the red top, `aSeed`
 * decorrelating ribbons, `uTime` the travelling wave the CPU holds still under
 * reduced motion). Log depth only — no `gl_FragDepth`.
 */
export const auroraVertexShader = skyLayerVertexShader(
    'attribute float aSeed;\nvarying float vSeed;\n',
    '    vSeed = aSeed;\n'
);

export const auroraFragmentShader = (() => {
    const k = createGLSLOps();
    const out = auroraKernel(k, {
        u: k.input('vUv.x', 'float'),
        v: k.input('vUv.y', 'float'),
        seed: k.input('vSeed', 'float'),
        uTime: k.input('uTime', 'float'),
        uOpacity: k.input('uOpacity', 'float'),
        horizon: k.input('vHorizon', 'float')
    });
    return `
uniform float uOpacity;
uniform float uTime;
varying vec2 vUv;
varying float vSeed;
varying float vHorizon;
${LOG_DEPTH_FRAGMENT_PARS}
void main() {
${LOG_DEPTH_FRAGMENT}
${skyLayerFragmentTail(k, out)}
}
`;
})();

// ---------------------------------------------------------------------------
// Physically based atmosphere (Hillaire 2020). Lengths in km, coefficients in
// km⁻¹, exactly as `sky/atmosphere-params.js` produces them. The TSL twins
// live in `webgpu/materials/AtmosphereLUT.js`.
// ---------------------------------------------------------------------------

/** Uniforms and helpers shared by every atmosphere pass and the sky material. */
export const ATMOSPHERE_COMMON_GLSL = /* glsl */ `
uniform float uBottomRadius;
uniform float uTopRadius;
uniform vec3 uRayleighScattering;
uniform float uRayleighScaleHeight;
uniform vec3 uMieScattering;
uniform vec3 uMieAbsorption;
uniform float uMieScaleHeight;
uniform float uMieG;
uniform vec3 uOzoneAbsorption;
uniform float uOzoneCenter;
uniform float uOzoneHalfWidth;
uniform vec3 uGroundAlbedo;

const float ATMO_PI = 3.141592653589793;

struct AtmoMedium { vec3 scatteringR; vec3 scatteringM; vec3 extinction; };

AtmoMedium atmoMedium(float h) {
    h = max(h, 0.0);
    float rayleigh = exp(-h / uRayleighScaleHeight);
    float mie = exp(-h / uMieScaleHeight);
    float ozone = max(0.0, 1.0 - abs(h - uOzoneCenter) / uOzoneHalfWidth);
    AtmoMedium m;
    m.scatteringR = uRayleighScattering * rayleigh;
    m.scatteringM = uMieScattering * mie;
    m.extinction = m.scatteringR + m.scatteringM + uMieAbsorption * mie + uOzoneAbsorption * ozone;
    return m;
}

// Distance along (r, mu) to the sphere of the given radius; -1 if missed.
float atmoRaySphere(float r, float mu, float radius) {
    float disc = r * r * (mu * mu - 1.0) + radius * radius;
    if (disc < 0.0) return -1.0;
    float s = sqrt(disc);
    float t0 = -r * mu - s;
    float t1 = -r * mu + s;
    if (t0 > 0.0) return t0;
    return t1 > 0.0 ? t1 : -1.0;
}

// Length to the ground (hitGround = 1) or to the top of the atmosphere.
float atmoRayLength(float r, float mu, out float hitGround) {
    float ground = mu < 0.0 ? atmoRaySphere(r, mu, uBottomRadius) : -1.0;
    hitGround = ground > 0.0 ? 1.0 : 0.0;
    return ground > 0.0 ? ground : max(0.0, atmoRaySphere(r, mu, uTopRadius));
}

vec2 atmoTransmittanceUv(float r, float mu) {
    float H = sqrt(uTopRadius * uTopRadius - uBottomRadius * uBottomRadius);
    float rho = sqrt(max(0.0, r * r - uBottomRadius * uBottomRadius));
    float disc = r * r * (mu * mu - 1.0) + uTopRadius * uTopRadius;
    float d = max(0.0, -r * mu + sqrt(max(0.0, disc)));
    float dMin = uTopRadius - r;
    float dMax = rho + H;
    return vec2((d - dMin) / max(1e-4, dMax - dMin), rho / H);
}

// Unit square -> texel centres, so the edges of the LUT are sampled exactly.
vec2 atmoSubUv(vec2 uv, vec2 size) { return uv * (size - 1.0) / size + 0.5 / size; }
vec2 atmoUnitFromSubUv(vec2 uv, vec2 size) { return (uv - 0.5 / size) * size / (size - 1.0); }
`;

/** Transmittance lookup, for every pass after the first. */
export const ATMOSPHERE_TRANSMITTANCE_SAMPLE_GLSL = /* glsl */ `
uniform sampler2D uTransmittanceLut;
uniform vec2 uTransmittanceSize;
vec3 atmoTransmittance(float r, float mu) {
    vec2 uv = atmoTransmittanceUv(min(r, uTopRadius), mu);
    return texture2D(uTransmittanceLut, atmoSubUv(clamp(uv, 0.0, 1.0), uTransmittanceSize)).rgb;
}
`;

export const ATMOSPHERE_PASS_VERTEX = /* glsl */ `
varying vec2 vUv;
void main() {
    vUv = uv;
    gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

export const ATMOSPHERE_TRANSMITTANCE_FRAGMENT = /* glsl */ `
${ATMOSPHERE_COMMON_GLSL}
uniform vec2 uSize;
varying vec2 vUv;
void main() {
    vec2 unit = clamp(atmoUnitFromSubUv(vUv, uSize), 0.0, 1.0);
    float H = sqrt(uTopRadius * uTopRadius - uBottomRadius * uBottomRadius);
    float rho = H * unit.y;
    float r = sqrt(rho * rho + uBottomRadius * uBottomRadius);
    float dMin = uTopRadius - r;
    float dMax = rho + H;
    float d = dMin + unit.x * (dMax - dMin);
    float mu = d <= 0.0 ? 1.0 : clamp((H * H - rho * rho - d * d) / (2.0 * r * d), -1.0, 1.0);
    vec3 depth = vec3(0.0);
    float previous = 0.0;
    const int STEPS = ${ATMOSPHERE_MARCH.transmittanceSteps};
    for (int i = 1; i <= STEPS; i++) {
        float t = d * pow(float(i) / float(STEPS), 2.0);
        float mid = 0.5 * (previous + t);
        float h = sqrt(r * r + mid * mid + 2.0 * r * mu * mid) - uBottomRadius;
        depth += atmoMedium(h).extinction * (t - previous);
        previous = t;
    }
    gl_FragColor = vec4(exp(-depth), 1.0);
}
`;

export const ATMOSPHERE_MULTISCATTER_FRAGMENT = /* glsl */ `
${ATMOSPHERE_COMMON_GLSL}
${ATMOSPHERE_TRANSMITTANCE_SAMPLE_GLSL}
uniform vec2 uSize;
varying vec2 vUv;
void main() {
    vec2 unit = clamp(atmoUnitFromSubUv(vUv, uSize), 0.0, 1.0);
    float sunMu = unit.x * 2.0 - 1.0;
    float r = uBottomRadius + max(0.01, unit.y * (uTopRadius - uBottomRadius));
    vec3 sunDir = vec3(sqrt(max(0.0, 1.0 - sunMu * sunMu)), sunMu, 0.0);
    vec3 origin = vec3(0.0, r, 0.0);
    vec3 lum = vec3(0.0);
    vec3 fms = vec3(0.0);
    const int DIRS = ${ATMOSPHERE_MARCH.multiScatterDirections};
    const int STEPS = ${ATMOSPHERE_MARCH.multiScatterSteps};
    const float GOLDEN = 2.399963229728653;
    for (int k = 0; k < DIRS; k++) {
        float z = 1.0 - (2.0 * float(k) + 1.0) / float(DIRS);
        float ring = sqrt(max(0.0, 1.0 - z * z));
        float phi = GOLDEN * float(k);
        vec3 dir = vec3(ring * cos(phi), z, ring * sin(phi));
        float hitGround;
        float len = atmoRayLength(r, dir.y, hitGround);
        float dt = len / float(STEPS);
        vec3 throughput = vec3(1.0);
        for (int i = 0; i < STEPS; i++) {
            vec3 p = origin + dir * ((float(i) + 0.5) * dt);
            float pr = length(p);
            vec3 up = p / pr;
            AtmoMedium m = atmoMedium(pr - uBottomRadius);
            vec3 scattering = m.scatteringR + m.scatteringM;
            vec3 stepT = exp(-m.extinction * dt);
            vec3 sunT = atmoTransmittance(pr, dot(up, sunDir));
            vec3 safeExt = max(m.extinction, vec3(1e-6));
            vec3 integral = (vec3(1.0) - stepT) / safeExt;
            lum += throughput * sunT * scattering * integral / (4.0 * ATMO_PI);
            fms += throughput * scattering * integral;
            throughput *= stepT;
        }
        if (hitGround > 0.5) {
            vec3 p = origin + dir * len;
            vec3 up = normalize(p);
            float nDotL = max(0.0, dot(up, sunDir));
            lum += throughput * atmoTransmittance(uBottomRadius, nDotL) * nDotL * uGroundAlbedo / ATMO_PI;
        }
    }
    lum /= float(DIRS);
    fms /= float(DIRS);
    gl_FragColor = vec4(lum / max(vec3(1e-4), vec3(1.0) - fms), 1.0);
}
`;

/** Shared by the sky-view pass and the sky material: horizon-dense zenith mapping. */
export const ATMOSPHERE_SKYVIEW_MAPPING_GLSL = /* glsl */ `
float atmoHorizonAngle(float r) {
    return ATMO_PI - asin(clamp(uBottomRadius / r, 0.0, 1.0));
}
// viewZenith (radians) -> v
float atmoSkyViewV(float viewZenith, float horizonAngle) {
    if (viewZenith < horizonAngle) {
        return 0.5 * (1.0 - sqrt(max(0.0, 1.0 - viewZenith / horizonAngle)));
    }
    return 0.5 + 0.5 * sqrt(max(0.0, (viewZenith - horizonAngle) / (ATMO_PI - horizonAngle)));
}
float atmoSkyViewZenith(float v, float horizonAngle) {
    if (v < 0.5) {
        float c = 1.0 - 2.0 * v;
        return horizonAngle * (1.0 - c * c);
    }
    float c = 2.0 * v - 1.0;
    return horizonAngle + (ATMO_PI - horizonAngle) * c * c;
}
`;

export const ATMOSPHERE_SKYVIEW_FRAGMENT = /* glsl */ `
${ATMOSPHERE_COMMON_GLSL}
${ATMOSPHERE_TRANSMITTANCE_SAMPLE_GLSL}
${ATMOSPHERE_SKYVIEW_MAPPING_GLSL}
uniform sampler2D uMultiScatterLut;
uniform vec2 uMultiScatterSize;
uniform vec2 uSize;
uniform float uObserverAltitude;
uniform float uSunMu;
uniform vec3 uSourceIlluminance;
varying vec2 vUv;

vec3 atmoMultiScatter(float r, float sunMu) {
    vec2 uv = vec2(sunMu * 0.5 + 0.5, (r - uBottomRadius) / (uTopRadius - uBottomRadius));
    return texture2D(uMultiScatterLut, atmoSubUv(clamp(uv, 0.0, 1.0), uMultiScatterSize)).rgb;
}

float atmoHg(float c, float g) {
    float g2 = g * g;
    return (1.0 - g2) / (4.0 * ATMO_PI * pow(max(1e-4, 1.0 + g2 - 2.0 * g * c), 1.5));
}

void main() {
    vec2 unit = clamp(atmoUnitFromSubUv(vUv, uSize), 0.0, 1.0);
    float r = uBottomRadius + uObserverAltitude;
    float azimuth = unit.x * ATMO_PI;
    float zenith = atmoSkyViewZenith(unit.y, atmoHorizonAngle(r));
    vec3 dir = vec3(sin(zenith) * cos(azimuth), cos(zenith), sin(zenith) * sin(azimuth));
    vec3 sunDir = vec3(sqrt(max(0.0, 1.0 - uSunMu * uSunMu)), uSunMu, 0.0);
    float cosTheta = dot(dir, sunDir);
    float phaseR = 3.0 / (16.0 * ATMO_PI) * (1.0 + cosTheta * cosTheta);
    float phaseM = atmoHg(cosTheta, uMieG);

    float hitGround;
    float len = atmoRayLength(r, dir.y, hitGround);
    len = min(len, 400.0);
    const int STEPS = ${ATMOSPHERE_MARCH.skyViewSteps};
    vec3 origin = vec3(0.0, r, 0.0);
    vec3 throughput = vec3(1.0);
    vec3 radiance = vec3(0.0);
    float previous = 0.0;
    for (int i = 1; i <= STEPS; i++) {
        float t = len * pow(float(i) / float(STEPS), 2.0);
        float dt = t - previous;
        vec3 p = origin + dir * (0.5 * (previous + t));
        previous = t;
        float pr = length(p);
        vec3 up = p / pr;
        float sunMuHere = dot(up, sunDir);
        AtmoMedium m = atmoMedium(pr - uBottomRadius);
        vec3 sunT = atmoTransmittance(pr, sunMuHere);
        vec3 inscatter = sunT * (m.scatteringR * phaseR + m.scatteringM * phaseM)
            + atmoMultiScatter(pr, sunMuHere) * (m.scatteringR + m.scatteringM);
        vec3 stepT = exp(-m.extinction * dt);
        radiance += throughput * inscatter * (vec3(1.0) - stepT) / max(m.extinction, vec3(1e-6));
        throughput *= stepT;
    }
    gl_FragColor = vec4(radiance * uSourceIlluminance, 1.0);
}
`;

export const ATMOSPHERE_SKY_VERTEX = /* glsl */ `
varying vec3 vWorldPosition;
${LOG_DEPTH_VERTEX_PARS}
void main() {
    vec4 worldPosition = modelMatrix * vec4(position, 1.0);
    vWorldPosition = worldPosition.xyz;
    gl_Position = projectionMatrix * viewMatrix * worldPosition;
${LOG_DEPTH_VERTEX}
}
`;

export const ATMOSPHERE_SKY_FRAGMENT = /* glsl */ `
${ATMOSPHERE_COMMON_GLSL}
${ATMOSPHERE_TRANSMITTANCE_SAMPLE_GLSL}
${ATMOSPHERE_SKYVIEW_MAPPING_GLSL}
uniform sampler2D uSkyViewLut;
uniform vec3 sunPosition;
uniform vec3 uSourceIlluminance;
uniform float uObserverAltitude;
uniform float uExposure;
uniform float uSunDiscCos;
uniform float uSunDiscIntensity;
uniform float uHorizonLift;
uniform float maxRadiance;
varying vec3 vWorldPosition;
${LOG_DEPTH_FRAGMENT_PARS}
void main() {
${LOG_DEPTH_FRAGMENT}
    vec3 dir = normalize(vWorldPosition - cameraPosition);
    vec3 sunDir = normalize(sunPosition);
    float r = uBottomRadius + uObserverAltitude;
    // Below the horizon the dome shows the horizon's own colour (as the
    // analytic sky does): the scene's ground is drawn on top, not modelled here.
    float zenith = acos(clamp(dir.y, uHorizonLift, 1.0));
    vec2 dirXZ = dir.xz;
    vec2 sunXZ = sunDir.xz;
    float cosAz = (length(dirXZ) > 1e-5 && length(sunXZ) > 1e-5)
        ? dot(normalize(dirXZ), normalize(sunXZ)) : 1.0;
    vec2 uv = vec2(acos(clamp(cosAz, -1.0, 1.0)) / ATMO_PI, atmoSkyViewV(zenith, atmoHorizonAngle(r)));
    vec3 radiance = texture2D(uSkyViewLut, uv).rgb;
    // Solar (or lunar) disc, dimmed and reddened by the same transmittance.
    float disc = smoothstep(uSunDiscCos, uSunDiscCos + 0.00002, dot(dir, sunDir));
    radiance += disc * uSunDiscIntensity * uSourceIlluminance * atmoTransmittance(r, dir.y);
    gl_FragColor = vec4(min(radiance * uExposure, vec3(maxRadiance)), 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
}
`;
