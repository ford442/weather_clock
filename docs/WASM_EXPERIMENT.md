# Native SIMD experiment

`bench/native/` is an optional C++17/Emscripten acceleration layer for three pure-math workloads:

- seeded multi-octave cloud-noise generation;
- WebGL fallback rain, snow, and dust stepping;
- primitive layout for the 2D forecast-card canvases.

The experiment is deliberately not a rendering layer. Three.js/WebGL/WebGPU, astronomy, weather data, Canvas 2D state, collision, splashes, and particle respawning remain JavaScript responsibilities.

## Runtime behavior

The generated ES module is loaded with `dynamic import()` only when an adopted kernel needs it or the experiment is forced. Backend selection is per kernel and can be inspected through `window.__NATIVE_BACKENDS__` or `window.aetherDebug.getPerformanceMetrics()`.

- Default (and the only production path): JavaScript. `src/native/native-runtime.js` is JS-only and carries no WASM loader.
- `bench/index.html` (served by `npm run dev` at `/bench/index.html`, not part of the production build): imports `bench/browser-benchmark.js`, instantiates WASM for every kernel, runs the benchmark, and exposes `window.runNativeBenchmarks()`.
- `bench/benchmark.mjs` (Node) imports `bench/wasm-runtime.js` directly.

The old `?native=1` / `?native=0` boot switch and the in-app `?nativeBenchmark=1` hook are gone (see _Toolchain decision_ below).

An import, SIMD, instantiation, or allocation failure falls back to the matching JavaScript implementation. The generated module uses fixed 16 MiB memory because Three.js `BufferAttribute` arrays can point directly into its heap. This removes per-frame JS-to-WASM copies; Three.js still uploads changed attributes to the GPU.

Cloud textures now use the same seeded fractal-noise algorithm in both backends. WebGL particle systems use WASM-backed position, velocity, and offset views only under the forced experiment; collision and reset passes remain in JS. Forecast previews move only packed cloud/rain/snow layout math behind the façade and reuse a buffer per canvas.

## ABI

The minimal C ABI exports:

```text
generate_cloud_noise(output, width, height, octaves, seed)
step_particles(positions, velocities, offsets, count, wind_x, wind_z, dt,
               mode, min_x, max_x, min_z, max_z, time_seconds)
generate_forecast_primitives(output, capacity, width, height, cloud_cover,
                             precip_type, precip_intensity, wind_speed,
                             wind_dir, time_ms)
```

Particle mode `0` is snow, `1` is rain line-segment pairs, and `2` is dust. X wraps on the caller's zone (`min_x`/`max_x`) and Z wraps on `SCENE_LAYOUT.volume` (`min_z`/`max_z`), so wind cannot walk particles out of the scene (#151). Any change to this signature or the wrap is a paired change to `stepParticlesJS`, `weather_native.cpp`, and the committed `native/dist/*`; `src/tests/nativeKernels.test.js` holds the two backends together. Forecast output uses six floats per primitive: kind plus five shape parameters. JavaScript callers use `src/native/native-runtime.js` (JS); only the benchmarks use `src/native/wasm-runtime.js` and the raw exports.

## Build and verification

Emscripten `6.0.2` is pinned in `.emscripten-version`.

```bash
npm run build:wasm
npm run benchmark:wasm       # quick Node diagnostic; not the adoption gate

# In the browser: start `npm run dev` and open http://localhost:5173/bench/index.html
npm run dev
```

The build uses `-std=c++17 -O3 -msimd128 -Wall -Wextra -Werror -fno-exceptions -fno-rtti`, fixed memory, and no filesystem. `-msimd128` only permits LLVM to autovectorize; the source is scalar C++ with no `<wasm_simd128.h>` intrinsics, so it is an optional compiler flag, not a SIMD implementation. `native/compile_flags.txt` lets clangd/clang-tidy parse the one translation unit (CMake is deliberately absent until a second `.cpp` exists). C++ is formatted by hand; `wasm.yml` runs `clang++ -fsyntax-only` with those flags so a warning cannot land unnoticed. Generated `native/dist/weather-native.mjs` and `weather-native.wasm` are committed, so ordinary CI and deployments do not need Emscripten. `.github/workflows/wasm.yml` rebuilds them whenever the native source, build inputs, or workflow changes and fails on any diff.

The authoritative browser runner creates three fresh low-quality Chromium pages with 4x CPU throttling. Each workload receives ten warmups and 25 measured samples. Adoption requires every session to report at least a 2x median speedup; forecast adoption additionally requires its complete ten-card Canvas redraw to pass.

## Results and decision

Measured 2026-07-18 with Headless Chrome 147, Emscripten 6.0.2, low quality, and 4x CDP CPU throttling:

| Workload                                  | Session speedups    | Median | Adopted |
| ----------------------------------------- | ------------------- | -----: | ------- |
| 512x512 cloud noise, 4 octaves            | 0.86x, 1.64x, 1.25x |  1.25x | No      |
| Snow-style step, 667 particles, one frame | 0.33x, 1.00x, 0.40x |  0.40x | No      |
| Forecast primitive layout, 1,000 calls    | 0.50x, 0.91x, 1.71x |  0.91x | No      |
| Ten-card Canvas redraw                    | 1.80x, 2.00x, 1.75x |  1.80x | No      |

No workload cleared the gate in all three sessions. Production therefore keeps the JavaScript kernels first-class and does not instantiate WASM by default. The complete experiment remains available through the benchmarks (`/bench/index.html`, `npm run benchmark:wasm`) for future browser, compiler, or workload reevaluation.

## Language strategy

The app has three layers with hard walls:

1. **JavaScript + JSDoc** (`checkJs`, `tsc --noEmit`) — rendering, astronomy, weather, UI, TSL/WebGPU. Source of truth for behaviour. A TypeScript scene-graph rewrite is out of scope.
2. **TSL compute** — the WebGPU particle path. New GPU work goes here, not into C++.
3. **C++17/WASM** — optional, only the three existing kernels, and only adopted if they clear the 2× gate after a real SIMD rewrite. No astronomy, sky, SGP4, JSON, or DOM code.

JS stays the source of truth: `js-kernels.js` and `weather_native.cpp` are kept in lockstep, `nativeKernels.test.js` compares them, and any kernel change updates both plus the committed artifacts. `NATIVE_ADOPTION` stays false and no fourth kernel is added.

## Toolchain decision (2026-12)

#152 froze JS as the source of truth, but the boot graph still carried the WASM loader: `bootstrap.js` awaited `initializeNativeRuntime()`, and the four effect systems imported `native-runtime.js`, whose WASM half (`createWasmRuntime`, `NATIVE_ADOPTION`, the dynamic `import('native/dist/weather-native.mjs')`) was bundled into the `app` chunk even though it never ran.

Of the two options — delete the runtime path and `native/dist`, or restrict it to the benchmarks — we **restricted it to the benchmarks**:

- `src/native/native-runtime.js` is now the JS runtime only (`createJSRuntime`, `getNativeRuntime`, `setNativeRuntime`). The effect systems keep the same façade, so no call site changed.
- `bench/wasm-runtime.js` holds the WASM runtime, `NATIVE_ADOPTION`, and the loader.
- `bench/native/dist` stays committed, because the benchmarks and `nativeKernels.test.js` (which keeps the C++ and JS kernels in lockstep) need it without Emscripten. It is not in the Workbox precache.
- `scripts/check-bundle-size.mjs` fails CI if the `app` chunk contains the WASM loader; `nativeKernels.test.js` asserts `native-runtime.js` has no dynamic import.

Effect on the boot chunk (`app`, `npm run check:bundle-size`, same machine):

| Build                                                  |     `app` |
| ------------------------------------------------------ | --------: |
| Before (main)                                          | 391.00 kB |
| WASM runtime moved to `native-benchmark`               | 389.21 kB |
| Final, with the share/proxy work and a lazy time-lapse | 390.11 kB |

Deleting the path outright would save nothing further on the boot graph; keeping it costs only the committed `bench/native/dist` (~22 kB, never fetched by users) and keeps the benchmark reproducible if a real SIMD rewrite is ever attempted.

## Bench relocation decision (2026-12, #192)

The strict-typing burn-down (#181, #192) still counted ~82 `noImplicitAny` errors in `src/native/`, almost all in generated-glue-adjacent benchmark code that never runs in the app. Of the two options — delete the native toolchain and keep only `js-kernels.js`, or move it out of `src/` — we **moved it**, keeping the committed artifacts and the lockstep test:

- `native/` → `bench/native/` (C++ source, `build.sh`, `compile_flags.txt`, committed `dist/`); `native/benchmark.mjs` → `bench/benchmark.mjs`; `src/native/wasm-runtime.js` and `src/native/browser-benchmark.js` → `bench/`. The browser benchmark is now the standalone `bench/index.html` page rather than an in-app `?nativeBenchmark=1` hook, so nothing under `src/` imports `bench/`.
- `bench/` is outside `tsconfig.json`'s `include`, outside `eslint src`, and outside the Prettier globs, so the benchmark glue and generated module are not typechecked or linted. `src/native/` keeps only `js-kernels.js` and `native-runtime.js` and is fully typed.
- `npm run check:native-flags` and `.github/workflows/wasm.yml` follow `bench/native/`. `nativeKernels.test.js` still imports `bench/wasm-runtime.js` to hold the C++ and JS kernels together.
