/**
 * ReplayBar.js - The replay controls that take the day scrubber's place: play,
 * speed, close, and the rail with its cursor and range sliders.
 */

import './replay.css';
import { drawReplayRail, railSpan } from './replay-rail.js';
import { displayTimeZone } from './zoned-days.js';
import { t, formatDate, formatTime } from '../i18n/strings.js';

const HOUR_MS = 60 * 60 * 1000;

const ICONS = {
    play: '<polygon points="5,3 13,8 5,13" />',
    pause: '<line x1="6" y1="3" x2="6" y2="13" /><line x1="10" y1="3" x2="10" y2="13" />',
    close: '<line x1="4" y1="4" x2="12" y2="12" /><line x1="12" y1="4" x2="4" y2="12" />'
};

/** @param {keyof typeof ICONS} name */
const icon = (name) => `<svg viewBox="0 0 16 16" aria-hidden="true">${ICONS[name]}</svg>`;

/** @typedef {'cursor'|'from'|'to'} ReplayHandle */

/**
 * @typedef {object} ReplayBarActions
 * @property {() => void} onTogglePlay
 * @property {() => void} onCycleRate
 * @property {() => void} onClose
 * @property {() => void} onRetry
 * @property {(handle: ReplayHandle, ms: number) => void} onMove
 */

export class ReplayBar {
    /**
     * @param {import('./ReplaySession.js').ReplaySession} session
     * @param {ReplayBarActions} actions
     */
    constructor(session, actions) {
        this.session = session;
        this.actions = actions;
        this._timeZone = /** @type {string|undefined} */ (undefined);

        this.root = document.createElement('div');
        this.root.id = 'replay-bar';
        this.root.setAttribute('role', 'group');
        this.root.setAttribute('aria-label', t('replayLabel'));
        this.root.innerHTML = `
            <button type="button" class="scrubber-btn" data-replay="play"></button>
            <div class="replay-main">
                <div class="replay-chips">
                    <span class="scrubber-chip" data-replay="readout"></span>
                    <button type="button" class="speed-chip" data-replay="rate"></button>
                    <span class="replay-stale" data-replay="stale" role="status" hidden>
                        <span data-replay="stale-text"></span>
                        <button type="button" class="speed-chip" data-replay="retry"></button>
                    </span>
                </div>
                <div class="replay-rail" data-replay="rail">
                    <canvas aria-hidden="true"></canvas>
                    <div class="replay-outside" data-replay="before"></div>
                    <div class="replay-outside" data-replay="after"></div>
                    <div class="replay-handle replay-handle-from" data-handle="from"></div>
                    <div class="replay-handle replay-handle-to" data-handle="to"></div>
                    <div class="replay-handle replay-handle-cursor" data-handle="cursor"></div>
                </div>
            </div>
            <button type="button" class="scrubber-btn" data-replay="close">${icon('close')}</button>`;

        const part = (/** @type {string} */ name) =>
            /** @type {HTMLElement} */ (this.root.querySelector(`[data-replay="${name}"]`));
        const handle = (/** @type {ReplayHandle} */ name) =>
            /** @type {HTMLElement} */ (this.root.querySelector(`[data-handle="${name}"]`));
        this.playButton = part('play');
        this.rateButton = part('rate');
        this.retryButton = /** @type {HTMLButtonElement} */ (part('retry'));
        this.readout = part('readout');
        this.stale = part('stale');
        this.staleText = part('stale-text');
        this.rail = part('rail');
        this.before = part('before');
        this.after = part('after');
        this.canvas = /** @type {HTMLCanvasElement} */ (this.root.querySelector('canvas'));
        /** @type {Record<ReplayHandle, HTMLElement>} */
        this.handles = { cursor: handle('cursor'), from: handle('from'), to: handle('to') };

        const closeButton = part('close');
        closeButton.title = `${t('replayClose')} (Esc)`;
        closeButton.setAttribute('aria-label', t('replayClose'));
        closeButton.addEventListener('click', actions.onClose);
        this.rateButton.setAttribute('aria-label', t('replaySpeed'));
        this.rateButton.addEventListener('click', actions.onCycleRate);
        this.playButton.addEventListener('click', actions.onTogglePlay);
        this.retryButton.textContent = t('weatherRetry');
        this.retryButton.addEventListener('click', actions.onRetry);

        const names = { cursor: t('replayCursor'), from: t('replayFrom'), to: t('replayTo') };
        for (const name of /** @type {ReplayHandle[]} */ (Object.keys(this.handles))) {
            const el = this.handles[name];
            el.tabIndex = 0;
            el.setAttribute('role', 'slider');
            el.setAttribute('aria-label', names[name]);
            el.addEventListener('keydown', (event) => this._onKey(name, event));
        }
        this.rail.addEventListener('pointerdown', (event) => this._onPointerDown(event));

        document.getElementById('timeline-scrubber')?.insertAdjacentElement('afterend', this.root);
        this._resize = new ResizeObserver(() => this._drawRail());
        this._resize.observe(this.rail);
        this.setSession(session);
    }

    /** @param {import('./ReplaySession.js').ReplaySession} session */
    setSession(session) {
        this.session = session;
        const { history, stale } = session;
        this._timeZone = displayTimeZone(history);
        const local = new Intl.DateTimeFormat().resolvedOptions().timeZone;
        this._zoneLabel = this._timeZone && this._timeZone !== local ? /** @type {const} */ ('short') : undefined;
        for (const el of Object.values(this.handles)) {
            el.setAttribute('aria-valuemin', String(history.startMs));
            el.setAttribute('aria-valuemax', String(history.endMs));
        }
        this.stale.hidden = !stale;
        this.staleText.textContent = stale ? t('replayStale', this._format(history.boundaryMs)) : '';
        this.setRetrying(false);
        this._drawRail();
    }

    /** @param {boolean} retrying */
    setRetrying(retrying) {
        this.retryButton.disabled = retrying;
    }

    /** @param {number} ms */
    _format(ms) {
        const at = new Date(ms);
        const timeZone = this._timeZone;
        return `${formatDate(at, { timeZone })}, ${formatTime(at, { timeZone, timeZoneName: this._zoneLabel })}`;
    }

    _drawRail() {
        const { clientWidth: width, clientHeight: height } = this.rail;
        drawReplayRail(this.canvas, this.session.history, {
            width,
            height,
            pixelRatio: Math.min(2, window.devicePixelRatio || 1),
            isCurrent: !this.session.stale
        });
    }

    /** @param {number} ms */
    _percent(ms) {
        const { startMs, endMs } = railSpan(this.session.history);
        return ((ms - startMs) / (endMs - startMs)) * 100;
    }

    /**
     * Cheap enough for every frame.
     * @param {number} ms
     */
    setCursor(ms) {
        this.handles.cursor.style.left = `${this._percent(ms)}%`;
    }

    /**
     * Text, slider values and button states.
     * @param {number} ms the cursor
     */
    refresh(ms) {
        const { fromMs, toMs, playing, hoursPerSecond } = this.session;
        const values = { cursor: ms, from: fromMs, to: toMs };
        for (const name of /** @type {ReplayHandle[]} */ (Object.keys(values))) {
            const el = this.handles[name];
            el.style.left = `${this._percent(values[name])}%`;
            el.setAttribute('aria-valuenow', String(Math.round(values[name])));
            el.setAttribute('aria-valuetext', this._format(values[name]));
        }
        this.before.style.width = `${this._percent(fromMs)}%`;
        this.after.style.left = `${this._percent(toMs)}%`;
        this.after.style.width = `${Math.max(0, this._percent(this.session.history.boundaryMs) - this._percent(toMs))}%`;

        this.readout.textContent = this._format(ms);
        this.rateButton.textContent = t('replayRate', hoursPerSecond);
        if (this.playButton.dataset.playing !== String(playing)) {
            this.playButton.dataset.playing = String(playing);
            this.playButton.innerHTML = icon(playing ? 'pause' : 'play');
            const label = t(playing ? 'replayPause' : 'replayPlay');
            this.playButton.title = `${label} (W)`;
            this.playButton.setAttribute('aria-label', label);
        }
    }

    /** @param {ReplayHandle} name */
    _valueOf(name) {
        return Number(this.handles[name].getAttribute('aria-valuenow'));
    }

    /**
     * @param {ReplayHandle} name
     * @param {KeyboardEvent} event
     */
    _onKey(name, event) {
        if (event.ctrlKey || event.metaKey || event.altKey) return;
        const { startMs, endMs } = this.session.history;
        const value = this._valueOf(name);
        /** @type {Record<string, number>} */
        const targets = {
            ArrowLeft: value - HOUR_MS,
            ArrowDown: value - HOUR_MS,
            ArrowRight: value + HOUR_MS,
            ArrowUp: value + HOUR_MS,
            PageDown: value - 24 * HOUR_MS,
            PageUp: value + 24 * HOUR_MS,
            Home: startMs,
            End: endMs
        };
        if (!(event.key in targets)) return;
        // The arrow keys also open the side drawers.
        event.preventDefault();
        event.stopPropagation();
        this.actions.onMove(name, targets[event.key]);
    }

    /** @param {PointerEvent} event */
    _onPointerDown(event) {
        if (event.button !== 0) return;
        event.preventDefault();
        const target = /** @type {HTMLElement} */ (event.target);
        const name = /** @type {ReplayHandle} */ (target.dataset.handle ?? 'cursor');
        const el = this.handles[name];
        el.focus({ preventScroll: true });
        // Capture on the rail: a capture on the handle would end if it were moved under another.
        this.rail.setPointerCapture(event.pointerId);

        const move = (/** @type {PointerEvent} */ ev) => {
            const rect = this.rail.getBoundingClientRect();
            const { startMs, endMs } = railSpan(this.session.history);
            const fraction = (ev.clientX - rect.left) / rect.width;
            this.actions.onMove(name, startMs + fraction * (endMs - startMs));
        };
        const end = () => {
            el.classList.remove('dragging');
            this.rail.removeEventListener('pointermove', move);
            this.rail.removeEventListener('pointerup', end);
            this.rail.removeEventListener('pointercancel', end);
        };
        el.classList.add('dragging');
        this.rail.addEventListener('pointermove', move);
        this.rail.addEventListener('pointerup', end);
        this.rail.addEventListener('pointercancel', end);
        if (!target.dataset.handle) move(event);
    }

    dispose() {
        this._resize.disconnect();
        this.root.remove();
    }
}
