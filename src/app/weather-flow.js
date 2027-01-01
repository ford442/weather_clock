import { WeatherServiceError } from '../weather.js';
import { isWeatherRateLimited, RATE_LIMIT_CONFIG } from '../net/openMeteoClient.js';
import {
    updateWeatherDisplay,
    updateUnitButton,
    showLocationNotice,
    drawSparkline,
    showToast,
    updateAirQualityDisplay,
    updateAlertBanner,
    updateHealthPanel,
    setWeatherStatus,
    getAdvancedTabAvailability,
    setAdvancedTabAvailability
} from '../ui.js';
import { t, formatTime } from '../i18n/strings.js';
import { loadPreferences, savePreferences } from './prefs.js';

export const WEATHER_FLOW_CONFIG = Object.freeze({
    /** Background refresh cadence. */
    refreshIntervalMs: 10 * 60 * 1000
});

/**
 * @typedef {object} WeatherFlow
 * @property {(data: WeatherData) => Promise<void>} applyWeatherData - Show a payload and load its extras.
 * @property {(data: WeatherData, options?: {retrying?: boolean}) => void} renderWeatherData - Network-free half of applyWeatherData.
 * @property {() => Promise<void>} fetchAndDisplayWeather - First load (restores preferences, may geolocate).
 * @property {(options?: {manual?: boolean}) => Promise<void>} refreshWeather - Re-fetch the selected place.
 * @property {(error: WeatherServiceError) => void} handleRateLimited - Toast and schedule one retry.
 * @property {FetchWeatherOptions} liveFetchOptions - Options every live fetch passes (first-failure hook).
 * @property {() => void} showLatestOfflineStatus - Show the offline pill, dated by the cached payload.
 * @property {() => void} startRefreshTimer - Begin the background refresh cadence.
 */

/**
 * The weather data lifecycle: fetching, the single loading/stale/error
 * indicator, the offline pill, rate-limit retries, and the best-effort extras
 * (daily forecast, air quality, alerts). One live fetch runs at a time across
 * startup, the refresh timer, rate-limit retries and the Retry button.
 * @param {{state: AppState, weatherService: import('../weather.js').WeatherService, groundEffects: any, sharedLocation?: {latitude: number, longitude: number, name: string}|null}} deps
 *   sharedLocation: a place from a shared link; shown without geolocating and never saved over the user's own.
 * @returns {WeatherFlow}
 */
export function createWeatherFlow({ state, weatherService, groundEffects, sharedLocation = null }) {
    const offlineStatus = document.getElementById('offline-status');

    /**
     * @param {boolean|undefined} isOffline
     * @param {number|null|undefined} [cachedAt] epoch ms of the data being shown, if it is stale
     */
    function updateOfflineStatus(isOffline, cachedAt = null) {
        if (!offlineStatus) return;
        if (isOffline && cachedAt) {
            const timeStr = formatTime(new Date(cachedAt));
            offlineStatus.textContent = t('offlineWithTime', timeStr);
            offlineStatus.hidden = false;
            offlineStatus.classList.add('visible');
        } else if (isOffline) {
            offlineStatus.textContent = t('offline');
            offlineStatus.hidden = false;
            offlineStatus.classList.add('visible');
        } else {
            offlineStatus.classList.remove('visible');
            offlineStatus.hidden = true;
        }
    }

    function showLatestOfflineStatus() {
        const cached = weatherService.latitude
            ? weatherService.getFromCache(
                  weatherService.getCacheKey(weatherService.latitude, weatherService.longitude),
                  true
              )
            : null;
        updateOfflineStatus(true, cached?.timestamp);
    }

    window.addEventListener('offline', showLatestOfflineStatus);
    window.addEventListener('online', () => updateOfflineStatus(false));

    /** Epoch ms of the last live (non-cached) payload shown; dates the banner if a later refresh fails. */
    let lastLiveWeatherAt = 0;
    /** One live fetch at a time across startup, the refresh timer, rate-limit retries and the Retry button. */
    let weatherFetchInFlight = false;
    /** @type {ReturnType<typeof setTimeout>|null} */
    let rateLimitRetryTimer = null;

    /**
     * The place a stale payload is for, when that isn't the place now selected
     * (a failed search leaves the previous city's numbers on screen).
     * @param {WeatherData} data
     * @returns {string|null}
     */
    function stalePlace(data) {
        return data.location && data.location !== weatherService.location ? data.location : null;
    }

    /**
     * Put one weather payload on screen: state, panels, sparkline, preferences,
     * the stale/ready indicator, and which advanced tabs have data behind them.
     * Network-free, so it can also show a stale payload while retries still run.
     * @param {WeatherData} data
     * @param {{retrying?: boolean}} [options] more live attempts are underway
     */
    function renderWeatherData(data, { retrying = false } = {}) {
        // A refresh (or a failed nowcast) keeps the nowcast already held for this
        // spot, so arriving rain does not blink out. Its timestamps are absolute.
        const held = state.weatherData?.nowcast;
        if (!data.nowcast && held && isForActiveSpot(held)) data.nowcast = held;
        state.weatherData = data;
        groundEffects.setLatitude(weatherService.latitude);
        // An open replay owns the panels, and redraws them from live data when it closes.
        if (!state.replay) {
            updateWeatherDisplay(data, weatherService);
            drawSparkline(state.simulationTime, data, weatherService);
        }
        savePreferences(weatherService);

        if (data.isCached) {
            updateOfflineStatus(data.isOffline, data.cachedAt);
            setWeatherStatus({
                kind: 'stale',
                cachedAt: data.cachedAt ?? Date.now(),
                place: stalePlace(data),
                retrying
            });
        } else {
            lastLiveWeatherAt = Date.now();
            if (!navigator.onLine) showLatestOfflineStatus();
            else updateOfflineStatus(false);
            setWeatherStatus({ kind: 'ready' });
        }
        setAdvancedTabAvailability(getAdvancedTabAvailability(data));
    }

    /**
     * Apply one weather payload consistently across state, UI, persistence, and
     * forecast data. A stale payload whose live update was rate-limited also
     * schedules the retry that a thrown error would have.
     * @param {WeatherData} data
     */
    async function applyWeatherData(data) {
        renderWeatherData(data);

        // Inside the caller's in-flight guard, so nowcast requests never stack.
        await loadNowcast(data);
        await loadDailyForecast();
        await loadAirQualityAndAlerts();
        // Health opens once the air-quality attempt is over, found or not. Skip if a newer payload has replaced this one.
        if (state.weatherData === data) {
            setAdvancedTabAvailability(getAdvancedTabAvailability(data, { healthReady: true }));
        }

        if (data.isCached && isWeatherRateLimited(data.liveError)) handleRateLimited(data.liveError);
    }

    /** @param {Nowcast} nowcast */
    function isForActiveSpot(nowcast) {
        return nowcast.latitude === weatherService.latitude && nowcast.longitude === weatherService.longitude;
    }

    /**
     * Attach the minute-resolution nowcast. Stale payloads skip it: their live
     * update just failed.
     * @param {WeatherData} data
     */
    async function loadNowcast(data) {
        if (data.isCached) return;
        const nowcast = await weatherService.fetchNowcast();
        if (nowcast && state.weatherData === data && isForActiveSpot(nowcast)) data.nowcast = nowcast;
    }

    /** Header text for a location whose weather could not be loaded. */
    function showLocationNameInHeader() {
        const locationEl = document.getElementById('location');
        if (locationEl) locationEl.textContent = weatherService.location ?? t('weatherUnavailable');
    }

    /**
     * The first live attempt failed and retries (tens of seconds) are starting.
     * Stop spinning: show the best stale payload now, or an error if there is
     * none, and let the retries finish quietly behind it.
     */
    function showWeatherAttemptFailed() {
        const showing = state.weatherData;
        // Live data for the selected place is already up (a background refresh): keep it.
        if (showing && !showing.isCached && showing.location === weatherService.location) return;

        const stale = weatherService.getStaleWeather();
        if (stale) {
            renderWeatherData(stale, { retrying: true });
        } else {
            showLocationNameInHeader();
            setWeatherStatus({ kind: 'error', retrying: true });
        }
    }

    /** @type {FetchWeatherOptions} */
    const liveFetchOptions = { onFirstFailure: showWeatherAttemptFailed };

    /**
     * Every attempt failed and there was nothing cached to fall back to.
     * @param {any} error
     */
    function showWeatherFailure(error) {
        const offline = error?.isOffline || !navigator.onLine;
        const showing = state.weatherData;
        if (showing) {
            // Something older is on screen: label it rather than leave it looking current.
            setWeatherStatus({
                kind: 'stale',
                cachedAt: showing.cachedAt ?? (lastLiveWeatherAt || Date.now()),
                place: stalePlace(showing)
            });
            if (offline) showLatestOfflineStatus();
            if (isWeatherRateLimited(error)) handleRateLimited(error);
            return;
        }

        showLocationNameInHeader();
        setWeatherStatus({ kind: 'error' });
        if (offline) {
            showLatestOfflineStatus();
            showToast(t('offlineNoCachedData'), 'error');
        } else {
            updateOfflineStatus(false);
            if (isWeatherRateLimited(error)) handleRateLimited(error);
            else showToast(t('weatherLoadFailed'), 'error');
        }
    }

    /** The Retry button was pressed: show that attempts are running so it isn't pressed twice. */
    function markWeatherRetrying() {
        const showing = state.weatherData;
        if (showing?.isCached) {
            setWeatherStatus({
                kind: 'stale',
                cachedAt: showing.cachedAt ?? Date.now(),
                place: stalePlace(showing),
                retrying: true
            });
        } else if (!showing) {
            setWeatherStatus({ kind: 'error', retrying: true });
        }
    }

    // A weather request that fails outside any handled path (a lazily loaded
    // mode, a future caller) must not surface as "Uncaught (in promise)". Say so
    // once in a while; the paths that own a UI state report their own failures.
    let lastStrayErrorToastAt = 0;
    window.addEventListener('unhandledrejection', (event) => {
        if (!(event.reason instanceof WeatherServiceError)) return;
        event.preventDefault();
        console.warn('Weather request failed outside a handled path:', event.reason);
        const now = Date.now();
        if (now - lastStrayErrorToastAt < 5000) return;
        lastStrayErrorToastAt = now;
        showToast(event.reason.isOffline ? t('offline') : t('weatherLoadFailed'), 'error');
    });

    // Load air quality + severe-weather alerts and attach them to the weather data
    // object. Non-blocking and best-effort: air quality has no coverage everywhere,
    // and NWS alerts only cover the US, so a failure here just means the chips/banner
    // stay hidden rather than breaking the clock.
    async function loadAirQualityAndAlerts() {
        if (!weatherService.latitude || !weatherService.longitude) return;
        try {
            const [airQuality, alerts] = await Promise.all([
                weatherService.fetchAirQuality(),
                weatherService.fetchAlerts()
            ]);
            if (state.weatherData) {
                state.weatherData.airQuality = airQuality;
                state.weatherData.alerts = alerts;
            }
            updateAirQualityDisplay(airQuality, weatherService.countryCode);
            updateHealthPanel(airQuality, state.weatherData?.current?.uvIndex, weatherService.countryCode);
            updateAlertBanner(alerts);
        } catch (error) {
            console.warn('Failed to load air quality / alerts:', error);
        }
    }

    // Load daily 10-day forecast and attach it to the weather data object.
    // This is intentionally non-blocking: a failure here should not break the clock.
    async function loadDailyForecast() {
        if (!weatherService.latitude || !weatherService.longitude) return;
        try {
            const daily = await weatherService.getDailyForecast(weatherService.latitude, weatherService.longitude, 10);
            if (state.weatherData) {
                state.weatherData.dailyForecast = daily;
            }
        } catch (error) {
            console.warn('Failed to load daily forecast:', error);
        }
    }

    async function fetchAndDisplayWeather() {
        if (state.isDebugMode) return;

        // The one loading indicator: the description line, until data (or an error) replaces it.
        setWeatherStatus({ kind: 'loading' });
        // Nothing to show in the advanced drawer yet: tabs off, placeholder on (localised).
        setAdvancedTabAvailability(getAdvancedTabAvailability(null));
        weatherFetchInFlight = true;
        try {
            let hadSavedLocation = loadPreferences(weatherService);
            if (sharedLocation) {
                weatherService.setManualLocation(
                    sharedLocation.latitude,
                    sharedLocation.longitude,
                    sharedLocation.name
                );
                hadSavedLocation = true;
            }
            updateUnitButton(weatherService);
            // A saved place is known now; only a cold start is still "Detecting Location...".
            if (hadSavedLocation) showLocationNameInHeader();

            let data;
            if (hadSavedLocation) {
                data = await weatherService.fetchWeather(liveFetchOptions);
            } else {
                data = await weatherService.initialize(liveFetchOptions);
                if (weatherService.locationStatus) showLocationNotice(weatherService.locationStatus);
                savePreferences(weatherService);
            }

            if (state.isDebugMode) return;
            await applyWeatherData(data);
        } catch (error) {
            console.error('Weather initialization failed:', error);
            showWeatherFailure(error);
        } finally {
            weatherFetchInFlight = false;
        }
    }

    /**
     * The weather API is rate-limiting us: say so, and retry once its window has
     * passed. A rate-limit error means a fetch was attempted, so the location is
     * already set and a plain refresh is enough, even for the very first load.
     * @param {WeatherServiceError} error
     */
    function handleRateLimited(error) {
        const retryAfterMs = error.retryAfterMs ?? RATE_LIMIT_CONFIG.defaultPauseMs;
        showToast(t('weatherRateLimited', Math.ceil(retryAfterMs / 1000)), 'info', 6000);
        if (rateLimitRetryTimer) return;
        rateLimitRetryTimer = setTimeout(() => {
            rateLimitRetryTimer = null;
            refreshWeather();
        }, retryAfterMs);
    }

    /** @param {{manual?: boolean}} [options] manual: the user pressed Retry */
    async function refreshWeather({ manual = false } = {}) {
        if (state.isDebugMode || weatherFetchInFlight) return;
        weatherFetchInFlight = true;
        if (manual) markWeatherRetrying();
        try {
            const data = await weatherService.fetchWeather(liveFetchOptions);
            if (state.isDebugMode) return;
            await applyWeatherData(data);
        } catch (error) {
            console.error('Weather update failed:', error);
            showWeatherFailure(error);
        } finally {
            weatherFetchInFlight = false;
        }
    }

    function startRefreshTimer() {
        setInterval(async () => {
            await refreshWeather();
        }, WEATHER_FLOW_CONFIG.refreshIntervalMs);
    }

    return {
        applyWeatherData,
        renderWeatherData,
        fetchAndDisplayWeather,
        refreshWeather,
        handleRateLimited,
        liveFetchOptions,
        showLatestOfflineStatus,
        startRefreshTimer
    };
}
