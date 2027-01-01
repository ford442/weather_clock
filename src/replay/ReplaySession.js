/**
 * ReplaySession.js - Where the replay cursor may go, and what the weather was.
 *
 * `state.simulationTime` is the cursor. The session holds no clock of its own
 * and never reads the system's: the next cursor and the weather under it follow
 * from the history, the current cursor and the step alone.
 */

const HOUR_MS = 60 * 60 * 1000;

export const REPLAY_RATES = Object.freeze([1, 3, 6]);

/**
 * The segment holding an instant, or the nearest one.
 * @param {ReplayHistory} history
 * @param {number} ms
 * @returns {number}
 */
function segmentIndexAt(history, ms) {
    const { segments } = history;
    let best = 0;
    let bestDistance = Infinity;
    for (let i = 0; i < segments.length; i++) {
        const distance = Math.max(segments[i].startMs - ms, ms - segments[i].endMs, 0);
        if (distance < bestDistance) {
            best = i;
            bestDistance = distance;
        }
    }
    return best;
}

/**
 * The nearest instant that has observed weather: inside the window, outside any gap.
 * @param {ReplayHistory} history
 * @param {number} ms
 * @returns {number}
 */
export function snapToHistory(history, ms) {
    const clamped = Math.max(history.startMs, Math.min(history.endMs, ms));
    const segment = history.segments[segmentIndexAt(history, clamped)];
    return Math.max(segment.startMs, Math.min(segment.endMs, history.endMs, clamped));
}

/**
 * Move forward through observed time. A gap takes no time to cross, so the
 * result does not depend on how the span is cut into frames.
 * @param {ReplayHistory} history
 * @param {number} ms
 * @param {number} stepMs
 * @param {number} [limitMs] stop here
 * @returns {number}
 */
export function advanceThroughHistory(history, ms, stepMs, limitMs = history.endMs) {
    let cursor = snapToHistory(history, ms);
    let left = Math.max(0, stepMs);
    for (let i = segmentIndexAt(history, cursor); ; i++) {
        const end = Math.min(history.segments[i].endMs, limitMs);
        const next = history.segments[i + 1];
        if (cursor + left <= end || !next || next.startMs > limitMs) {
            return Math.max(cursor, Math.min(cursor + left, end));
        }
        left -= Math.max(0, end - cursor);
        cursor = next.startMs;
    }
}

export class ReplaySession {
    /**
     * @param {ReplayHistory} history
     * @param {{location?: string|null, stale?: boolean}} [about]
     */
    constructor(history, { location = null, stale = false } = {}) {
        this.history = history;
        this.location = location;
        /** The history is a saved copy whose refresh failed. */
        this.stale = stale;
        this.playing = false;
        /** Simulated hours per second of playback. */
        this.hoursPerSecond = REPLAY_RATES[0];
        /** Playback runs from here... */
        this.fromMs = history.startMs;
        /** ...to here. */
        this.toMs = history.endMs;
        /** Set when the panels need redrawing although the cursor has not moved. */
        this.needsDisplay = true;
        /** @type {((active: ReturnType<typeof import('../weather-simulation.js').getActiveWeatherData>) => void)|null} */
        this.onFrame = null;
        // No air quality, alerts or nowcast: those describe now, not then.
        this._weather = history.segments.map(({ points }) => ({ location, timeline: points, current: points[0] }));
    }

    /**
     * @param {number} fromMs
     * @param {number} toMs
     */
    setRange(fromMs, toMs) {
        this.fromMs = snapToHistory(this.history, Math.min(fromMs, toMs));
        this.toMs = snapToHistory(this.history, Math.max(fromMs, toMs));
    }

    /**
     * Start playing, from the start of the range unless the cursor is inside it.
     * @param {number} ms the cursor
     * @returns {number} where to play from
     */
    play(ms) {
        this.playing = true;
        const cursor = snapToHistory(this.history, ms);
        return cursor < this.fromMs || cursor >= this.toMs ? this.fromMs : cursor;
    }

    /** @param {number} ms */
    snap(ms) {
        return snapToHistory(this.history, ms);
    }

    /**
     * The cursor one frame on.
     * @param {number} ms the cursor
     * @param {number} deltaSeconds
     * @param {number|null} [timeScale] the time-lapse recorder's own speed, in place of playback
     * @returns {number}
     */
    step(ms, deltaSeconds, timeScale = null) {
        if (timeScale != null) return advanceThroughHistory(this.history, ms, deltaSeconds * 1000 * timeScale);
        if (!this.playing) return this.snap(ms);
        const next = advanceThroughHistory(
            this.history,
            ms,
            deltaSeconds * this.hoursPerSecond * HOUR_MS,
            Math.max(this.toMs, this.snap(ms))
        );
        if (next >= this.toMs) {
            this.playing = false;
            this.needsDisplay = true;
        }
        return next;
    }

    /**
     * The weather payload around an instant, for `getActiveWeatherData()`. Its
     * timeline stops at the nearest gap, so the past and future zones hold the
     * last reading there and never blend across it.
     * @param {number} ms
     */
    weatherAt(ms) {
        return this._weather[segmentIndexAt(this.history, ms)];
    }
}
