import { showToast } from '../ui.js';
import { t } from '../i18n/strings.js';
import { PREF_KEYS, readPref, writePref } from './prefs.js';

/**
 * Night-sky overlay levels, cycled with `C`. Stars themselves are always on —
 * this only controls how much extra scaffolding is drawn over them.
 * @type {readonly {constellations: boolean, labels: boolean, toast: 'nightSkyOff'|'nightSkyLines'|'nightSkyLabels'}[]}
 */
export const NIGHT_SKY_LEVELS = Object.freeze([
    { constellations: false, labels: false, toast: 'nightSkyOff' },
    { constellations: true, labels: false, toast: 'nightSkyLines' },
    { constellations: true, labels: true, toast: 'nightSkyLabels' }
]);

/**
 * Zodiac overlay levels, cycled with `Z`. Off first, so the scientific sky is
 * what the app shows until someone asks for the symbolic layer.
 * @type {readonly {zodiac: boolean, mode: import('../sky/zodiac.js').ZodiacMode, toast: 'zodiacOff'|'zodiacTropical'|'zodiacSidereal'}[]}
 */
export const ZODIAC_LEVELS = Object.freeze([
    { zodiac: false, mode: 'tropical', toast: 'zodiacOff' },
    { zodiac: true, mode: 'tropical', toast: 'zodiacTropical' },
    { zodiac: true, mode: 'sidereal', toast: 'zodiacSidereal' }
]);

/**
 * @param {string} key
 * @param {number} count
 * @param {number} fallback
 * @returns {number}
 */
function readLevel(key, count, fallback) {
    const saved = readPref(key);
    if (saved === null) return fallback;
    const level = Number(saved);
    return Number.isInteger(level) && level >= 0 && level < count ? level : fallback;
}

/**
 * The persisted night-sky toggles (`C`, `Z`, `S`) and their effect on the sky.
 * @param {{setSkyLayers?: (layers: object) => any}} weatherEffects
 * @returns {{applySaved: () => void, applyShared: (layers: {nightSky: number, zodiac: number, satellites: boolean}) => void, getLevels: () => {nightSky: number, zodiac: number, satellites: boolean}, cycleNightSky: () => void, cycleZodiac: () => void, toggleSatellites: () => void}}
 */
export function createSkyPreferences(weatherEffects) {
    // Stars and planets always render; the constellation scaffolding is opt-in
    // so the sky does not get cluttered.
    let nightSkyLevel = readLevel(PREF_KEYS.nightSky, NIGHT_SKY_LEVELS.length, 1);
    // The zodiacal band is a cultural layer over the astronomy, so it starts
    // off and never changes what the scientific sky draws.
    let zodiacLevel = readLevel(PREF_KEYS.zodiac, ZODIAC_LEVELS.length, 0);
    // Satellites are off by default too; the layer and SGP4 are only fetched
    // the first time someone turns them on.
    let satellitesOn = readPref(PREF_KEYS.satellites) === '1';

    function applyNightSkyLevel() {
        const level = NIGHT_SKY_LEVELS[nightSkyLevel];
        weatherEffects.setSkyLayers?.({ constellations: level.constellations, labels: level.labels, planets: true });
    }

    function applyZodiacLevel() {
        const level = ZODIAC_LEVELS[zodiacLevel];
        weatherEffects.setSkyLayers?.({ zodiac: level.zodiac, zodiacMode: level.mode });
    }

    function applySatellites() {
        // Loaded on demand, so it can be missing: offline and never fetched.
        void Promise.resolve(weatherEffects.setSkyLayers?.({ satellites: satellitesOn })).then((loaded) => {
            if (loaded === false) showToast(t('satellitesUnavailable'), 'warning');
        });
    }

    return {
        applySaved() {
            applyNightSkyLevel();
            applyZodiacLevel();
            if (satellitesOn) applySatellites();
        },
        /** Show a shared link's layers for this visit, without saving them. */
        applyShared(layers) {
            nightSkyLevel = Math.min(NIGHT_SKY_LEVELS.length - 1, Math.max(0, layers.nightSky | 0));
            zodiacLevel = Math.min(ZODIAC_LEVELS.length - 1, Math.max(0, layers.zodiac | 0));
            satellitesOn = !!layers.satellites;
            applyNightSkyLevel();
            applyZodiacLevel();
            applySatellites();
        },
        getLevels() {
            return { nightSky: nightSkyLevel, zodiac: zodiacLevel, satellites: satellitesOn };
        },
        cycleNightSky() {
            nightSkyLevel = (nightSkyLevel + 1) % NIGHT_SKY_LEVELS.length;
            applyNightSkyLevel();
            writePref(PREF_KEYS.nightSky, String(nightSkyLevel));
            showToast(t(NIGHT_SKY_LEVELS[nightSkyLevel].toast));
        },
        cycleZodiac() {
            zodiacLevel = (zodiacLevel + 1) % ZODIAC_LEVELS.length;
            applyZodiacLevel();
            writePref(PREF_KEYS.zodiac, String(zodiacLevel));
            showToast(t(ZODIAC_LEVELS[zodiacLevel].toast));
        },
        toggleSatellites() {
            satellitesOn = !satellitesOn;
            applySatellites();
            writePref(PREF_KEYS.satellites, satellitesOn ? '1' : '0');
            showToast(t(satellitesOn ? 'satellitesOn' : 'satellitesOff'));
        }
    };
}
