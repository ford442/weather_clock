// Debug utilities and tools
import { getSkyEvents } from './sky/skyEvents.js';
import { updateWeatherLighting } from './weatherLighting.js';
import { updateWeatherDisplay } from './ui.js';
import { getActiveWeatherData, getShownWeather } from './weather-simulation.js';
import { buildHourlyTimelineFromDay } from './dailyForecast.js';
import { SCENE_LAYOUT } from './scene-layout.js';
import { toggleDrawer, validateDomBindings, verifyZIndexStack } from './ui/chrome.js';
import { getRendererInfo } from './webgpu/RendererFactory.js';
import { describeSkyBodies } from './sky/skyBodies.js';
import { getEphemerisClient } from './sky/ephemeris-client.js';
import { getArrival, sampleRates } from './net/nowcast.js';

/**
 * Generate debug weather timeline
 * @param {Date} simulationTime - Current simulation time
 * @param {number} weatherCode - Weather code to use (or -1 for dynamic)
 * @param {Partial<WeatherSnapshot>} [overrides] - Merged into every hour, e.g. the
 *     cloud layer split `{cloudCoverLow: 95, cloudCoverMid: 60, cloudCoverHigh: 10}`.
 * @returns {WeatherSnapshot[]} Timeline of debug weather data
 */
export function generateDebugTimeline(simulationTime, weatherCode, overrides = {}) {
    const timeline = [];
    const start = new Date(simulationTime);
    start.setMinutes(0, 0, 0);
    start.setMilliseconds(0);

    for (let i = -3; i < 24; i++) {
        const t = new Date(start.getTime() + i * 3600 * 1000);
        let code = weatherCode;

        // Dynamic Mode: -1 cycles through Clear -> Rain -> Snow
        if (weatherCode === -1) {
            const cycle = 6; // Hours per phase
            const phase = Math.floor((i + 3) / cycle) % 3;
            if (phase === 0)
                code = 0; // Clear
            else if (phase === 1)
                code = 63; // Rain
            else code = 71; // Snow
        }

        const isRain = (code >= 50 && code < 70) || (code >= 80 && code < 83) || code >= 95;
        const isSnow = (code >= 70 && code < 80) || (code >= 85 && code < 87);
        const isCloudy = code > 0;

        timeline.push({
            time: t,
            temp: 20 + Math.sin(i * 0.5) * 10,
            weatherCode: code,
            description: 'Debug ' + code,
            cloudCover: isCloudy ? 90 : 0,
            windSpeed: 10 + Math.sin(i) * 10,
            visibility: 10000,
            rain: isRain ? 10.0 : 0,
            showers: 0,
            snowfall: isSnow ? 5.0 : 0,
            ...overrides
        });
    }

    return timeline;
}

/**
 * Create a debug weather data object
 * @param {Date} simulationTime - Current simulation time
 * @param {number} weatherCode - Weather code to use
 * @param {WeatherSnapshot[]} timeline - Debug timeline
 * @returns {Object} Mock weather data object
 */
export function createDebugWeatherData(simulationTime, weatherCode, timeline) {
    const currentMock =
        timeline.find((t) => Math.abs((t.time?.getTime() ?? NaN) - simulationTime.getTime()) < 3600 * 1000) ||
        timeline[3];

    return {
        current: currentMock,
        past: timeline[0],
        forecast: timeline[6],
        timeline: timeline,
        location: `Debug Simulation (${weatherCode === -1 ? 'Dynamic' : 'Static'})`
    };
}

/**
 * Setup debug API for testing and verification.
 * This is the only place that assigns `window.aetherDebug`.
 *
 * @param {AppState} state
 * @param {{weatherService: import('./weather.js').WeatherService, astronomyService: import('./astronomy.js').AstronomyService}} services
 * @param {*} scene3d 3D scene objects (scene, sky, weatherEffects, lights)
 */
export function setupDebugAPI(state, services, scene3d) {
    const { weatherService, astronomyService } = services;
    const { scene, sky, sundial, weatherEffects, sunLight, moonLight, ambientLight, ambienceEngine } = scene3d;

    // Debug function: set weather code (+ optional snapshot fields, e.g. the cloud layer split)
    window.setDebugWeather = (
        /** @type {number} */ weatherCode,
        /** @type {Partial<WeatherSnapshot>} */ overrides = {}
    ) => {
        console.log('Setting debug weather code:', weatherCode);
        state.isDebugMode = true;

        const timeline = generateDebugTimeline(state.simulationTime, weatherCode, overrides);
        const mock = createDebugWeatherData(state.simulationTime, weatherCode, timeline);

        state.weatherData = /** @type {WeatherData} */ (mock);

        const astroData = astronomyService.update(
            state.simulationTime,
            weatherService.latitude ?? 0,
            weatherService.longitude ?? 0,
            20
        );

        updateWeatherLighting(scene, sunLight, moonLight, ambientLight, sky, mock, astroData);
        updateWeatherDisplay(mock, weatherService);
    };

    // Debug function: set time
    window.setDebugTime = (hour) => {
        state.simulationTime.setHours(Math.floor(hour), Math.round((hour % 1) * 60), 0, 0);

        if (state.weatherData) {
            const astroData = astronomyService.update(
                state.simulationTime,
                weatherService.latitude ?? 0,
                weatherService.longitude ?? 0,
                20
            );

            updateWeatherLighting(scene, sunLight, moonLight, ambientLight, sky, state.weatherData, astroData);
        }
    };

    // Debug function: force the aurora's Kp (null clears it). The curtain still
    // needs night and a clear-enough sky, so pair it with setDebugTime/Weather.
    window.setDebugAurora = (kp = 9) => {
        weatherEffects.starField?.setAuroraKpOverride?.(kp);
        return weatherEffects.starField?.getAuroraState?.() ?? null;
    };

    // Expose internal objects for verification
    window.aetherDebug = {
        scene,
        sky,
        weatherEffects,
        sunLight,
        moonLight,
        ambientLight,
        getSimulationTime: () => state.simulationTime,
        getWeatherData: () => state.weatherData,
        /**
         * Lights, sky uniforms and fog ease 1 % per rendered frame, so how far
         * they have got depends on the frame rate. Run that ease to its target
         * for the current instant now, so a capture does not.
         */
        settleLighting: (/** @type {number} */ steps = 1000) => {
            const active = getActiveWeatherData(state.simulationTime, getShownWeather(state));
            if (!active) return false;
            const astro = astronomyService.update(
                state.simulationTime,
                weatherService.latitude ?? 0,
                weatherService.longitude ?? 0,
                20
            );
            for (let i = 0; i < steps; i++) {
                updateWeatherLighting(scene, sunLight, moonLight, ambientLight, sky, active, astro);
            }
            return true;
        },
        /** Nowcast coverage, the rate right now, and any precipitation on its way. */
        getNowcastState: () => {
            const nowcast = state.weatherData?.nowcast;
            if (!nowcast) return null;
            const t = state.simulationTime.getTime();
            return {
                from: new Date(nowcast.pieces[0].start),
                to: new Date(nowcast.pieces[nowcast.pieces.length - 1].end),
                now: sampleRates(nowcast, t),
                arrival: getArrival(nowcast, t)
            };
        },
        getLocation: () => ({
            latitude: weatherService.latitude,
            longitude: weatherService.longitude,
            location: weatherService.location
        }),
        toggleDrawer,
        validateDomBindings,
        verifyZIndexStack,
        validateAll: () => {
            console.log('=== Aether Clock Debug Report ===');
            const bindings = validateDomBindings();
            const zIndices = verifyZIndexStack();
            const location = {
                latitude: weatherService.latitude,
                longitude: weatherService.longitude,
                location: weatherService.location
            };
            console.log('Location:', location);
            return { bindings, zIndices, location };
        },
        getDailyForecast: () => state.weatherData?.dailyForecast ?? null,
        getPerformanceMetrics: () => ({
            ...(window.aetherPerf || {}),
            nativeBackend: window.__NATIVE_BACKEND__ || 'js',
            nativeBackends: window.__NATIVE_BACKENDS__ || null,
            particles: weatherEffects.getParticleMetrics?.() || null
        }),
        getForecastPreviewMetrics: () => window.modeController?.forecastUI?.previewMetrics || null,
        getMode: () => window.modeController?.getMode?.(),
        getSceneLayout: () => SCENE_LAYOUT,
        getRendererInfo: () => getRendererInfo(),
        /** Where the planets/zodiac/SGP4 run (worker or inline) and how many requests went each way. */
        getEphemerisState: () => {
            const client = getEphemerisClient();
            return { mode: client.inline ? 'inline' : 'worker', ...client.stats };
        },
        /** Geocentric RA/Dec and apparent magnitude for each rendered planet. */
        getPlanetPositions: () => weatherEffects.starField?.getPlanetPositions?.() ?? [],
        /**
         * Everything the sky is drawing right now — Sun, Moon, and each planet
         * in horizontal coordinates for the active simulation time and
         * location, plus the catalog budget and the compute backend. One call
         * to check the whole sky against a planetarium.
         */
        getSkyBodies: () => {
            const starField = weatherEffects.starField;
            const date = starField?.observerDate ?? state.simulationTime;
            const latitude = starField?.latitude ?? weatherService.latitude ?? 0;
            const longitude = starField?.longitude ?? weatherService.longitude ?? 0;
            return describeSkyBodies({
                date,
                latitude,
                longitude,
                astro: astronomyService.getPositionsForDate(date, latitude, longitude),
                planets: starField?.getPlanetPositions?.() ?? [],
                satellites: starField?.getSatellitePositions?.() ?? [],
                catalog: starField?.getCatalogSummary?.(),
                backend: window.__NATIVE_BACKEND__ || 'js'
            });
        },
        /** Current night-sky overlay state (constellations, planets, labels, skyglow). */
        getNightSkyState: () => {
            const starField = weatherEffects.starField;
            if (!starField) return null;
            return {
                latitude: starField.latitude,
                longitude: starField.longitude,
                date: starField.observerDate,
                cloudCover: starField.cloudCover,
                lightPollution: starField.lightPollution,
                constellations: starField.showConstellations,
                planets: starField.showPlanets,
                labels: starField.showLabels,
                zodiac: starField.showZodiac,
                zodiacMode: starField.zodiacMode,
                satellites: starField.showSatellites,
                milkyWay: starField.getMilkyWayState?.() ?? null,
                opacity: starField._opacity
            };
        },
        /** Next eclipses (with local circumstances), current obscuration, active meteor showers and the streak pool. */
        getSkyEvents: () => {
            const starField = weatherEffects.starField;
            return {
                ...getSkyEvents({
                    date: starField?.observerDate ?? state.simulationTime,
                    latitude: starField?.latitude ?? weatherService.latitude ?? 40.7128,
                    longitude: starField?.longitude ?? weatherService.longitude ?? -74.006,
                    cloudCover: starField?.cloudCover ?? 0,
                    lightPollution: starField?.lightPollution ?? 0
                }),
                streaks: starField?.getMeteorState?.() ?? null
            };
        },
        /** Sun/Moon/planet placements in the twelve signs, under the active convention. */
        getZodiacState: () => weatherEffects.starField?.zodiac?.getState?.() ?? null,
        /** Aurora predicate inputs (latitude, Kp, cloud), its result, and the drawn opacity. */
        getAuroraState: () => weatherEffects.starField?.getAuroraState?.() ?? null,
        /** Tier, LUT backend/run counts, AOD, dust fraction, source (sun/moon), zenith transmittance. */
        getAtmosphereState: () => sky?.userData?.atmosphereController?.getState?.() ?? null,
        /** Volumetric vs billboard clouds and why, the layer field per zone, winds aloft, light, GPU budget. */
        getCloudState: () => weatherEffects.getCloudState?.() ?? null,
        /** Pin the clouds: 'volumetric', 'billboard', or 'auto' (tier + GPU decide). Not persisted. */
        setCloudMode: (/** @type {'auto'|'volumetric'|'billboard'} */ mode) => {
            weatherEffects.cloudVolume?.setMode(mode);
            return weatherEffects.cloudVolume?.whenReady();
        },
        /** Force the sky's atmosphere tier ('low' analytic, 'medium' LUT, 'high' LUT + aerial) until the next quality change. */
        setAtmosphereTier: (/** @type {QualityTier} */ tier) => sky?.userData?.atmosphereController?.setQuality?.(tier),
        setLightPollution: (/** @type {number} */ amount) => weatherEffects.setSkyLayers?.({ lightPollution: amount }),
        /** Turn the satellite layer on/off without persisting; resolves once its chunk has loaded. */
        setSatellites: (visible = true) => weatherEffects.setSkyLayers?.({ satellites: visible }),
        /** Gnomon latitude, drawn hour lines, and what the shadow / ghost / night pointer read right now. */
        getSundialState: () => sundial?.getState?.() ?? null,
        /** Past→present→future narrative driving the zone tints, drift, and temporal band. */
        getTemporalNarrative: () => weatherEffects.narrative ?? null,
        spawnBolt: () => {
            weatherEffects.createLightning();
        },
        getAudioState: () => ambienceEngine?.getState?.() ?? null,
        forceAudioMute: (muted = true) => {
            ambienceEngine?.ensureStarted?.();
            ambienceEngine?.setMuted(muted);
        },
        forceAudioWeather: (/** @type {any} */ overrides) => ambienceEngine?.forceWeatherBed?.(overrides),
        clearForcedAudioWeather: () => ambienceEngine?.forceWeatherBed?.(null)
    };

    // Debug: jump into forecast mode focused on a day index (0-9) at a given hour
    window.setDebugForecastDay = (dayIndex = 0, hour = 12) => {
        console.log('Debug forecast vignette:', dayIndex, hour);
        state.isDebugMode = true;
        const mc = window.modeController;
        if (!mc) return;
        // force mode
        mc.switchMode('forecast').then(() => {
            const fc = mc.forecastController;
            if (fc && fc.days && fc.days[dayIndex]) {
                fc.focusDay(dayIndex);
                fc.setVignetteHour(hour);
                // nudge animation
                console.log('Forecast vignette focused on day', dayIndex, 'hour', hour);
            }
        });
    };

    // Debug: force the live scene to reflect a specific day from the 10-day forecast
    window.setDebugDailyForecast = async (dayIndex = 0) => {
        console.log('Debug daily forecast day:', dayIndex);
        state.isDebugMode = true;

        let daily = state.weatherData?.dailyForecast;
        if (!daily || !daily.length) {
            try {
                daily = await weatherService.getDailyForecast(
                    weatherService.latitude ?? 0,
                    weatherService.longitude ?? 0,
                    10
                );
                if (state.weatherData) {
                    state.weatherData.dailyForecast = daily;
                }
            } catch (e) {
                console.error('No daily forecast available and fetch failed:', e);
                return;
            }
        }

        if (!daily || !daily.length) {
            console.warn('Daily forecast not loaded. Wait for the app to finish initializing.');
            return;
        }

        const index = Math.max(0, Math.min(daily.length - 1, dayIndex));
        const day = daily[index];
        const repDate = weatherService.getDailyForecastRepresentativeTime(
            day,
            weatherService.latitude ?? 0,
            weatherService.longitude ?? 0
        );
        if (!repDate) return;

        const timeline = buildHourlyTimelineFromDay(day, repDate);
        // buildHourlyTimelineFromDay() always sets `time` on every entry.
        const currentMock =
            timeline.find((t) => Math.abs(/** @type {Date} */ (t.time).getTime() - repDate.getTime()) < 3600 * 1000) ||
            timeline[12];

        state.simulationTime = new Date(repDate);
        state.weatherData = /** @type {WeatherData} */ ({
            ...(state.weatherData || {}),
            current: currentMock,
            past: timeline[0],
            forecast: timeline[18],
            timeline,
            dailyForecast: daily,
            location: `Debug Daily Forecast (${day.date})`
        });

        const astroData = astronomyService.update(
            state.simulationTime,
            weatherService.latitude ?? 0,
            weatherService.longitude ?? 0,
            20
        );

        updateWeatherLighting(scene, sunLight, moonLight, ambientLight, sky, state.weatherData, astroData);
        updateWeatherDisplay(state.weatherData, weatherService);

        console.log('Daily forecast debug set to day', index, day.date, day);
    };
}

/**
 * Cleanup debug API
 */
export function cleanupDebugAPI() {
    delete window.setDebugWeather;
    delete window.setDebugTime;
    delete window.setDebugAurora;
    delete window.setDebugDailyForecast;
    delete window.setDebugForecastDay;
    delete window.aetherDebug;
}
