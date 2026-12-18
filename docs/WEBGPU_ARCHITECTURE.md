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

## One class per feature

### Materials: one class, two materials

Clouds, stars, ground, sundial base/face and the moon are a single class that
builds a WebGL material in its constructor and swaps in a TSL node material from
an `async initWebGPU()` when the WebGPU backend is active.
`WeatherEffects.initWebGPU()` awaits all of them once, after renderer detection.

| Feature            | Class                                     | WebGL material                                      | WebGPU material                            |
| ------------------ | ----------------------------------------- | --------------------------------------------------- | ------------------------------------------ |
| Clouds             | `effects/cloud-system.js`                 | `createCloudMaterial` (`onBeforeCompile` injection) | `createCloudMaterialWebGPU` (TSL)          |
| Stars              | `effects/star-field.js`                   | `createStarFieldMaterial`                           | `createStarFieldMaterialWebGPU` (TSL)      |
| Milky Way          | `effects/milky-way.js`                    | `createMilkyWayMaterial` (generated GLSL)           | `buildMilkyWayMaterialWebGPU` (TSL)        |
| Aurora             | `effects/aurora.js`                       | `createAuroraMaterial` (generated GLSL)             | `buildAuroraMaterialWebGPU` (TSL)          |
| Ground             | `ground.js` / `effects/ground-effects.js` | `MeshStandardMaterial` + patches                    | `createGroundMaterialWebGPU` (TSL)         |
| Sundial snow/frost | `effects/material-patches.js`             | `onBeforeCompile` patches                           | `webgpu/materials/weather-node-patches.js` |
| Moon               | `moonPhase.js`                            | `createMoonMaterial` (generated GLSL)               | `createMoonMaterialWebGPU` (TSL)           |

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

### Particles: one class, two executors

Rain, snow and splashes are one class each (`effects/rain-system.js`,
`snow-system.js`, `splash-system.js`). Their physics is written once, in
`effects/precipitation/kernels.js`, and runs on one of two executors chosen
from the renderer passed to the constructor:

| Backend | Executor                                                                 | Draws                                                                 |
| ------- | ------------------------------------------------------------------------ | --------------------------------------------------------------------- |
| WebGL   | `precipitation/cpu-executor.js`: JS ops over `Float32Array`s             | `LineSegments` streaks (`RainMaterial.js`), `Points`, splash `Points` |
| WebGPU  | `precipitation/gpu-executor.js`: TSL compute over storage buffers (lazy) | instanced billboards and splash rings (node materials it builds)      |

The scene geometry comes from `SCENE_LAYOUT.volume` / `zones` and
`SUNDIAL_DIMENSIONS` (`precipitation/layout.js`), so both executors wrap,
collide and respawn against the same numbers. Respawns use TSL's PCG `hash`,
reimplemented bit for bit in JS (`kernel-ops.js#pcgHash`) and seeded per zone,
so the two executors move the same particles. The WebGPU parity spec checks
this: after 240 steps all 4096 drops and the splash pool agree. A dial hit by
drop `i` claims splash slot `i mod n` on both. WebGPU's high tier still gets a
5× budget; the active fraction (`activeParticleCount`) is the same rule.
`RainMaterial.js` and `SplashMaterial.js` stay WebGL-only. Do not add WebGPU
material adapters for them; the GPU executor owns its node materials.

`src/native/js-kernels.js#stepParticlesJS` (dust, and the C++ benchmark's
lockstep copy under `bench/`) is no longer used by rain or snow.

### Post passes: one controller, two passes

The volumetric clouds (#194) are a screen-space pass, not a material.
`effects/clouds/cloud-volume.js#CloudVolume` owns everything both backends
share: the gate, the uniforms built from the cloud field, the lighting, the
noise textures, and the GPU budget. `PostProcessingPipeline.setClouds(volume)`
attaches the backend's pass, imported lazily:

| Backend | Pass                                                                                  | Where it sits                                                                     |
| ------- | ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| WebGL   | `clouds/cloud-pass-webgl.js#CloudVolumePass`: three `ShaderMaterial`s on a quad       | `EffectComposer` slot 1, after `RenderPass`, before bloom; reads the depth target |
| WebGPU  | `clouds/CloudVolumeNode.js#CloudVolumeNode`: a `TempNode` that runs march and resolve | `PostProcessing`: its `composite(uv)` replaces the scene colour under bloom       |

Both march the same kernels (`webgpu/materials/cloud-kernels.js`): the GLSL
strings are generated by `cloud-shaders-glsl.js` through `createGLSLOps()`,
the node graph by `createTSLOps()`. Both march at half resolution into a
half-float target, resolve against a ping-pong history, then composite at
full resolution with the screen-space cloud shadow. Things that differ:

- **Depth.** Both use logarithmic depth, with different encodings. WebGL
  stores `log2(w + 1) / log2(far + 1)`; WebGPU stores
  `log2(−viewZ / near) / log2(far / near)`. Each pass inverts its own.
- **UV orientation.** TSL post UVs run top-down, so the node flips Y to NDC
  and back when it reprojects.
- **Order of work.** The node calls `frame.updateBeforeNode(scenePass)` from
  its own `updateBefore`, so the scene's depth exists before the march, and
  swaps the resolved history texture's `.value` in place.
- **Turning off.** When `volume.opacity` reaches 0 the WebGPU chain drops the
  composite and recompiles once, without the cloud pass. Bloom is rebuilt with
  its settings kept. The WebGL pass just sets `enabled = false`.
- **Noise sampling.** Inside the march's loops every 3D-noise fetch is
  `.level(0)`, because WGSL forbids implicit-derivative sampling in
  non-uniform control flow.
- **Budget.** WebGL times the cloud pass on its own every 8th frame
  (`GpuFrameTimer.registerScope`). WebGPU has only frame timestamps, so the
  frame-level `GpuQualityGovernor` is the cloud budget there.

---

## Single-source kernels (`src/webgpu/kernel-ops.js`)

Three r181's `WebGLRenderer` cannot consume TSL, so GLSL and TSL used to be
written twice by hand. A kernel is now one JS function `(k, inputs) => outputs`
over a small op vocabulary (`add`, `mix`, `smoothstep`, `select`, `hash`, ...),
and three executors run it:

- `createJSOps()`: plain numbers. The CPU particle path, and the reference
  that tests evaluate per pixel.
- `createGLSLOps()`: emits SSA GLSL (`type _kN = expr;`). WebGL shader strings
  are generated from it, with a "Generated from ..." header.
- `createTSLOps(tsl)`: builds the TSL node graph for WebGPU materials and
  compute.

| Kernel                             | Used by                                                                                          |
| ---------------------------------- | ------------------------------------------------------------------------------------------------ |
| `materials/moon-kernel.js`         | Moon disk: Lommel–Seeliger terminator, earthshine, horizon warmth, penumbra, Danjon-tinted umbra |
| `materials/sky-kernels.js`         | Sky-layer horizon fade, Milky Way, aurora                                                        |
| `materials/atmosphere-march.js`    | Shared march step counts for the atmosphere LUT passes (GLSL and TSL)                            |
| `effects/precipitation/kernels.js` | Rain, snow, splashes                                                                             |

The atmosphere LUT passes themselves stay as hand-written GLSL plus TSL
compute. They share every constant through `sky/atmosphere-params.js` and
`atmosphere-march.js`.

**TSL pitfall, `select`.** `createTSLOps().select` is
`uniformFlow(select(...)).toVar()`, and both halves are needed:

- Without `uniformFlow`, the ConditionalNode emits `if/else`. A subexpression
  shared by both operands is then first built inside one branch and read
  uninitialised in the other. The lit moon rendered black this way.
- Without `.toVar()`, three r181 caches a uniform-flow select that several
  later expressions reuse into a temp, and never emits the assignment. The
  rain's dial height read garbage on the GPU.

In compute, also bind every value an `If()` body needs with `.toVar()`
_before_ the branch.

### Why not `WebGPURenderer` on WebGL 2 everywhere

This was evaluated as the alternative to generating GLSL:
`WebGPURenderer({ forceWebGL: true })`, reachable as `?backend=webgl2-nodes`.
The measurements, on SwiftShader at 1280×720, low tier, heavy rain:

| Path                                   | rAF median | GPU time               |
| -------------------------------------- | ---------- | ---------------------- |
| native `WebGLRenderer`                 | 150 ms     | 103.6 ms (timer query) |
| `WebGPURenderer`, WebGL 2 backend      | 322.6 ms   | 380 ms (timestamp)     |
| `WebGPURenderer`, WebGPU (SwiftShader) | 650 ms     | —                      |

The node renderer on WebGL 2 costs about 2.15× per frame. At medium tier it
fails outright: the atmosphere LUT's `StorageTexture` compute has no WebGL 2
path ("Uniform 'storageTexture' not declared"). Its frames also differed
visibly (fog washed the scene white). So both renderers stay, and the shared
kernels keep their shaders from drifting apart.

---

## Context options

`resolveContextPolicy()` in `RendererFactory.js` picks `antialias` and
`powerPreference`.

- **MSAA vs FXAA.** Where the canvas is drawn at ≥ 2× the context drops MSAA
  and the post chain runs FXAA. "Drawn at" means `min(devicePixelRatio,
tier pixelRatioCap)`. Low and medium cap the ratio at 1.0 and 1.5, so a
  DPR-3 phone on those tiers keeps MSAA. Before #193 the rule read the raw
  DPR, and those phones drew 1× pixels with only FXAA. On WebGPU, `PassNode`
  inherits `renderer.samples`, so MSAA also multisamples the bloom chain's
  scene target. The re-measurement (SwiftShader Vulkan, `timestamp-query`,
  high tier, DPR 2, 1280×720 physical) put the MSAA path at about 565 ms of
  GPU time against about 551 ms for FXAA. The rule holds on WebGPU, and real
  GPUs pay MSAA's bandwidth cost far more than a software rasteriser does.
  `?aa=msaa|fxaa` pins either choice for measurement.
- **`float32-filterable`: not requested on purpose, not needed.** The three
  atmosphere LUTs are `rgba16float` on both backends, which core WebGPU and
  WebGL 2 filter without any feature. A unit test rounds the baked
  transmittance table through f16 and finds a worst bilinear-lookup error of
  4.4×10⁻⁴, about 9× under one 8-bit display step. Three r181 already
  requests every adapter feature it knows (the feature included) when the
  adapter offers it, but nothing depends on it.

---

## Off the main thread

`?offscreen=1` renders the clock scene in a worker on a transferred
`OffscreenCanvas`. That covers both backends, the unified precipitation, and
the shared lighting. The workers share the `{id, kind, payload}` protocol in
`src/workers/rpc.js`. See `docs/OFFSCREEN_PROTOTYPE.md` for the design, the
frame-time report, and what a full migration still needs.

---

## Feature parity

| Feature                   | WebGL                | WebGPU                  | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------- | -------------------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cloud billboard lighting  | ✅                   | ✅                      | Same sun forward-scatter / moon lobe / ambient / height-tint model, ported to TSL.                                                                                                                                                                                                                                                                                                                                                                                                       |
| Volumetric clouds         | ✅ `CloudVolumePass` | ✅ `CloudVolumeNode`    | Same kernels, generated GLSL and TSL. Both fall back to the billboard `CloudSystem` on the low tier, under a software rasteriser, or over the GPU budget. Medium ≤ 4 ms and high ≤ 6 ms of GPU time.                                                                                                                                                                                                                                                                                     |
| Star twinkle              | ✅                   | ✅                      | Same position hash and twinkle curve.                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Star point size           | ✅ per-star `size`   | ✅ instanced sprites    | Catalog and planets are instanced sprites; filler stays 1 px. Three's WebGPU backend draws `THREE.Points` as 1-pixel primitives and ignores `sizeNode`, so `StarField.initWebGPU()` redraws the catalog and the planets as one instanced `THREE.Sprite` each, sized by `sizeNode ÷ screenDPR` to match `gl_PointSize`, with the sprite UV shaping the same soft disc as `gl_PointCoord`. The filler field (and the satellite layer) stay 1-px `Points` with size folded into brightness. |
| Rain / snow / splashes    | ✅ CPU executor      | ✅ TSL compute          | One kernel, two executors; checked particle for particle by the parity spec. WebGL draws streaks/points, WebGPU billboards/rings; WebGPU's high tier gets a 5× budget.                                                                                                                                                                                                                                                                                                                   |
| Heat shimmer              | ✅ `ShaderPass`      | ✅ TSL `PostProcessing` | Both behind the `setHeatShimmer` member of the `PostProcessingPipeline` contract.                                                                                                                                                                                                                                                                                                                                                                                                        |
| Bloom                     | ✅ `UnrealBloomPass` | ✅ `bloom()` node       |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Wet-ground reflection     | ✅                   | ✅                      | Screen-space sample of the reflection target.                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Moon terminator / eclipse | ✅ generated GLSL    | ✅ TSL                  | Same kernel: Lommel–Seeliger, earthshine, penumbra, umbra copper by Danjon L. Bit-identical across the two GPUs in the parity spec.                                                                                                                                                                                                                                                                                                                                                      |

`src/webgpu/PostProcessingPipeline.js` defines the `PostProcessingPipeline`
typedef: `render`, `setSize`, `setPixelRatio`, `setBloom`, `setHeatShimmer`,
`dispose`. Every branch — including the WebGPU fallback used when bloom setup
throws — returns all six, so call sites do not need to feature-detect.

---

## Testing

- **Unit tests** (Node) build every TSL graph headless
  (`webgpuMaterials.test.js`, `moonPhase.test.js`, `kernelOps.test.js`). They
  check that the generated GLSL contains what the kernels say, and that each
  material exposes the same uniforms on both backends.
  `precipitation.test.js` covers the kernels and the CPU executor.
  `skyEvents.test.js` drives the 2025-03-14 lunar eclipse through both moon
  materials.
- **WebGPU parity** (`e2e/parity.e2e.js`, Playwright project `webgpu`). This
  runs in full Chromium on SwiftShader's Vulkan ICD, which exposes a WebGPU
  adapter; the headless shell cannot back a WebGPU canvas. The harness
  `e2e/parity/` renders each case with the native `WebGLRenderer` and with
  `WebGPURenderer`, reads back float pixels, and checks both against the JS
  executor of the same kernel at every pixel centre:
    - moon: full, gibbous, quarter, crescent with earthshine, horizon warmth, a
      penumbral eclipse, and umbral eclipses at Danjon 0 and 4. Both backends'
      strips must match one committed image, `moon-parity.png`.
    - aurora: rays, hem, and colour ramp.
    - precipitation: the TSL compute against the CPU executor, from the same
      seed.
- **Visual baselines** (`visual.e2e.js`, project `chromium`) are WebGL on
  SwiftShader GL, as before.
- `?forceWebGL=1` forces the fallback path for side-by-side comparison, and
  `?backend=webgl2-nodes` runs the node renderer on WebGL 2.

Run the WebGPU project locally with `npx playwright test --project=webgpu`. In
a container whose preinstalled Chromium doesn't match the pinned Playwright,
set `PLAYWRIGHT_CHROMIUM_PATH`.
