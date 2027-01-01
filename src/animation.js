// Animation loop and time management
import * as THREE from 'three';
import { updateMoonVisuals } from './moonPhase.js';
import { EclipseCorona, alignMoonForSolarEclipse } from './effects/eclipse-visuals.js';
import { estimateDanjonL } from './sky/eclipses.js';
import { updateWeatherLighting, REPLAY_TRANSITION_SPEED } from './weatherLighting.js';
import { getActiveWeatherData, getShownWeather } from './weather-simulation.js';
import {
    updateTimeDisplay,
    updateWeatherDisplay,
    updateSunriseSunset,
    updateWindCompass,
    updatePanelTheme,
    drawSparkline,
    updateTimelineScrubber
} from './ui.js';
import { updateAtmosphereTheme } from './atmosphereTheme.js';
import { getQualityTier } from './rendering.js';
import { GpuQualityGovernor, QUALITY_LADDER } from './app/gpu-quality.js';
import { setFrameTimingSource } from './webgpu/RendererFactory.js';

const ANIMATION_CONFIG = {
    realTimeScale: 1.0,
    warpTimeScale: 1440.0, // 24 h in 60 s
    weatherUpdateThrottle: 0.1, // 10 % chance per frame during time warp
    themeUpdateInterval: 500, // ms between panel-theme updates
    reducedMotionParticleFrameInterval: 3
};

/**
 * @typedef {object} PerformanceMetrics
 * @property {number} fps
 * @property {QualityTier} quality
 * @property {string} mode
 * @property {number} sampleCount
 * @property {unknown} [forecastPreview]
 * @property {string} [nativeBackend]
 * @property {Record<string, string>|null} [nativeBackends]
 * @property {unknown} [particles]
 * @property {number|null} [gpuMedianMs]
 * @property {number} [gpuSamples]
 */

export class AnimationController {
    /**
     * @param {AppState} state
     * @param {AnimationControllerServices} services
     * @param {Scene3D} scene3d
     */
    constructor(state, services, scene3d) {
        this.state = state;
        this.services = services;
        this.scene3d = scene3d;
        this.isRunning = false;
        this.modeController = null; // Set by main.js after initialization
        this.rafId = null;
        /** @type {{start?: () => void, stop?: () => void, getDelta: () => number}|null} */
        this.clock = null;
        /** @type {{update: () => void}|null} */
        this.stats = null;
        this._visibilityBound = false;
        this._suspensions = new Set();
        this._reducedMotionFrameCount = 0;
        this._reducedMotionDelta = 0;

        // Throttle trackers
        this._lastThemeMs = 0;
        this._lastSparklineHour = -1;
        this._lastSunriseDay = -1; // track day to avoid per-frame DOM updates
        this.dailyScene = null;
        /** @type {EclipseCorona|null} */
        this.eclipseCorona = null;
        this.dailySceneClass = null;
        this.dailySceneLoadPromise = null;
        this.qualityChangeHandler = null;
        this.qualityChangePending = false;

        // Measured GPU time drives quality when the backend can time frames;
        // the FPS heuristic below is the fallback.
        /** @type {import('./webgpu/GpuFrameTimer.js').GpuFrameTimer|null} */
        this.gpuTimer = scene3d?.gpuTimer?.supported ? scene3d.gpuTimer : null;
        this.gpuGovernor = this.gpuTimer ? new GpuQualityGovernor(getQualityTier()) : null;
        this._lastGovernorCheck = 0;
        if (scene3d?.gpuTimer) {
            setFrameTimingSource(() => ({
                ...scene3d.gpuTimer.getStats(),
                rung: this.gpuGovernor ? { index: this.gpuGovernor.rung, ...this.gpuGovernor.current() } : null,
                lastStep: this.gpuGovernor?.lastStep ?? null
            }));
        }

        // FPS tracking for auto-downgrade
        /** @type {number[]} */
        this.fpsSamples = [];
        this.lastFpsCheckTime = performance.now();
        /** @type {PerformanceMetrics} */
        this.performanceMetrics = {
            fps: 0,
            quality: getQualityTier(),
            mode: 'clock',
            sampleCount: 0
        };
    }

    /**
     * Set the mode controller reference for timeline updates
     * @param {import('./ModeController.js').ModeController} controller
     */
    setModeController(controller) {
        this.modeController = controller;
        controller?.setForecastSceneLoader?.(() => this.prepareDailyScene());
    }

    /** @param {((tier: QualityTier, info?: {automatic?: boolean, gpuMs?: number, fps?: number}) => unknown)|null} handler */
    setQualityChangeHandler(handler) {
        this.qualityChangeHandler = handler;
    }

    /**
     * Start the rAF loop
     * @param {{start?: () => void, stop?: () => void, getDelta: () => number}} [clock]
     * @param {{update: () => void}} [stats]
     */
    start(clock, stats) {
        this.clock = clock || this.clock;
        this.stats = stats || this.stats;
        if (this.isRunning || this._suspensions.size > 0 || (typeof document !== 'undefined' && document.hidden))
            return;
        this.isRunning = true;
        this._ensureVisibilityHandler();
        this.clock?.start?.();
        this.clock?.getDelta?.();

        const animate = () => {
            if (!this.isRunning) return;
            this.rafId = requestAnimationFrame(animate);
            this.stats?.update();
            this.update(/** @type {{getDelta: () => number}} */ (this.clock).getDelta());
        };

        animate();
    }

    _ensureVisibilityHandler() {
        if (this._visibilityBound || typeof document === 'undefined') return;
        document.addEventListener('visibilitychange', () => {
            if (document.hidden) {
                this.suspend('visibility');
                this.clock?.stop?.();
                return;
            }
            this.resume('visibility');
        });
        this._visibilityBound = true;
    }

    /**
     * Per-frame update
     * @param {number} delta seconds since the previous frame
     */
    update(delta) {
        const { state, services, scene3d } = this;
        const { weatherService, astronomyService, ambienceEngine } = services;
        const {
            scene,
            pipeline,
            sky,
            sundial,
            moonGroup,
            weatherEffects,
            groundEffects,
            sunLight,
            moonLight,
            ambientLight,
            controls,
            renderer
        } = scene3d;

        // ── GPU-timed quality, else FPS tracking & auto-downgrade ──
        if (this.gpuGovernor) {
            this._governQuality();
        } else if (typeof window !== 'undefined') {
            const now = performance.now();
            const fps = delta > 0 ? 1 / delta : 60;
            this.fpsSamples.push(fps);
            if (this.fpsSamples.length > 300) {
                this.fpsSamples.shift();
            }

            if (now - this.lastFpsCheckTime >= 5000) {
                this.lastFpsCheckTime = now;
                if (this.fpsSamples.length >= 150) {
                    const avgFps = this.fpsSamples.reduce((a, b) => a + b, 0) / this.fpsSamples.length;
                    const currentTier = getQualityTier();
                    this.performanceMetrics = {
                        fps: Math.round(avgFps),
                        quality: currentTier,
                        mode: this.modeController?.getMode?.() || 'clock',
                        sampleCount: this.fpsSamples.length,
                        forecastPreview: this.modeController?.forecastUI?.previewMetrics || null,
                        nativeBackend: window.__NATIVE_BACKEND__ || 'js',
                        nativeBackends: window.__NATIVE_BACKENDS__ || null,
                        particles: weatherEffects?.getParticleMetrics?.() || null
                    };
                    window.aetherPerf = this.performanceMetrics;

                    if (avgFps < 30) {
                        /** @type {'medium'|'low'|null} */
                        let nextTier = null;
                        if (currentTier === 'high') {
                            nextTier = 'medium';
                        } else if (currentTier === 'medium') {
                            nextTier = 'low';
                        }

                        if (nextTier && this.qualityChangeHandler && !this.qualityChangePending) {
                            this.qualityChangePending = true;
                            this.fpsSamples = [];
                            Promise.resolve()
                                .then(() =>
                                    this.qualityChangeHandler?.(nextTier, {
                                        automatic: true,
                                        fps: Math.round(avgFps)
                                    })
                                )
                                .finally(() => {
                                    this.qualityChangePending = false;
                                });
                        }
                    }
                }
            }
        }

        // ── Advance simulation time ──
        const { replay } = state;
        if (replay) {
            // Only the time-lapse recorder sets isTimeWarping during a replay.
            const timeScale = state.isTimeWarping ? state.timeSpeed : null;
            state.simulationTime = new Date(replay.step(state.simulationTime.getTime(), delta, timeScale));
        } else {
            const timeScale = state.isTimeFrozen
                ? 0
                : state.isTimeWarping
                  ? state.timeSpeed
                  : ANIMATION_CONFIG.realTimeScale;
            state.simulationTime = new Date(state.simulationTime.getTime() + delta * 1000 * timeScale);
        }
        const shownWeather = getShownWeather(state);

        const shouldUpdateReducedMotionEffects = !state.reducedMotion || this._shouldUpdateReducedMotionEffects(delta);

        // ── Orbit controls damping ──
        if (controls) controls.update();

        // ── Sundial / Astro / normal updates (skipped when actively driving a forecast vignette) ──
        const mc = this.modeController;
        const inForecastVignette = !!(mc && mc.isForecastMode && mc.isForecastMode() && mc._focusedForecast);
        /** @type {ReturnType<import('./astronomy.js').AstronomyService['update']>|null} */
        let astroData = null;
        if (!inForecastVignette) {
            const lat = weatherService.latitude;
            const lon = weatherService.longitude;
            astroData = astronomyService.update(state.simulationTime, lat, lon, 20);

            // Same instant and observer as the sun light, so the gnomon's shadow
            // and the night pointer read one clock.
            sundial.update(state.simulationTime, astroData);

            sunLight.position.copy(astroData.sunPosition);
            // During a solar eclipse the scene moon is laid over the sun at the
            // observer's real (topocentric) separation.
            alignMoonForSolarEclipse(astroData.moonPosition, astroData.sunPosition, astroData.eclipse?.solar);
            moonGroup.position.copy(astroData.moonPosition);
            moonGroup.lookAt(0, 0, 0);
            moonLight.position.copy(astroData.moonPosition);

            // Constellations and planets follow the same simulated instant and
            // location as the sun and moon.
            weatherEffects.setSkyObserver?.({
                date: state.simulationTime,
                latitude: lat,
                longitude: lon
            });
        } // end !inForecastVignette guard for sundial/astro

        if (astroData?.sunPosition) {
            const lunar = astroData.eclipse?.lunar ?? null;
            updateMoonVisuals(moonGroup, astroData.sunPosition, astroData.moonlight, {
                lunar,
                danjonL: lunar?.umbralFraction
                    ? estimateDanjonL(shownWeather?.airQuality?.aerosolOpticalDepth)
                    : undefined
            });
            if (!this.eclipseCorona) this.eclipseCorona = new EclipseCorona(scene);
            this.eclipseCorona.update(astroData.sunPosition, astroData.eclipse?.solar);
        }

        // ── Time display ──
        updateTimeDisplay(state.simulationTime, state.isTimeWarping);
        updateTimelineScrubber(state.simulationTime, state.isTimeWarping, state.timeSpeed);

        // Update sunrise/sunset only when the day changes (not every frame)
        const simDay = state.simulationTime.getDate();
        if (astroData && simDay !== this._lastSunriseDay && astroData.sunrise && astroData.sunset) {
            updateSunriseSunset(astroData.sunrise, astroData.sunset);
            this._lastSunriseDay = simDay;
        }

        // Get active weather data (skip heavy path in forecast vignette)
        /** @type {ReturnType<typeof getActiveWeatherData>} */
        let activeWeatherData = null;
        if (!inForecastVignette) {
            activeWeatherData = getActiveWeatherData(state.simulationTime, shownWeather);
        }

        if (activeWeatherData) {
            // activeWeatherData is only ever set alongside astroData, both gated by
            // the same `!inForecastVignette` check above, so astroData is guaranteed
            // non-null here even though TS can't correlate the two variables.
            const astro = /** @type {NonNullable<typeof astroData>} */ (astroData);

            // Lighting
            if (astro.sunPosition.lengthSq() > 0) {
                updateWeatherLighting(
                    scene,
                    sunLight,
                    moonLight,
                    ambientLight,
                    sky,
                    {
                        current: activeWeatherData.current,
                        past: activeWeatherData.past,
                        forecast: activeWeatherData.forecast
                    },
                    astro,
                    replay ? REPLAY_TRANSITION_SPEED : undefined
                );
            }

            // Weather effects
            weatherEffects.setSkyObserver?.({ cloudCover: activeWeatherData.current?.cloudCover });
            const empty = { weatherCode: 0, windSpeed: 0, windDirection: 0 };
            if (shouldUpdateReducedMotionEffects) {
                weatherEffects.update(
                    activeWeatherData.past || empty,
                    activeWeatherData.current || empty,
                    activeWeatherData.forecast || empty,
                    state.reducedMotion ? this._consumeReducedMotionDelta() : delta,
                    ambientLight.color,
                    sunLight.position,
                    moonLight.position,
                    sunLight.color,
                    moonLight.color
                );
            }

            if (shouldUpdateReducedMotionEffects && activeWeatherData.current?.windDirection != null) {
                updateWindCompass(activeWeatherData.current.windDirection);
            }

            // ── Ground/sundial weather reactions (snow, wetness/reflection, foliage, frost) ──
            if (shouldUpdateReducedMotionEffects) {
                groundEffects.update(activeWeatherData.current, state.simulationTime, delta, astro);
                const shimmer = groundEffects.computeHeatShimmer(activeWeatherData.current);
                const tierAllowsShimmer = getQualityTier() !== 'low';
                pipeline.setHeatShimmer?.({
                    enabled: shimmer.enabled && tierAllowsShimmer,
                    intensity: shimmer.intensity
                });
            }

            // Throttled weather display update during time warp
            if (!replay && state.isTimeWarping && Math.random() < ANIMATION_CONFIG.weatherUpdateThrottle) {
                updateWeatherDisplay(
                    {
                        ...state.weatherData,
                        current: activeWeatherData.current,
                        past: activeWeatherData.past ?? undefined,
                        forecast: activeWeatherData.forecast ?? undefined
                    },
                    weatherService
                );
            }

            // ── Panel theme (throttled: ~2 Hz) ──
            const nowMs = performance.now();
            if (nowMs - this._lastThemeMs > ANIMATION_CONFIG.themeUpdateInterval) {
                this._lastThemeMs = nowMs;

                // dayFactor: normalised sin of sun altitude (-1 night … +1 noon)
                const dayFactor = astro.sunPosition.y / 20;
                const weatherSeverity = activeWeatherData.current?.severity ?? 0;

                // tempTrend: how much warmer/cooler today is vs the same date last year
                // clamped to ±1 over a 10 °C swing
                const histTemp = replay ? null : state.weatherData?.historicalYearAgo?.temp;
                const currTemp = activeWeatherData.current?.temp;
                const tempTrend =
                    histTemp != null && currTemp != null ? Math.max(-1, Math.min(1, (currTemp - histTemp) / 10)) : 0;

                updatePanelTheme(dayFactor, weatherSeverity, tempTrend);
            }

            // ── Sparkline — redraw when the simulation hour rolls over ──
            const simHour = Math.floor(state.simulationTime.getTime() / 3_600_000);
            if (!replay && simHour !== this._lastSparklineHour && state.weatherData) {
                this._lastSparklineHour = simHour;
                drawSparkline(state.simulationTime, state.weatherData, weatherService);
            }
        } else {
            // No data — still run effects at idle
            const empty = { weatherCode: 0, windSpeed: 0, windDirection: 0 };
            if (shouldUpdateReducedMotionEffects) {
                weatherEffects.update(
                    empty,
                    empty,
                    empty,
                    state.reducedMotion ? this._consumeReducedMotionDelta() : delta,
                    ambientLight.color
                );
            }
        }

        // ── Lightning flash ──
        if (weatherEffects.getLightningFlash?.() > 0) {
            const flash = weatherEffects.getLightningFlash();
            ambientLight.intensity += flash;

            const flashColor = new THREE.Color(0xaaddff);
            ambientLight.color.lerp(flashColor, Math.min(1.0, flash * 0.8));

            if (scene.fog) {
                scene.fog.color.copy(ambientLight.color).multiplyScalar(0.8);
            }
        }

        // ── Ambient audio ──
        if (ambienceEngine?.started) {
            const flash = weatherEffects.getLightningFlash?.() || 0;
            const dayFactor = astroData?.sunPosition ? astroData.sunPosition.y / 20 : 0;
            const distanceKm = weatherEffects.getLightningDistanceKm?.();
            ambienceEngine.update(delta, activeWeatherData?.current, dayFactor, flash, distanceKm);
        }

        // ── Timeline update (if in timeline mode) ──
        if (this.modeController?.isTimelineMode() && this.modeController.timelineController) {
            this.modeController.timelineController.update(delta);
        }

        if (this.modeController?.isForecastMode() && this.modeController.forecastController) {
            this.modeController.forecastController.update(delta);
        }

        // ── Forecast vignette drive (single-day live 3D) ──
        const fc = this.modeController;
        if (fc?.isForecastMode() && fc._focusedForecast && state.weatherData) {
            const { day, repDate } = fc._focusedForecast;
            const dailyScene = this._ensureDailyScene();
            if (dailyScene) {
                dailyScene.setLocation(weatherService.latitude, weatherService.longitude);
                dailyScene.setDay(day, {
                    representativeTime: repDate,
                    hour: fc.forecastController?.vignetteHour
                });
                dailyScene.setEnabled(true);
                dailyScene.update(delta);

                // Keep the weather panel's wind compass in sync with the focused day.
                const snap = dailyScene.getSnapshot();
                if (snap?.windDirection != null) updateWindCompass(snap.windDirection);
            }
        } else {
            this.dailyScene?.setEnabled(false);
        }

        // ── Atmosphere theme (drives CSS custom properties) ──
        if (state.weatherData) {
            const themed = replay ? { ...state.weatherData, current: activeWeatherData?.current } : state.weatherData;
            updateAtmosphereTheme(renderer, scene, /** @type {WeatherData} */ (themed));
        }

        this.gpuTimer?.begin();
        pipeline.render();
        this.gpuTimer?.end();

        // Last, because the replay may close here and put the live clock back.
        replay?.onFrame?.(activeWeatherData);
    }

    /**
     * The user chose a tier: it becomes the governor's ceiling and rung.
     * @param {QualityTier} tier
     */
    onUserQualityTier(tier) {
        this.gpuGovernor?.setUserTier(tier, performance.now());
        this.gpuTimer?.reset();
    }

    /** Walk the quality ladder from the rolling GPU-time median (twice a second). */
    _governQuality() {
        const timer = /** @type {import('./webgpu/GpuFrameTimer.js').GpuFrameTimer} */ (this.gpuTimer);
        const governor = /** @type {GpuQualityGovernor} */ (this.gpuGovernor);
        const now = performance.now();
        if (now - this._lastGovernorCheck < 500) return;
        this._lastGovernorCheck = now;
        const stats = timer.getStats();
        this.performanceMetrics = {
            ...this.performanceMetrics,
            quality: getQualityTier(),
            gpuMedianMs: stats.medianMs,
            gpuSamples: stats.samples
        };
        if (typeof window !== 'undefined') window.aetherPerf = this.performanceMetrics;
        if (this.qualityChangePending) return;
        const next = governor.observe(stats.medianMs, stats.samples, now);
        if (next == null) return;
        const rung = QUALITY_LADDER[next];
        const medianMs = Math.round((stats.medianMs ?? 0) * 10) / 10;
        timer.reset();
        const applySky = () => this.scene3d.weatherEffects?.starField?.setQuality?.(rung.sky);
        if (rung.render === getQualityTier() || !this.qualityChangeHandler) {
            applySky();
            return;
        }
        this.qualityChangePending = true;
        Promise.resolve()
            .then(() => this.qualityChangeHandler?.(rung.render, { automatic: true, gpuMs: medianMs }))
            .then(applySky)
            .finally(() => {
                this.qualityChangePending = false;
            });
    }

    /**
     * Bring the sky's ephemeris layers to an exact instant (no interpolation)
     * before a capture renders it.
     * @param {Date} [date]
     * @returns {Promise<void>}
     */
    async syncEphemeris(date = this.state.simulationTime) {
        await this.scene3d?.weatherEffects?.starField?.syncEphemeris?.(date);
    }

    _ensureDailyScene() {
        if (this.dailyScene) return this.dailyScene;
        if (!this.dailySceneClass) return null;
        const { scene, sky, sundial, moonGroup, weatherEffects, sunLight, moonLight, ambientLight } = this.scene3d;
        this.dailyScene = new this.dailySceneClass({
            scene,
            sky,
            sundial,
            moonGroup,
            weatherEffects,
            sunLight,
            moonLight,
            ambientLight,
            astronomyService: this.services.astronomyService,
            lat: this.services.weatherService.latitude,
            lon: this.services.weatherService.longitude,
            quality: 'focused'
        });
        return this.dailyScene;
    }

    async prepareDailyScene() {
        if (!this.dailySceneLoadPromise) {
            this.dailySceneLoadPromise = import('./dailyScene.js').then(({ DailyScene }) => {
                this.dailySceneClass = DailyScene;
                return this._ensureDailyScene();
            });
        }
        return this.dailySceneLoadPromise;
    }

    /** @param {number} delta */
    _shouldUpdateReducedMotionEffects(delta) {
        this._reducedMotionFrameCount += 1;
        this._reducedMotionDelta += delta;
        return this._reducedMotionFrameCount >= ANIMATION_CONFIG.reducedMotionParticleFrameInterval;
    }

    _consumeReducedMotionDelta() {
        const accumulatedDelta = this._reducedMotionDelta || 0;
        this._reducedMotionFrameCount = 0;
        this._reducedMotionDelta = 0;
        return accumulatedDelta || 0.016;
    }

    stop() {
        this.isRunning = false;
        if (this.rafId != null) {
            cancelAnimationFrame(this.rafId);
            this.rafId = null;
        }
    }

    /** Pause until the matching reason is resumed. Multiple reasons may overlap. */
    suspend(reason = 'manual') {
        this._suspensions.add(reason);
        this.stop();
    }

    resume(reason = 'manual') {
        this._suspensions.delete(reason);
        if (this._suspensions.size === 0 && this.clock && this.stats) {
            this.start(this.clock, this.stats);
        }
    }

    dispose() {
        this.stop();
        this.dailyScene?.dispose();
        this.dailyScene = null;
    }
}

export { ANIMATION_CONFIG };
