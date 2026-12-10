import { setupDebugAPI } from '../debug.js';

/**
 * Expose `window.setDebugWeather`, `window.setDebugTime`, and `window.aetherDebug`.
 * @param {AppState} state
 * @param {{weatherService: import('../weather.js').WeatherService, astronomyService: import('../astronomy.js').AstronomyService, ambienceEngine: import('../audio/AmbienceEngine.js').AmbienceEngine}} services
 * @param {any} scene3d - The bag from {@link import('./bootstrap.js').createScene3d}.
 */
export function wireDebugAPI(state, { weatherService, astronomyService, ambienceEngine }, scene3d) {
    const { scene, sky, sundial, weatherEffects, sunLight, moonLight, ambientLight } = scene3d;
    setupDebugAPI(
        state,
        { weatherService, astronomyService },
        { scene, sky, sundial, weatherEffects, sunLight, moonLight, ambientLight, ambienceEngine }
    );
}
