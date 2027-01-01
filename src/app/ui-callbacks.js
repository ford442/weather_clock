import { isWeatherRateLimited } from '../net/openMeteoClient.js';
import {
    updateWeatherDisplay,
    updateUnitButton,
    setSearchLoading,
    showLocationNotice,
    hideLocationNotice,
    drawSparkline,
    showToast
} from '../ui.js';
import { t, formatTemp } from '../i18n/strings.js';
import { savePreferences } from './prefs.js';

/**
 * The callbacks object `createUICallbacks()` returns, once capture has added its two handlers.
 * @typedef {ReturnType<typeof createUICallbacks> & { onCapturePhoto?: () => void, onToggleTimelapse?: () => void }} UICallbacks
 */

/**
 * The callbacks object the UI event listeners and keyboard shortcuts drive.
 * Capture adds `onCapturePhoto` / `onToggleTimelapse` to it later (see {@link UICallbacks}).
 * @param {{
 *   state: AppState,
 *   weatherService: import('../weather.js').WeatherService,
 *   weatherFlow: import('./weather-flow.js').WeatherFlow,
 *   skyPrefs: ReturnType<typeof import('./sky-prefs.js').createSkyPreferences>,
 *   changeQuality: (tier: QualityTier) => Promise<void>,
 *   replay?: ReturnType<typeof import('./replay.js').createReplayLauncher>
 * }} deps
 */
export function createUICallbacks({ state, weatherService, weatherFlow, skyPrefs, changeQuality, replay }) {
    const { applyWeatherData, refreshWeather, handleRateLimited, liveFetchOptions } = weatherFlow;
    let searchRequestId = 0;

    return {
        onRetryLocation: async () => {
            const locationEl = document.getElementById('location');
            const previousName = weatherService.location;
            if (locationEl) locationEl.textContent = 'Retrying…';
            try {
                // A click is the user gesture that makes asking for permission fair.
                const status = await weatherService.getLocation({ userInitiated: true });
                showLocationNotice(status);
                if (status.source === 'fallback' && state.weatherData && status.name === previousName) {
                    // Nothing changed; don't spend an API call (or a 429) re-fetching the same place.
                    if (locationEl) locationEl.textContent = previousName;
                    return;
                }
                const data = await weatherService.fetchWeather(liveFetchOptions);
                await applyWeatherData(data);
            } catch (error) {
                console.error('Location retry failed:', error);
                if (locationEl) locationEl.textContent = 'Location unavailable';
                showToast(t('locationNotDetected'), 'error');
            }
        },

        onRetryWeather: () => refreshWeather({ manual: true }),

        onToggleUnit: () => {
            weatherService.toggleUnit();
            updateUnitButton(weatherService);
            if (state.replay) {
                state.replay.needsDisplay = true;
            } else if (state.weatherData) {
                updateWeatherDisplay(state.weatherData, weatherService);
                drawSparkline(state.simulationTime, state.weatherData, weatherService);
            }
            savePreferences(weatherService);
        },

        // The tier comes straight from a button's data-quality attribute.
        onSetQuality: (/** @type {string|undefined} */ tier) => changeQuality(/** @type {QualityTier} */ (tier)),

        onCycleNightSky: () => skyPrefs.cycleNightSky(),
        onCycleZodiac: () => skyPrefs.cycleZodiac(),
        onToggleSatellites: () => skyPrefs.toggleSatellites(),

        onSearch: async (/** @type {string} */ query) => {
            if (!query) return;
            const requestId = ++searchRequestId;
            setSearchLoading(true);
            try {
                const results = await weatherService.searchLocation(query);
                if (requestId !== searchRequestId) return;
                if (results && results.length > 0) {
                    const best = results[0];
                    const isUS = best.address?.country_code === 'us';
                    weatherService.countryCode = best.address?.country_code ?? null;
                    weatherService.setWindUnit(isUS ? 'imperial' : 'metric');
                    weatherService.setManualLocation(best.lat, best.lon, best.display_name.split(',')[0]);
                    hideLocationNotice();

                    const locationEl = document.getElementById('location');
                    if (locationEl) locationEl.textContent = 'Updating…';
                    const data = await weatherService.fetchWeather(liveFetchOptions);
                    if (requestId !== searchRequestId) return;
                    await applyWeatherData(data);

                    const searchInput = /** @type {HTMLInputElement|null} */ (
                        document.getElementById('location-search')
                    );
                    if (searchInput) searchInput.value = '';
                } else {
                    showToast(t('noResultsFor', query), 'error');
                }
            } catch (caught) {
                const error = /** @type {{code?: string, isOffline?: boolean}|null|undefined} */ (caught);
                if (error?.code === 'ABORTED') return;
                console.error('Search failed:', caught);
                // The header was set to "Updating…" for a fetch that never finished.
                const locationEl = document.getElementById('location');
                if (locationEl && locationEl.textContent === 'Updating…') {
                    locationEl.textContent = state.weatherData?.location ?? weatherService.location;
                }
                if (isWeatherRateLimited(caught)) {
                    handleRateLimited(caught);
                    return;
                }
                showToast(
                    error?.isOffline
                        ? 'Search unavailable while offline.'
                        : 'Search failed. Check your connection and try again.',
                    'error'
                );
            } finally {
                if (requestId === searchRequestId) setSearchLoading(false);
            }
        },

        onToggleReplay: () => replay?.toggle(),

        // The time keys drive whichever clock is running: a replay while one is open.
        onToggleTimeWarp: () => {
            if (state.replay) {
                replay?.togglePlay();
                return;
            }
            if (state.reducedMotion && !state.isTimeWarping) {
                showToast(t('timeWarpDisabledReducedMotion'), 'info', 2500);
                return;
            }
            state.isTimeWarping = !state.isTimeWarping;
            state.isTimeFrozen = false;
            document.body.classList.toggle('time-warping', state.isTimeWarping);
        },

        onScrub: (/** @type {number} */ dayFraction) => {
            const startOfDay = new Date(state.simulationTime);
            startOfDay.setHours(0, 0, 0, 0);
            state.simulationTime = new Date(startOfDay.getTime() + dayFraction * 86400000);
            state.isTimeFrozen = false;
        },

        onCycleSpeed: () => {
            if (state.replay) {
                replay?.cycleRate();
                return;
            }
            const speeds = [1, 10, 60];
            const idx = speeds.indexOf(state.timeSpeed);
            state.timeSpeed = speeds[(idx + 1) % speeds.length];
        },

        onPause: () => {
            if (state.replay?.playing) replay?.togglePlay();
            if (state.isTimeWarping) {
                state.isTimeWarping = false;
                document.body.classList.toggle('time-warping', false);
            }
        },

        onLoadNearby: async () => {
            const list = document.getElementById('regional-list');
            if (!list) return;

            const weatherData = state.weatherData;
            if (weatherData && !weatherData.regional) {
                list.innerHTML =
                    '<div class="loading" style="padding: 10px 0; color: rgba(255,255,255,0.6); font-size: 13px;">Loading nearby regions…</div>';
                try {
                    const regional = await weatherService.fetchRegionalWeather();
                    weatherData.regional = regional;

                    list.innerHTML = '';
                    const deg = weatherService.unit === 'metric' ? 'C' : 'F';
                    if (regional && regional.length > 0) {
                        regional.forEach((reg) => {
                            const div = document.createElement('div');
                            const tempVal = weatherService.convertTemp(reg.temp);
                            div.innerHTML = `<b>${reg.name}:</b> ${formatTemp(tempVal, deg, { maximumFractionDigits: 1 })}`;
                            list.appendChild(div);
                        });
                    } else {
                        list.textContent = 'No regional data available';
                    }
                } catch (e) {
                    console.error('Failed to load regional weather:', e);
                    list.textContent = 'Failed to load regional data';
                }
            }
        }
    };
}
