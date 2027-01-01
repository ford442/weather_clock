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
import { createReplayLauncher } from './app/replay.js';
import { setupKiosk } from './app/kiosk.js';
import { wireDebugAPI } from './app/debug-wiring.js';
import { buildShareUrl, decodeSkyState, sharedPlaceName } from './app/share-state.js';
import { wantsOffscreenRenderer } from './offscreen/detect.js';

/** @type {AppState} */
const state = {
    weatherData: null,
    simulationTime: new Date(),
    isTimeWarping: false,
    isDebugMode: false,
    timeSpeed: 60,
    reducedMotion: false,
    isTimeFrozen: false
};

// A shared link (#sky=…) reopens one moment: place, instant, layers, mode.
const sharedMoment = decodeSkyState(window.location.hash);
if (sharedMoment) {
    state.simulationTime = new Date(sharedMoment.time);
    state.isTimeFrozen = true;
}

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

    const weatherFlow = createWeatherFlow({
        state,
        weatherService,
        groundEffects,
        sharedLocation: sharedMoment && {
            latitude: sharedMoment.latitude,
            longitude: sharedMoment.longitude,
            name: sharedPlaceName(sharedMoment.latitude, sharedMoment.longitude)
        }
    });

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
    if (sharedMoment) {
        skyPrefs.applyShared(sharedMoment.layers);
        showToast(t('viewingSharedMoment'), 'info', 4000);
    }

    const replay = createReplayLauncher({ state, weatherService, groundEffects, modeController });
    /** @type {import('./app/ui-callbacks.js').UICallbacks} */
    const callbacks = createUICallbacks({ state, weatherService, weatherFlow, skyPrefs, changeQuality, replay });
    setupEventListeners(callbacks, modeController);
    setupKeyboardShortcuts(callbacks);

    wireDebugAPI(state, services, scene3d);

    // Photo mode + time-lapse export (buttons wire themselves; shortcuts
    // go through the shared callbacks object).
    const getShareUrl = () =>
        buildShareUrl({
            latitude: weatherService.latitude ?? 0,
            longitude: weatherService.longitude ?? 0,
            time: state.simulationTime.getTime(),
            layers: skyPrefs.getLevels(),
            mode: /** @type {import('./app/share-state.js').ShareMode} */ (modeController?.currentMode ?? 'clock')
        });
    // capture/ types the toast type loosely as `string`; the real one takes the ToastType union.
    const captureToast = /** @type {(message: string, type?: string, durationMs?: number) => void} */ (showToast);
    capture = setupCapture({
        state,
        renderer,
        pipeline,
        animationController,
        modeController,
        showToast: captureToast,
        getShareUrl
    });
    if (window.aetherDebug) {
        window.aetherDebug.getShareUrl = getShareUrl;
        window.aetherDebug.renderPhoto = capture.renderPhoto;
        window.aetherDebug.getReplayState = replay.getState;
    }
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
    if (sharedMoment && sharedMoment.mode !== 'clock') await modeController.switchMode(sharedMoment.mode);
    else if (sharedMoment) await replay.openSharedMoment(sharedMoment.time);
    weatherFlow.startRefreshTimer();
}

// `?offscreen=1`: the render-worker prototype (#193) replaces the whole boot.
// It is opt-in and not precached, so offline before its first use it cannot
// load; the standard renderer takes over then.
const bootOffscreen = () =>
    import('./offscreen/offscreen-app.js')
        .then(({ bootstrapOffscreen }) => bootstrapOffscreen(state))
        .catch((error) => {
            console.warn('Offscreen renderer unavailable, using the standard one:', error);
            showToast(t('optionalRendererUnavailable'), 'warning', 8000);
            return bootstrap();
        });
const boot = wantsOffscreenRenderer() ? bootOffscreen() : bootstrap();
boot.then(() => {
    // Startup has settled: the first weather load and its extras are done (or
    // failed and said so). The e2e specs wait for this instead of sleeping.
    document.body.dataset.appReady = 'true';
}).catch((error) => {
    console.error('Application initialization failed:', error);
    showToast(t('graphicsInitFailed'), 'error', 8000);
});
