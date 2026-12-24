# Vision: Graphical Weather & Astronomical Clock

**Goal**: A mostly graphical representation of weather, light, and sky around a faux sundial. The user should *feel* the passage of environmental and astronomical time rather than primarily reading numbers.

## Core Narrative

- A storm or cold front with rain can be seen leaving off to the **left** (past).
- Predicted temperature, sun, and clearer conditions move up from the **right** (future).
- Nighttime approaches with temperature cooling into the future — expressed through blue-vs-red visual language and rising/falling/steady cues.
- Daylight hours and warm light fade into the past on the left side of the scene.
- Clouds form a continuous graphical scene across past / now / future around the sundial.

## Light & Celestial Contrast

- Delicate contrast between moonlight and sunlight driven by Moon phase, angle, and viewer position.
- Subtle modulation of solar intensity by the current Earth–Sun distance (orbital eccentricity).
- Accurate local constellation positions and major planets for the user’s location and the active simulation time.
- Stars, constellations, and planets respond correctly to twilight, cloud cover, and time of day.

## Environmental Factors as Graphics

- Pressure and moisture (humidity) appear as atmospheric cues (fog density, haze, cloud softness, timeline indicators) rather than only as panel numbers.
- The Timeline and Forecast modes continue the same visual language across days.

## Optional Symbolic Layer

- A toggleable zodiacal / horoscopic overlay for the Moon, planets, and months that does not interfere with the photorealistic atmospheric experience.
- Delivered as an ecliptic band over the real star field (`Z` to cycle off → tropical → sidereal), off by default, with the Sun's and Moon's signs lit and everything else left quiet.

## Guiding Principles

1. Prefer pure graphical language over additional HUD text or dense data panels.
2. Build on the existing temporal zones, Timeline columns, weather-effects systems, and AstronomyService.
3. Keep performance first-class (object pooling, quality tiers, shared scenes).
4. The sundial remains the emotional and compositional center.

## Related Issues

The celestial epic ([#143](https://github.com/ford442/weather_clock/issues/143)) and the batches that followed it ([#150](https://github.com/ford442/weather_clock/issues/150)–[#155](https://github.com/ford442/weather_clock/issues/155), [#168](https://github.com/ford442/weather_clock/issues/168)–[#172](https://github.com/ford442/weather_clock/issues/172), [#180](https://github.com/ford442/weather_clock/issues/180)–[#185](https://github.com/ford442/weather_clock/issues/185), [#192](https://github.com/ford442/weather_clock/issues/192)) are closed: catalog and planets, a true sundial, WebGPU sized stars, the Milky Way, aurora, the orbital satellite layer, eclipses and meteor showers, a physical atmosphere, an ephemeris worker, shareable sky links, and a fully strict-typed codebase are on `main`. Living work is listed in [ROADMAP.md](./ROADMAP.md): WebGPU parity ([#193](https://github.com/ford442/weather_clock/issues/193)) and volumetric layered clouds ([#194](https://github.com/ford442/weather_clock/issues/194)). The precipitation nowcast with climate normals ([#195](https://github.com/ford442/weather_clock/issues/195)) is on `main`.
