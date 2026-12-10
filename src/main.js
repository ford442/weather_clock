import '@fontsource/inter/latin-200.css';
import '@fontsource/inter/latin-300.css';
import '@fontsource/inter/latin-400.css';
import '@fontsource/inter/latin-500.css';
import '@fontsource/inter/latin-700.css';
import '@fontsource/inter/latin-ext-200.css';
import '@fontsource/inter/latin-ext-300.css';
import '@fontsource/inter/latin-ext-400.css';
import '@fontsource/inter/latin-ext-500.css';
import '@fontsource/inter/latin-ext-700.css';

import './registerSW.js';

// main.js only wires the app together. What each piece does lives in src/app/:
// bootstrap (renderer + scene), services (weather, astronomy, ambience, Kp),
// weather-flow (fetch / stale / retry lifecycle), sky-prefs (C/Z/S toggles),
// ui-callbacks, quality, kiosk, and debug-wiring.

import { setupRendererRecovery, getQualityTier } from './rendering.js';
import {
    updateTimeDisplay,
    updateUnitButton,
    updateQualityButton,
    setupEventListeners,
    showToast,
    setupKeyboardShortcuts,
    setReducedMotionPreference
} from './ui.js';
import { t } from './i18n/strings.js';
import { AnimationController } from './animation.js';
import { setupCapture } from './capture/index.js';
import { ModeController } from './ModeController.js';
import { updateAtmosphereTheme } from './atmosphereTheme.js';
import { createScene3d, setupStats } from './app/bootstrap.js';
import { createServices, startAuroraFeed } from './app/services.js';
import { createWeatherFlow } from './app/weather-flow.js';
import { createSkyPreferences } from './app/sky-prefs.js';
import { createQualityChanger } from './app/quality.js';
import { createUICallbacks } from './app/ui-callbacks.js';
import { setupKiosk } from './app/kiosk.js';
import { wireDebugAPI } from './app/debug-wiring.js';

/** @type {AppState} */
const state = {
    weatherData: null,
    simulationTime: new Date(),
    isTimeWarping: false,
    isDebugMode: false,
    timeSpeed: 60,
    reducedMotion: false
};

async function bootstrap() {
    const reducedMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
    state.reducedMotion = reducedMotionQuery.matches;

    const { scene3d, clock, isWebGPU, quality } = await createScene3d();
    const { scene, camera, renderer, pipeline, controls, weatherEffects, groundEffects } = scene3d;
    const services = createServices();
    const { weatherService, ambienceEngine } = services;
    const stats = setupStats(quality);

    const animationController = new AnimationController(state, services, scene3d);
    setupRendererRecovery({ ...scene3d, isWebGPU }, animationController, { showToast });
    const changeQuality = createQualityChanger({ animationController, scene3d, clock, stats });
    animationController.setQualityChangeHandler(changeQuality);

    const weatherFlow = createWeatherFlow({ state, weatherService, groundEffects });

    // A mode (Timeline/Forecast) whose data could not load rolled back to where
    // the user was; ModeController dispatches this instead of rejecting.
    window.addEventListener('modeerror', (event) => {
        const { mode } = /** @type {CustomEvent<{mode: string}>} */ (event).detail;
        showToast(t('modeLoadFailed', mode), 'error');
    });

    setupKiosk();
    const skyPrefs = createSkyPreferences(weatherEffects);

    /** @type {ReturnType<typeof setupCapture>|null} */
    let capture = null;
    /** @type {ModeController|null} */
    let modeController = null;
    /** @param {boolean} isReduced */
    const applyReducedMotionPreference = (isReduced) => {
        state.reducedMotion = isReduced;
        document.body.classList.toggle('reduced-motion', isReduced);
        setReducedMotionPreference(isReduced);
        if (isReduced && state.isTimeWarping) {
            state.isTimeWarping = false;
            document.body.classList.toggle('time-warping', false);
        }
        weatherEffects.setReducedMotion?.(isReduced);
        modeController?.setReducedMotion?.(isReduced);
        capture?.setReducedMotion(isReduced);
        ambienceEngine.setReducedMotion(isReduced);
    };

    updateTimeDisplay(state.simulationTime, state.isTimeWarping);
    updateUnitButton(weatherService);
    updateQualityButton(getQualityTier());

    modeController = new ModeController(scene, camera, controls, renderer, weatherService, state);
    animationController.setModeController(modeController);
    window.modeController = modeController;
    applyReducedMotionPreference(state.reducedMotion);
    reducedMotionQuery.addEventListener('change', (event) => applyReducedMotionPreference(event.matches));

    skyPrefs.applySaved();

    const callbacks = createUICallbacks({ state, weatherService, weatherFlow, skyPrefs, changeQuality });
    setupEventListeners(callbacks, modeController);
    setupKeyboardShortcuts(callbacks);

    wireDebugAPI(state, services, scene3d);

    // Photo mode + time-lapse export (buttons wire themselves; shortcuts
    // go through the shared callbacks object).
    capture = setupCapture({ state, renderer, pipeline, animationController, modeController, showToast });
    callbacks.onCapturePhoto = capture.capturePhoto;
    callbacks.onToggleTimelapse = capture.toggleTimelapse;
    capture.setReducedMotion(state.reducedMotion);

    if (state.weatherData) {
        updateAtmosphereTheme(renderer, scene, state.weatherData);
    }

    animationController.start(clock, stats);

    if (!navigator.onLine) {
        weatherFlow.showLatestOfflineStatus();
    }

    startAuroraFeed(weatherEffects);

    await weatherFlow.fetchAndDisplayWeather();
    weatherFlow.startRefreshTimer();
}

bootstrap().catch((error) => {
    console.error('Application initialization failed:', error);
    showToast(t('graphicsInitFailed'), 'error', 8000);
});
