/**
 * Measured GPU time per frame, on whichever backend is active:
 *
 * - WebGL 2: `EXT_disjoint_timer_query_webgl2`. One `TIME_ELAPSED_EXT` query
 *   brackets each frame's `pipeline.render()`; results are read a few frames
 *   later when the driver says they are available, and thrown away whenever
 *   `GPU_DISJOINT_EXT` reports the timer was disturbed (power state change,
 *   context switch).
 * - WebGPU: the `timestamp-query` feature. Three's WebGPU backend requests
 *   every feature the adapter offers (so the feature is optional: no adapter
 *   is refused for lacking it), and with `trackTimestamp` it writes begin/end
 *   timestamps for every render pass; `resolveTimestampsAsync('render')`
 *   returns the last frame's summed pass time in ms.
 *
 * - Scopes (WebGL): a pass may `registerScope()` and bracket itself with
 *   `beginScope()`/`endScope()`; every `scopeEvery`th frame the frame query is
 *   skipped so the pass's own query can run (they cannot nest). The cloud
 *   volume uses this to hold its 4 ms budget. WebGPU's timestamps are summed
 *   per frame, so there the frame governor alone polices the clouds.
 *
 * Neither path stalls the pipeline: queries are only ever read once ready.
 * When neither is available `supported` is false and quality stays on the FPS
 * heuristic.
 */

export const GPU_FRAME_TIMER_CONFIG = Object.freeze({
    /** Rolling window for the median, in frames measured. */
    windowSize: 90,
    /** WebGL: never keep more than this many queries in flight. */
    maxPendingQueries: 6,
    /**
     * WebGL: every Nth frame skips the frame query so one pass (the cloud
     * volume) can time itself instead — TIME_ELAPSED queries cannot nest.
     */
    scopeEvery: 8
});

/**
 * @typedef {{
 *   supported: boolean,
 *   source: 'timer-query'|'timestamp-query'|null,
 *   medianMs: number|null,
 *   p90Ms: number|null,
 *   lastMs: number|null,
 *   samples: number,
 *   disjoint: number,
 *   scopes: Record<string, {medianMs: number|null, p90Ms: number|null, samples: number}>
 * }} FrameTimingStats
 */

/**
 * Median (and other quantiles) of a small numeric window.
 * @param {number[]} values
 * @param {number} [q] 0…1
 * @returns {number|null}
 */
export function quantile(values, q = 0.5) {
    if (!values.length) return null;
    const sorted = values.slice().sort((a, b) => a - b);
    const position = (sorted.length - 1) * q;
    const lower = Math.floor(position);
    const upper = Math.ceil(position);
    return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
}

export class GpuFrameTimer {
    /**
     * @param {any} renderer - THREE.WebGLRenderer or WebGPURenderer
     * @param {boolean} isWebGPU
     */
    constructor(renderer, isWebGPU) {
        this.renderer = renderer;
        this.isWebGPU = isWebGPU;
        /** @type {number[]} */
        this.samples = [];
        this.lastMs = /** @type {number|null} */ (null);
        this.disjoint = 0;
        /** @type {'timer-query'|'timestamp-query'|null} */
        this.source = null;
        /** @type {WebGL2RenderingContext|null} */
        this._gl = null;
        /** @type {any} */
        this._ext = null;
        /** @type {Array<{query: WebGLQuery, scope: string|null}>} */
        this._pending = [];
        /** @type {WebGLQuery|null} */
        this._active = null;
        /** @type {string|null} Scope of the query in flight; null for a frame query. */
        this._activeScope = null;
        this._resolving = false;
        this._frame = 0;
        this._scopeFrame = false;
        /** @type {Map<string, (ms: number) => void>} */
        this._scopeListeners = new Map();
        /** @type {Map<string, number[]>} */
        this._scopeSamples = new Map();

        if (isWebGPU) {
            if (renderer?.backend?.trackTimestamp && typeof renderer.resolveTimestampsAsync === 'function') {
                this.source = 'timestamp-query';
            }
        } else {
            const gl = renderer?.getContext?.();
            const isWebGL2 = typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext;
            const ext = isWebGL2 ? gl.getExtension('EXT_disjoint_timer_query_webgl2') : null;
            if (ext) {
                this._gl = /** @type {WebGL2RenderingContext} */ (gl);
                this._ext = ext;
                this.source = 'timer-query';
            }
        }
    }

    get supported() {
        return this.source !== null;
    }

    /** Call immediately before the frame's draw calls. */
    begin() {
        if (this.source !== 'timer-query' || this._active) return;
        this._poll();
        this._frame++;
        // A scope frame leaves the timer to the pass that asked for one.
        this._scopeFrame = this._scopeListeners.size > 0 && this._frame % GPU_FRAME_TIMER_CONFIG.scopeEvery === 0;
        if (this._scopeFrame) return;
        this._start(null);
    }

    /**
     * @param {string|null} scope
     * @returns {boolean} whether a query started
     */
    _start(scope) {
        const gl = /** @type {WebGL2RenderingContext} */ (this._gl);
        if (this._pending.length >= GPU_FRAME_TIMER_CONFIG.maxPendingQueries) return false;
        const query = gl.createQuery();
        if (!query) return false;
        gl.beginQuery(this._ext.TIME_ELAPSED_EXT, query);
        this._active = query;
        this._activeScope = scope;
        return true;
    }

    _stop() {
        if (!this._active) return;
        const gl = /** @type {WebGL2RenderingContext} */ (this._gl);
        gl.endQuery(this._ext.TIME_ELAPSED_EXT);
        this._pending.push({ query: this._active, scope: this._activeScope });
        this._active = null;
        this._activeScope = null;
    }

    /**
     * Ask to have one named pass timed every `scopeEvery` frames (WebGL).
     * `onSample` receives each measured time in ms.
     * @param {string} scope
     * @param {(ms: number) => void} onSample
     */
    registerScope(scope, onSample) {
        this._scopeListeners.set(scope, onSample);
    }

    /**
     * Start timing a pass. Only does anything on a scope frame with no query
     * running; returns whether it started, so the caller knows to `endScope`.
     * @param {string} scope
     * @returns {boolean}
     */
    beginScope(scope) {
        if (this.source !== 'timer-query' || !this._scopeFrame || this._active) return false;
        if (!this._scopeListeners.has(scope)) return false;
        this._scopeFrame = false;
        return this._start(scope);
    }

    /** @param {string} scope */
    endScope(scope) {
        if (this._activeScope === scope) this._stop();
    }

    /** Call immediately after the frame's draw calls. */
    end() {
        if (this.source === 'timer-query') {
            this._scopeFrame = false;
            this._stop();
            return;
        }
        if (this.source === 'timestamp-query' && !this._resolving) {
            this._resolving = true;
            Promise.resolve(this.renderer.resolveTimestampsAsync('render'))
                .then((ms) => {
                    if (typeof ms === 'number' && Number.isFinite(ms) && ms > 0) this.record(ms);
                })
                .catch(() => {})
                .finally(() => {
                    this._resolving = false;
                });
        }
    }

    /** Read back whatever WebGL queries have finished, oldest first. */
    _poll() {
        const gl = /** @type {WebGL2RenderingContext} */ (this._gl);
        while (this._pending.length) {
            const { query, scope } = this._pending[0];
            if (!gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE)) break;
            this._pending.shift();
            const disjoint = gl.getParameter(this._ext.GPU_DISJOINT_EXT);
            if (disjoint) this.disjoint++;
            else {
                const ms = Number(gl.getQueryParameter(query, gl.QUERY_RESULT)) / 1e6;
                if (scope === null) this.record(ms);
                else this._recordScope(scope, ms);
            }
            gl.deleteQuery(query);
        }
    }

    /**
     * Add one measured frame, in milliseconds.
     * @param {number} ms
     */
    record(ms) {
        this.lastMs = ms;
        this.samples.push(ms);
        if (this.samples.length > GPU_FRAME_TIMER_CONFIG.windowSize) this.samples.shift();
    }

    /**
     * @param {string} scope
     * @param {number} ms
     */
    _recordScope(scope, ms) {
        const samples = this._scopeSamples.get(scope) ?? [];
        samples.push(ms);
        if (samples.length > GPU_FRAME_TIMER_CONFIG.windowSize) samples.shift();
        this._scopeSamples.set(scope, samples);
        this._scopeListeners.get(scope)?.(ms);
    }

    /**
     * The WebGL context was rebuilt, so its queries and extension object are
     * invalid. A stale query never reports a result and would block the queue
     * behind it, so drop them (without deleting) and ask for the extension again.
     */
    handleContextRestored() {
        if (!this._gl) return;
        this._pending = [];
        this._active = null;
        this._activeScope = null;
        this._scopeFrame = false;
        this._scopeSamples.clear();
        this._ext = this._gl.getExtension('EXT_disjoint_timer_query_webgl2');
        this.source = this._ext ? 'timer-query' : null;
        this.reset();
    }

    /** Forget the window (after a quality change, the old numbers no longer apply). */
    reset() {
        this.samples = [];
    }

    /** @returns {FrameTimingStats} */
    getStats() {
        return {
            supported: this.supported,
            source: this.source,
            medianMs: quantile(this.samples, 0.5),
            p90Ms: quantile(this.samples, 0.9),
            lastMs: this.lastMs,
            samples: this.samples.length,
            disjoint: this.disjoint,
            scopes: Object.fromEntries(
                [...this._scopeSamples].map(([scope, samples]) => [
                    scope,
                    { medianMs: quantile(samples, 0.5), p90Ms: quantile(samples, 0.9), samples: samples.length }
                ])
            )
        };
    }

    dispose() {
        if (this._gl) {
            for (const { query } of this._pending) this._gl.deleteQuery(query);
            if (this._active) this._gl.deleteQuery(this._active);
        }
        this._pending = [];
        this._active = null;
    }
}
