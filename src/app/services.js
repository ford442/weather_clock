import { WeatherService } from '../weather.js';
import { AstronomyService } from '../astronomy.js';
import { AmbienceEngine } from '../audio/AmbienceEngine.js';
import { startKpFeed } from '../sky/aurora.js';
import { PREF_KEYS, readPref, writePref } from './prefs.js';

/**
 * The app's long-lived services, plus the ambience toggle button that belongs
 * to the ambience engine.
 * @returns {{weatherService: WeatherService, astronomyService: AstronomyService, ambienceEngine: AmbienceEngine}}
 */
export function createServices() {
    const weatherService = new WeatherService();
    const astronomyService = new AstronomyService();
    const ambienceEngine = new AmbienceEngine();

    const ambienceToggle = document.getElementById('ambience-toggle');
    const storedMuted = readPref(PREF_KEYS.ambienceMuted);
    ambienceEngine.muted = storedMuted === null ? true : storedMuted === 'true';

    function updateAmbienceButton() {
        if (!ambienceToggle) return;
        const muted = ambienceEngine.muted;
        ambienceToggle.setAttribute('aria-pressed', String(!muted));
        ambienceToggle.title = muted ? 'Ambient sound (muted)' : 'Ambient sound (on)';
        ambienceToggle.classList.toggle('active', !muted);
    }
    updateAmbienceButton();

    if (ambienceToggle) {
        ambienceToggle.addEventListener('click', () => {
            ambienceEngine.ensureStarted();
            ambienceEngine.setMuted(!ambienceEngine.muted);
            writePref(PREF_KEYS.ambienceMuted, String(ambienceEngine.muted));
            updateAmbienceButton();
        });
    }

    return { weatherService, astronomyService, ambienceEngine };
}

/**
 * Aurora: live Kp from NOAA SWPC, fire-and-forget so it can never hold up the
 * weather boot. Off under ?test=1 so baselines stay deterministic, unless a
 * spec opts back in with &aurora=live (to stub the endpoint).
 * @param {{setAuroraActivity: (sample: import('../sky/aurora.js').KpSample|null) => void}} weatherEffects
 */
export function startAuroraFeed(weatherEffects) {
    const bootParams = new URLSearchParams(window.location.search);
    if (!bootParams.has('test') || bootParams.get('aurora') === 'live') {
        startKpFeed((sample) => weatherEffects.setAuroraActivity(sample));
    }
}
