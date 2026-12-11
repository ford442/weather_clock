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
 * Neither path stalls the pipeline: queries are only ever read once ready.
 * When neither is available `supported` is false and quality stays on the FPS
 * heuristic.
 */

export const GPU_FRAME_TIMER_CONFIG = Object.freeze({
    /** Rolling window for the median, in frames measured. */
    windowSize: 90,
    /** WebGL: never keep more than this many queries in flight. */
    maxPendingQueries: 6
});

/**
 * @typedef {{
 *   supported: boolean,
 *   source: 'timer-query'|'timestamp-query'|null,
 *   medianMs: number|null,
 *   p90Ms: number|null,
 *   lastMs: number|null,
 *   samples: number,
 *   disjoint: number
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
        /** @type {WebGLQuery[]} */
        this._pending = [];
        /** @type {WebGLQuery|null} */
        this._active = null;
        this._resolving = false;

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
        const gl = /** @type {WebGL2RenderingContext} */ (this._gl);
        this._poll();
        if (this._pending.length >= GPU_FRAME_TIMER_CONFIG.maxPendingQueries) return;
        const query = gl.createQuery();
        if (!query) return;
        gl.beginQuery(this._ext.TIME_ELAPSED_EXT, query);
        this._active = query;
    }

    /** Call immediately after the frame's draw calls. */
    end() {
        if (this.source === 'timer-query') {
            if (!this._active) return;
            const gl = /** @type {WebGL2RenderingContext} */ (this._gl);
            gl.endQuery(this._ext.TIME_ELAPSED_EXT);
            this._pending.push(this._active);
            this._active = null;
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
            const query = this._pending[0];
            if (!gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE)) break;
            this._pending.shift();
            const disjoint = gl.getParameter(this._ext.GPU_DISJOINT_EXT);
            if (disjoint) this.disjoint++;
            else this.record(Number(gl.getQueryParameter(query, gl.QUERY_RESULT)) / 1e6);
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
            disjoint: this.disjoint
        };
    }

    dispose() {
        if (this._gl) {
            for (const query of this._pending) this._gl.deleteQuery(query);
            if (this._active) this._gl.deleteQuery(this._active);
        }
        this._pending = [];
        this._active = null;
    }
}
