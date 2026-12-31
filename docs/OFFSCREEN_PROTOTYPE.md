# Offscreen render worker: prototype and frame-time report (#193)

`?offscreen=1` hands the page's canvas to a worker with
`transferControlToOffscreen()` and renders the clock scene there, on the
worker's own `requestAnimationFrame`. The page keeps the DOM. It is a
prototype: off by default, clock mode only.

Because it is opt-in, a PWA install does not download it (the worker carries its
own copy of three.js). Its files are emitted to `assets/optional/` and cached the
first time `?offscreen=1` is opened with the service worker in control. If they
cannot load (offline before that), the standard renderer boots instead.

## What runs where

| Main thread (`src/offscreen/offscreen-app.js`)                    | Render worker (`src/workers/render.worker.js`)                      |
| ----------------------------------------------------------------- | ------------------------------------------------------------------- |
| DOM: time display, weather fetch, location                        | Renderer on the `OffscreenCanvas` (WebGL 2 or WebGPU)               |
| Simulation clock: an instant anchored to `Date.now()` plus a rate | `src/offscreen/render-scene.js`: sky, sundial, moon, ground, lights |
| `setDebugTime` / `setDebugWeather`, `aetherDebug` proxy           | `AstronomyService`, `getActiveWeatherData`, `updateWeatherLighting` |
| Synthetic load for measurement (`&jank=<ms>`)                     | Rain, snow, splashes (the unified kernels, CPU or TSL executor)     |
|                                                                   | `GpuFrameTimer`, frame-interval and CPU-cost statistics             |

The page doesn't send a message every frame. It sends the clock, the observer
and the weather payload when they change (`state`), and the worker works out
each frame itself. Messages use the protocol in `src/workers/rpc.js`, which
the ephemeris worker now uses too: `{id, kind, payload}` in,
`{id, ok, result|error}` out, plus `{event, data}` for messages the worker
sends unprompted.

`window.aetherDebug` becomes a proxy. `offscreen` (mode, backend, jank) and
`getSimulationTime()` answer at once. `getRendererInfo()`, `getFrameTiming()`
and `resetFrameTiming()` return promises answered by the worker.
`getMainThreadTiming()` reports the page's own rAF cadence.

`&inline=1` runs the same `render-scene.js` on the main thread. That is the
baseline: the same objects and the same per-frame work, on the other thread.

## Frame-time report

Measured with `bench/offscreen-frame-time.mjs` (in the repo, rerunnable). The
setup: headless Chromium 1243 on SwiftShader, 640×360, heavy rain (code 65,
about 1000 active drops), low tier, an 8 s window after 3 s of settling.
`jank` busy-waits that many ms in every main-thread frame, standing in for
layout, style and app logic.

### WebGL 2 (`forceWebGL=1`)

| render loop | jank (ms/frame) | frame interval median (ms) | p90  | max  | fps  | render CPU median (ms) | main-thread frame median (ms) |
| ----------- | --------------- | -------------------------- | ---- | ---- | ---- | ---------------------- | ----------------------------- |
| inline      | 0               | 33.3                       | 33.4 | 50.1 | 30.0 | 1.4                    | 33.3                          |
| worker      | 0               | 33.3                       | 33.4 | 50.1 | 30.0 | 1.4                    | 16.7                          |
| inline      | 12              | 50.0                       | 50.0 | 50.1 | 20.0 | 1.5                    | 50.0                          |
| worker      | 12              | 33.3                       | 33.4 | 50.0 | 30.0 | 1.3                    | 16.7                          |
| inline      | 40              | 66.7                       | 83.4 | 83.4 | 15.0 | 1.5                    | 66.7                          |
| worker      | 40              | 33.3                       | 33.4 | 50.0 | 30.0 | 1.3                    | 49.9                          |

With the render loop in the worker, the frame cadence stays the same however
busy the page gets. Inline, every millisecond of main-thread work comes off
the frame budget. At 40 ms the page drops to 15 fps while the worker holds 30.
The headless compositor delivers frames at 30 Hz here. The render's own CPU
cost (about 1.4 ms: astronomy, lighting, stepping about 1000 drops) is the
same on both threads.

SwiftShader GL doesn't expose `EXT_disjoint_timer_query_webgl2`, so
`GpuFrameTimer` reports `supported: false` on this run. On hardware that has
the extension, the worker reads it the same way the page does: the timer only
needs the context.

### WebGPU (SwiftShader Vulkan, full Chromium)

| render loop | jank | frame interval median (ms) | p90   | fps | render CPU median (ms) | GPU median (ms, timestamp-query) | main-thread frame median (ms) |
| ----------- | ---- | -------------------------- | ----- | --- | ---------------------- | -------------------------------- | ----------------------------- |
| inline      | 0    | 200.0                      | 303.3 | 5.0 | 2.3                    | 193.2                            | 200.0                         |
| worker      | 0    | 108.3                      | 400.0 | 9.2 | 2.0                    | 201.3                            | 416.6                         |
| inline      | 12   | 216.6                      | 341.6 | 4.6 | 2.2                    | 206.2                            | 216.6                         |
| worker      | 12   | 183.3                      | 416.6 | 5.5 | 2.2                    | 205.6                            | 400.0                         |
| inline      | 40   | 216.7                      | 399.9 | 4.6 | 2.4                    | 207.6                            | 216.7                         |
| worker      | 40   | 200.0                      | 416.7 | 5.0 | 2.0                    | 198.5                            | 416.6                         |

These numbers don't represent real hardware. `GpuFrameTimer` measures about
200 ms of GPU time per frame on a software Vulkan device, which rasterises on
the same CPU cores the page and the worker use. Frames are GPU-bound, so
moving the CPU work to another thread changes nothing, and the worker case
starves the page (the main-thread median goes from 200 to 416 ms). This needs
a hardware adapter to re-measure. The timestamp path works from a worker:
`trackTimestamp` and `resolveTimestampsAsync` behave the same there.

## What a full migration would still need

The prototype renders a subset of the scene. These are what stand between it
and moving the whole clock mode:

- **Canvas textures.** `effects/cloud-resources.js` now falls back to an
  `OffscreenCanvas` when there is no `document`. The text sprites
  (`effects/text-sprite.js`), the temporal band and the star-field labels
  still call `document.createElement('canvas')` and need the same fallback.
- **Input.** `OrbitControls`, the timeline's raycast hover and selection, and
  the forecast cards' 3D focus all listen to DOM events on the canvas. They
  would need pointer and wheel events forwarded through the RPC, as a
  synthetic event target in the worker.
- **Capture.** Photo mode uses `canvas.toBlob()` in the same task as the
  render. In a worker that becomes `OffscreenCanvas.convertToBlob()`, posted
  back as a `Blob`. Time-lapse uses `canvas.captureStream()`, which has no
  worker equivalent. It would need a `MediaStreamTrackGenerator` fed with
  `VideoFrame`s from the worker.
- **Post-processing and quality.** The bloom/FXAA pipeline and the
  `GpuQualityGovernor` would move with the renderer. Their tier changes are
  already async calls.
- **Mode controller and UI glue.** `ModeController`, `weather-flow.js` and
  `ui-callbacks.js` call into scene objects directly. Each call site would
  become a message. `aetherDebug`'s synchronous getters (`getSkyBodies`,
  `getSundialState`, ...) would become async, which changes the e2e specs.

## Recommendation

Keep `?offscreen=1` as an opt-in prototype for now. The WebGL measurement
shows the expected benefit, a frame cadence that main-thread work can't
touch. Before committing to the migration, re-measure on hardware:

1. a laptop iGPU and a phone, with the same bench script, with and without
   jank;
2. a real interaction trace (search, drawer open, forecast-mode switch) in
   place of the synthetic busy-wait.

If the hardware numbers hold, migrate in this order: canvas-texture
fallbacks, input forwarding, capture, then the mode controller.
