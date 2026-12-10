# Roadmap

This is the living index of planned work for Weather Clock. GitHub issues own requirements, discussion, and completion state; this page only groups the currently open work into a useful order.

- [All open issues](https://github.com/ford442/weather_clock/issues?q=is%3Aissue%20state%3Aopen)
- Last reconciled with the issue tracker: 2026-12-10

When an issue closes, remove it from this document. Add new work to the issue tracker before adding it here so this file does not become a second backlog.

The 150–155 and 168–172 batches are closed and on `main`: the in-repo sky and logarithmic depth (#150), Z-wrapped precipitation (#151), the JS-source-of-truth kernel freeze (#152), the true sundial (#154, landed under #168), WebGPU sized stars (#169), the Milky Way band (#170), aurora curtains (#171), and satellites on their own orbital radius (#155, #172). Do not reopen those tickets.

## P0 — Foundation

- [#180 — Split `main.js` into `src/app/`, `StarField` as a sky-layer host, toolchain/docs drift](https://github.com/ford442/weather_clock/issues/180): `main.js` only wires `src/app/` modules together; every night-sky layer implements the `SkyLayer` contract in `src/effects/sky-layers/` and declares its frame (equatorial or horizontal); `npm run check:native-flags` keeps `native/build.sh` and `native/compile_flags.txt` in sync. New sky layers register with the host instead of growing `star-field.js`.
- [#181 — Typing ramp to full `strict`, plus runtime-validated API boundaries](https://github.com/ford442/weather_clock/issues/181). After #180.

## P1 — Engine

- [#182 — Ephemeris Web Worker, GPU-timer adaptive quality, context-option review](https://github.com/ford442/weather_clock/issues/182).
- [#183 — Physically based atmosphere (Hillaire LUTs) driven by live aerosol/ozone](https://github.com/ford442/weather_clock/issues/183).

## P2 — Content bets

- [#184 — Sky events: solar/lunar eclipses and meteor showers](https://github.com/ford442/weather_clock/issues/184). Lands as new `SkyLayer`s.
- [#185 — Same-origin data proxy, WebGPU satellite sprites, shareable sky links, native toolchain decision](https://github.com/ford442/weather_clock/issues/185). Picks up the open Celestrak CORS question from #155.

Intent still lives in [VISION.md](./VISION.md).
