# WebGPU Architecture

How the dual WebGL / WebGPU rendering path is organised, which files own which
backend, and which visual features differ between the two.

Backend selection happens once, at startup, in `src/webgpu/RendererFactory.js`
(capability probing in `WebGPUCapabilities.js`). `inspectWebGPUAdapter()` logs
adapter `info` / `features` / selected limits and rejects adapters that cannot
host the GPU particle path (storage-buffer / compute / 2K texture floors in
`GPU_PARTICLE_REQUIRED_LIMITS`) before `WebGPURenderer.init()`. Everything
downstream receives an `isWebGPU` flag; there is no per-frame branching on backend.

Context flags live on `DEFAULT_OPTIONS` in the factory: `preserveDrawingBuffer`
is false (photo capture is same-task `toBlob()`), `premultipliedAlpha`/`depth`
match across backends, and `logarithmicDepthBuffer` follows
`SCENE_LAYOUT.depth.mode`, which is now `'logarithmic'` on both backends.
The Three.js `Sky` addon was replaced by `src/webgpu/materials/SkyMaterial.js`
(Preetham, GLSL + TSL side by side): it neither tests nor writes depth (no
`gl_Position.z = w` trick, no `gl_FragDepth`), is drawn first via `renderOrder`,
and caps its radiance at `SKY_MATERIAL_CONFIG.maxRadiance` so the solar disc no
longer floods bloom. Hand-written GLSL shaders include the `LOG_DEPTH_*` chunks
from `src/shaders.js` so they sort correctly against built-in materials.
On medium and high tiers the dome's material is swapped for the Hillaire 2020
atmosphere (`src/atmosphere.js` → `src/webgpu/materials/AtmosphereLUT.js`).
Its three LUTs (transmittance 256×64, multiple scattering 32×32, sky view
192×108) are fragment passes into half-float `WebGLRenderTarget`s on WebGL
(GLSL in `shaders.js`) and TSL compute passes into `StorageTexture`s on
WebGPU; both read the same uniforms from `sky/atmosphere-params.js`. The LUT
sky material keeps the analytic sky's render state (no depth, drawn first,
radiance capped). Low keeps the Preetham material.
Reverse-Z is not used: Three r181's `WebGPURenderer` has no
`reversedDepthBuffer` option, so WebGPU runs log depth as well;
`aetherDebug.getRendererInfo()` reports `depthMode`, `logarithmicDepthBuffer`,
and `reversedDepthBuffer`. Camera far > sky scale > star-sphere radius
keeps a 2000-unit star sphere inside the frustum without colliding with the
sundial. The first native WebGL attempt sets `failIfMajorPerformanceCaveat: true`;
a software fallback forces the low quality tier for that session. `?test=1`
skips the caveat so SwiftShader visual baselines keep their captured quality.

---

## Two shapes of backend support

### 1. One class, two materials (the common case)

Clouds, stars, ground, sundial base/face and the moon are a single class that
builds a WebGL material in its constructor and swaps in a TSL node material from
an `async initWebGPU()` when the WebGPU backend is active.
`WeatherEffects.initWebGPU()` awaits all of them once, after renderer detection.

| Feature            | Class                                     | WebGL material                                      | WebGPU material                            |
| ------------------ | ----------------------------------------- | --------------------------------------------------- | ------------------------------------------ |
| Clouds             | `effects/cloud-system.js`                 | `createCloudMaterial` (`onBeforeCompile` injection) | `createCloudMaterialWebGPU` (TSL)          |
| Stars              | `effects/star-field.js`                   | `createStarFieldMaterial`                           | `createStarFieldMaterialWebGPU` (TSL)      |
| Milky Way          | `effects/milky-way.js`                    | `createMilkyWayMaterial`                            | `buildMilkyWayMaterialWebGPU` (TSL)        |
| Aurora             | `effects/aurora.js`                       | `createAuroraMaterial`                              | `buildAuroraMaterialWebGPU` (TSL)          |
| Ground             | `ground.js` / `effects/ground-effects.js` | `MeshStandardMaterial` + patches                    | `createGroundMaterialWebGPU` (TSL)         |
| Sundial snow/frost | `effects/material-patches.js`             | `onBeforeCompile` patches                           | `webgpu/materials/weather-node-patches.js` |
| Moon               | `moonPhase.js`                            | `createMoonMaterial`                                | `createMoonMaterialWebGPU`                 |

Materials in this group live in `src/webgpu/materials/`, one file per feature,
exporting both factories side by side.

Stars go one step further than a material swap. The catalog and planets are
`THREE.Points` on WebGL, but on WebGPU `StarField.initWebGPU()` replaces each with
one instanced `THREE.Sprite` (`count` = stars), because WebGPU point primitives are
always 1 px. The data geometry (`catalogGeometry`, `planetGeometry`) stays the
single source of truth: its `position` / `size` / `aColor` attributes become
`InstancedBufferAttribute`s over the same arrays and feed the sprite material's
`positionNode` / `sizeNode` / `colorNode`, so precession and planet refreshes
need no backend branch. `loadStarFieldNodeModules()` resolves `three/webgpu` +
`three/tsl` once; after that `buildStarFieldMaterialWebGPU()` is synchronous, so a
planet-set rebuild goes straight to sprites and a WebGL material never reaches the
WebGPU renderer. The filler field keeps its `Points` and quality-tier draw range.

### 2. Two classes, one per backend (particles)

**Rain, snow and splashes are the exception.** Their simulation, not just their
shading, differs by backend, so they are separate classes chosen by the factory
in `src/scene-objects.js` and injected into `WeatherEffects` as `gpuClasses`:

| Feature  | WebGL class (CPU simulation) | WebGPU class (TSL compute)     |
| -------- | ---------------------------- | ------------------------------ |
| Rain     | `effects/rain-system.js`     | `effects/gpu-rain-system.js`   |
| Snow     | `effects/snow-system.js`     | `effects/gpu-snow-system.js`   |
| Splashes | `effects/splash-system.js`   | `effects/gpu-splash-system.js` |

**TSL compute nodes are the canonical WebGPU particle path.** The `GPU*` classes
own their node materials directly — they do not go through
`src/webgpu/materials/`. Correspondingly, `RainMaterial.js` and
`SplashMaterial.js` export a WebGL factory only, and the WebGL `RainSystem` /
`SplashSystem` have no `initWebGPU()`: in WebGPU mode they are never constructed.
Do not add WebGPU material adapters for these — extend the compute systems instead.

`shaders/*.wgsl` are standalone experiments (issue #87) and are not wired into
either path.

---

## Feature parity

| Feature                   | WebGL                | WebGPU                  | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------- | -------------------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cloud volumetric lighting | ✅                   | ✅                      | Same sun forward-scatter / moon lobe / ambient / height-tint model, ported to TSL.                                                                                                                                                                                                                                                                                                                                                                                                       |
| Star twinkle              | ✅                   | ✅                      | Same position hash and twinkle curve.                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Star point size           | ✅ per-star `size`   | ✅ instanced sprites    | Catalog and planets are instanced sprites; filler stays 1 px. Three's WebGPU backend draws `THREE.Points` as 1-pixel primitives and ignores `sizeNode`, so `StarField.initWebGPU()` redraws the catalog and the planets as one instanced `THREE.Sprite` each, sized by `sizeNode ÷ screenDPR` to match `gl_PointSize`, with the sprite UV shaping the same soft disc as `gl_PointCoord`. The filler field (and the satellite layer) stay 1-px `Points` with size folded into brightness. |
| Rain / snow / splashes    | CPU (native kernels) | GPU compute             | Different simulations by design; the WebGPU path also gets a 5× particle budget at the high tier.                                                                                                                                                                                                                                                                                                                                                                                        |
| Heat shimmer              | ✅ `ShaderPass`      | ✅ TSL `PostProcessing` | Both behind the `setHeatShimmer` member of the `PostProcessingPipeline` contract.                                                                                                                                                                                                                                                                                                                                                                                                        |
| Bloom                     | ✅ `UnrealBloomPass` | ✅ `bloom()` node       |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Wet-ground reflection     | ✅                   | ✅                      | Screen-space sample of the reflection target.                                                                                                                                                                                                                                                                                                                                                                                                                                            |

`src/webgpu/PostProcessingPipeline.js` defines the `PostProcessingPipeline`
typedef: `render`, `setSize`, `setPixelRatio`, `setBloom`, `setHeatShimmer`,
`dispose`. Every branch — including the WebGPU fallback used when bloom setup
throws — returns all six, so call sites do not need to feature-detect.

---

## Testing

Playwright visual baselines run under SwiftShader, which is **WebGL-only**: the
WebGPU path is not exercised in CI, and WebGPU-specific regressions will not be
caught there. Node-level unit tests (`src/tests/webgpuMaterials.test.js`) cover
the parts that can run headless — that the TSL graphs build, and that the
backend split in `scene-objects.js` stays unambiguous. Anything beyond that needs
a manual pass in a WebGPU-capable browser; `?forceWebGL=1` forces the fallback
path for side-by-side comparison.
