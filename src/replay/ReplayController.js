/**
 * ReplayController.js - Opens, drives and closes the historical replay.
 *
 * While a replay is open `state.replay` is set, `state.simulationTime` is its
 * cursor, and the scene reads the recorded weather through
 * `getShownWeather()`. `state.weatherData`, and with it the live clock and the
 * forecast, is never written; closing puts the live clock back where it would
 * have been.
 */

import { ReplaySession, REPLAY_RATES } from './ReplaySession.js';
import { ReplayBar } from './ReplayBar.js';
import { addDays, startOfZonedDay } from './zoned-days.js';
import { createReplayCache, loadReplayHistory } from '../net/replayHistory.js';
import { drawSparkline, showToast, updateWeatherDisplay } from '../ui.js';
import { t } from '../i18n/strings.js';

const HOUR_MS = 60 * 60 * 1000;

export const REPLAY_CONFIG = Object.freeze({
    /** The range a plain open selects. */
    defaultRangeMs: 72 * HOUR_MS,
    /** Panels follow the cursor in steps of this much simulated time... */
    panelStepMs: 15 * 60 * 1000,
    /** ...and no more often than this. */
    panelIntervalMs: 200
});

/**
 * @typedef {object} ReplayOpenOptions
 * @property {string} [date] replay this calendar day (`YYYY-MM-DD`, the location's own)
 * @property {number} [at] start at this instant instead; refused if it is older than the history
 * @property {boolean} [toPresent] closing goes to the present, not to the time shown before
 */

export class ReplayController {
    /**
     * @param {{
     *   state: AppState,
     *   weatherService: import('../weather.js').WeatherService,
     *   groundEffects: {accumulator: object},
     *   modeController: import('../ModeController.js').ModeController
     * }} deps
     */
    constructor({ state, weatherService, groundEffects, modeController }) {
        this.state = state;
        this.weatherService = weatherService;
        this.groundEffects = groundEffects;
        this.modeController = modeController;
        this.cache = createReplayCache();
        /** @type {ReplayBar|null} */
        this.bar = null;
        this.loading = false;
        /** @type {{time: number, savedAt: number, frozen: boolean, warping: boolean, accumulator: object}|null} */
        this._live = null;
        this._place = { latitude: /** @type {number|null} */ (null), longitude: /** @type {number|null} */ (null) };
        this._shownStep = NaN;
        this._shownAt = 0;

        window.addEventListener('modechange', (event) => {
            if (/** @type {CustomEvent<{mode: string}>} */ (event).detail.mode !== 'clock') this.close();
        });
        document.addEventListener('keydown', (event) => {
            if (event.key === 'Escape') this.close();
        });
    }

    /** @returns {ReplaySession|null} */
    get session() {
        return this.state.replay ?? null;
    }

    _isSamePlace() {
        const { latitude, longitude } = this.weatherService;
        return latitude === this._place.latitude && longitude === this._place.longitude;
    }

    /**
     * The history for the selected place, or null (with a toast) if there is
     * none, or if the user has moved on meanwhile.
     * @returns {Promise<ReplaySession|null>}
     */
    async _load() {
        const { latitude, longitude, location } = this.weatherService;
        if (this.loading || latitude == null || longitude == null) return null;
        this.loading = true;
        this._place = { latitude, longitude };
        try {
            const { history, stale } = await loadReplayHistory(
                (url) => this.weatherService.fetchJSON(url),
                latitude,
                longitude,
                this.cache
            );
            return this._isSamePlace() ? new ReplaySession(history, { location, stale }) : null;
        } catch (error) {
            console.warn('Replay history unavailable:', error);
            showToast(t('replayUnavailable'), 'error');
            return null;
        } finally {
            this.loading = false;
        }
    }

    _canOpen() {
        const { modeController } = this;
        return modeController.getMode() === 'clock' && !modeController.isTransitioning && !modeController.locked;
    }

    /**
     * @param {ReplayOpenOptions} [options]
     * @returns {Promise<boolean>} whether a replay is now open as asked
     */
    async open({ date, at, toPresent = false } = {}) {
        if (!this._canOpen()) return false;
        if (!this.state.weatherData) {
            showToast(t('weatherUnavailable'), 'info');
            return false;
        }
        const session = await this._load();
        if (!session || !this._canOpen()) return false;

        const { history } = session;
        if (at != null && at < history.startMs) return false;
        let cursor = at ?? history.startMs;
        if (date) {
            const from = startOfZonedDay(date, history);
            const to = startOfZonedDay(addDays(date, 1), history);
            const until = Math.min(to, history.endMs);
            if (from >= until || !history.segments.some((s) => s.startMs < until && s.endMs > from)) {
                showToast(t('replayDayMissing'), 'info');
                return false;
            }
            session.setRange(from, to);
            cursor = session.fromMs;
        } else {
            session.setRange(history.endMs - REPLAY_CONFIG.defaultRangeMs, history.endMs);
            if (at == null) cursor = session.fromMs;
            else if (at < session.fromMs) session.setRange(at, history.endMs);
        }

        if (!this.session) this._enter(session, toPresent);
        this._show(session, cursor);
        return true;
    }

    /**
     * @param {ReplaySession} session
     * @param {boolean} toPresent
     */
    _enter(session, toPresent) {
        const { state } = this;
        const now = Date.now();
        this._live = {
            time: toPresent ? now : state.simulationTime.getTime(),
            savedAt: now,
            frozen: !toPresent && !!state.isTimeFrozen,
            warping: !toPresent && state.isTimeWarping,
            accumulator: { ...this.groundEffects.accumulator }
        };
        state.isTimeWarping = false;
        document.body.classList.remove('time-warping');
        document.body.classList.add('replaying');
        this.bar = new ReplayBar(session, {
            onTogglePlay: () => this.togglePlay(),
            onCycleRate: () => this.cycleRate(),
            onClose: () => this.close(),
            onRetry: () => this.retry(),
            onMove: (handle, ms) => this.move(handle, ms)
        });
    }

    /**
     * @param {ReplaySession} session
     * @param {number} cursor
     */
    _show(session, cursor) {
        session.onFrame = (active) => this._onFrame(active);
        this.state.replay = session;
        this.state.simulationTime = new Date(session.snap(cursor));
        this.bar?.setSession(session);
        this.bar?.refresh(this.state.simulationTime.getTime());
    }

    /** Back to the live clock. */
    close() {
        const live = this._live;
        // A time-lapse being recorded puts the cursor back when it ends; closing has to wait for that.
        if (!live || this.modeController.locked) return;
        const { state } = this;
        this._live = null;
        state.replay = null;
        const running = !live.frozen && !live.warping;
        state.simulationTime = new Date(live.time + (running ? Date.now() - live.savedAt : 0));
        state.isTimeFrozen = live.frozen;
        state.isTimeWarping = live.warping && !state.reducedMotion;
        document.body.classList.toggle('time-warping', state.isTimeWarping);
        document.body.classList.remove('replaying');
        Object.assign(this.groundEffects.accumulator, live.accumulator);
        this.bar?.dispose();
        this.bar = null;
        updateWeatherDisplay(state.weatherData, this.weatherService);
        drawSparkline(state.simulationTime, state.weatherData, this.weatherService);
    }

    togglePlay() {
        const { session, state } = this;
        if (!session) return;
        if (session.playing) {
            session.playing = false;
        } else if (state.reducedMotion) {
            showToast(t('replayPlayDisabledReducedMotion'), 'info', 2500);
        } else {
            state.simulationTime = new Date(session.play(state.simulationTime.getTime()));
        }
        session.needsDisplay = true;
        this.bar?.refresh(this.state.simulationTime.getTime());
    }

    cycleRate() {
        const { session } = this;
        if (!session) return;
        session.hoursPerSecond = REPLAY_RATES[(REPLAY_RATES.indexOf(session.hoursPerSecond) + 1) % REPLAY_RATES.length];
        session.needsDisplay = true;
        this.bar?.refresh(this.state.simulationTime.getTime());
    }

    /**
     * Move a slider. The cursor stops playing where it is put; an end of the
     * range pushes the other end rather than crossing it.
     * @param {import('./ReplayBar.js').ReplayHandle} handle
     * @param {number} ms
     */
    move(handle, ms) {
        const { session } = this;
        if (!session || this.modeController.locked) return;
        if (handle === 'cursor') {
            session.playing = false;
            this.state.simulationTime = new Date(session.snap(ms));
        } else if (handle === 'from') {
            session.setRange(ms, Math.max(ms, session.toMs));
        } else {
            session.setRange(Math.min(ms, session.fromMs), ms);
        }
        session.needsDisplay = true;
        this.bar?.refresh(this.state.simulationTime.getTime());
    }

    /** Try again to replace a saved copy, keeping the cursor and range. */
    async retry() {
        const before = this.session;
        if (!before || this.loading) return;
        this.bar?.setRetrying(true);
        const session = await this._load();
        if (this.session !== before) return;
        if (!session) {
            this.bar?.setRetrying(false);
            return;
        }
        session.setRange(before.fromMs, before.toMs);
        session.hoursPerSecond = before.hoursPerSecond;
        session.playing = before.playing;
        this._show(session, this.state.simulationTime.getTime());
    }

    /**
     * After each rendered frame.
     * @param {ReturnType<typeof import('../weather-simulation.js').getActiveWeatherData>} active
     */
    _onFrame(active) {
        const { session, state } = this;
        if (!session) return;
        if (!this.modeController.locked && !this._isSamePlace()) {
            this.close();
            return;
        }
        if (state.reducedMotion) session.playing = false;

        const ms = state.simulationTime.getTime();
        this.bar?.setCursor(ms);
        const now = performance.now();
        const step = Math.floor(ms / REPLAY_CONFIG.panelStepMs);
        const due = step !== this._shownStep && now - this._shownAt >= REPLAY_CONFIG.panelIntervalMs;
        if (!due && !session.needsDisplay) return;
        this._shownStep = step;
        this._shownAt = now;
        session.needsDisplay = false;
        this.bar?.refresh(ms);
        if (!active) return;
        updateWeatherDisplay(
            {
                ...state.weatherData,
                // The Health tab stays on today's UV: the archive has none.
                current: { ...active.current, uvIndex: state.weatherData?.current?.uvIndex },
                past: active.past ?? undefined,
                forecast: active.forecast ?? undefined,
                // The animation loop sets these for the replayed day.
                sunrise: undefined,
                sunset: undefined,
                at: state.simulationTime
            },
            this.weatherService
        );
        drawSparkline(state.simulationTime, session.weatherAt(ms), this.weatherService);
    }

    /** Backs `aetherDebug.getReplayState()`. */
    getState() {
        const { session } = this;
        if (!session) return null;
        const { history, fromMs, toMs, playing, hoursPerSecond, stale } = session;
        return {
            cursor: new Date(this.state.simulationTime),
            from: new Date(fromMs),
            to: new Date(toMs),
            start: new Date(history.startMs),
            end: new Date(history.endMs),
            boundary: new Date(history.boundaryMs),
            timezone: history.timezone,
            segments: history.segments.length,
            playing,
            hoursPerSecond,
            stale
        };
    }
}
