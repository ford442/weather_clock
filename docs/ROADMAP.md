# Roadmap

This is the living index of planned work for Weather Clock. GitHub issues own requirements, discussion, and completion state; this page only groups the currently open work into a useful order.

- [All open issues](https://github.com/ford442/weather_clock/issues?q=is%3Aissue%20state%3Aopen)
- Last reconciled with the issue tracker: 2026-12-18

When an issue closes, remove it from this document. Add new work to the issue tracker before adding it here so this file does not become a second backlog.

The 150–155, 168–172, and 180–185 batches are closed and on `main`, and #192 (strict typing, native toolchain, module splits) lands with this reconciliation: the in-repo sky and logarithmic depth (#150), Z-wrapped precipitation (#151), the JS-source-of-truth kernel freeze (#152, with the native toolchain moved under `bench/`), the true sundial (#154, landed under #168), WebGPU sized stars (#169), the Milky Way band (#170), aurora curtains (#171), satellites on their own orbital radius (#155, #172), the `src/app/` split and sky-layer host (#180), `strict` typing (#181, #192), the ephemeris worker, GPU-timer quality, and physical atmosphere (#182, #183), eclipses and meteor showers (#184), and the data proxy, WebGPU satellite sprites, and shareable sky links (#185). Do not reopen those tickets.

## P1 — Engine

- [#193 — WebGPU parity: TSL moon/eclipse, single-source sky materials, unified precipitation, OffscreenCanvas render worker](https://github.com/ford442/weather_clock/issues/193).
- [#194 — Volumetric layered clouds from Open-Meteo low/mid/high cover and upper-level winds](https://github.com/ford442/weather_clock/issues/194). Landed: the layered data, the raymarched volume on both backends with the billboard fallback, cloud shadows, and the timeline/forecast strata. Still to measure: the medium tier's ≤ 4 ms GPU time on real hardware. SwiftShader cannot time it.

## P2 — Content bets

- [#195 — Minute-level precipitation nowcast, data-driven lightning, and climate normals in the timeline](https://github.com/ford442/weather_clock/issues/195).

Intent still lives in [VISION.md](./VISION.md).
