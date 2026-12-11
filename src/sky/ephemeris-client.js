/**
 * The main thread's handle on the ephemeris: planets, zodiac placements, and
 * SGP4 for the satellite catalog. With a worker the arithmetic runs in
 * `workers/ephemeris.worker.js` and comes back as typed arrays through a
 * transfer list; without one (no `Worker`, unit tests, `?test=1` unless
 * `&worker=1` is added, or a worker that failed) the same pure functions run
 * inline, synchronously, and callers cannot tell the difference except that
 * results arrive in the same call.
 *
 * This module is in the boot graph, so it must never import `satellites.js`
 * (and with it satellite.js) statically: the inline satellite path is a
 * dynamic import of the lazy `satellites` chunk.
 */
import { computePlanetSample, computeZodiacSample } from './ephemeris-bodies.js';

/** @typedef {import('./ephemeris-bodies.js').PlanetSampleRequest} PlanetSampleRequest */
/** @typedef {import('./ephemeris-bodies.js').PlanetSample} PlanetSample */
/** @typedef {import('./ephemeris-bodies.js').ZodiacSampleRequest} ZodiacSampleRequest */
/** @typedef {import('./ephemeris-bodies.js').ZodiacSample} ZodiacSample */
/** @typedef {import('./ephemeris-satellites.js').SatelliteSample} SatelliteSample */
/** @typedef {import('./ephemeris-satellites.js').SatelliteSampleRequest} SatelliteSampleRequest */
/** @typedef {import('./ephemeris-satellites.js').SatelliteCatalogSummary} SatelliteCatalogSummary */

/**
 * What the satellite layer talks to. `inline` engines answer `solve` with a
 * sample; worker engines with a promise of one.
 * @typedef {{
 *   inline: boolean,
 *   summary: () => SatelliteCatalogSummary,
 *   solve: (request: SatelliteSampleRequest) => SatelliteSample | Promise<SatelliteSample>,
 *   refreshLive: () => Promise<SatelliteCatalogSummary>,
 *   dispose: () => void
 * }} SatelliteEngine
 */

/**
 * @typedef {{
 *   requests: number,
 *   inlineRequests: number,
 *   lastRoundTripMs: number|null,
 *   workerFailed: boolean
 * }} EphemerisClientStats
 */

/**
 * Whether this page should run the ephemeris in a worker. Off under `?test=1`
 * (deterministic Playwright baselines, inline like the unit tests) unless
 * `&worker=1` opts back in.
 * @returns {boolean}
 */
export function shouldUseEphemerisWorker() {
    if (typeof Worker === 'undefined' || typeof window === 'undefined' || !window.location) return false;
    try {
        const params = new URLSearchParams(window.location.search);
        if (params.get('worker') === '1') return true;
        if (params.get('worker') === '0') return false;
        return !params.has('test');
    } catch {
        return false;
    }
}

/**
 * The inline satellite engine: SGP4 on this thread, from the lazy chunk.
 * @param {import('./satelliteCatalog.js').SatelliteCatalog} [catalog]
 * @returns {Promise<SatelliteEngine>}
 */
export async function createInlineSatelliteEngine(catalog) {
    const { createInlineEngine } = await import('./ephemeris-satellites.js');
    return createInlineEngine(catalog);
}

export class EphemerisClient {
    /** @param {{worker?: boolean}} [options] */
    constructor(options = {}) {
        this._wantWorker = options.worker ?? shouldUseEphemerisWorker();
        /** @type {Promise<Worker|null>|null} */
        this._worker = null;
        this._nextId = 1;
        /** @type {Map<number, {resolve: (value: any) => void, reject: (error: Error) => void, sentAt: number}>} */
        this._pending = new Map();
        /** @type {Record<string, number>} */
        this._latest = {};
        this._failed = false;
        /** @type {EphemerisClientStats} */
        this.stats = { requests: 0, inlineRequests: 0, lastRoundTripMs: null, workerFailed: false };
    }

    /** True while every request is answered synchronously on this thread. */
    get inline() {
        return !this._wantWorker || this._failed;
    }

    /** @returns {Promise<Worker|null>} */
    _ensureWorker() {
        if (!this._worker) {
            this._worker = import('../workers/ephemeris.worker.js?worker')
                .then(({ default: EphemerisWorker }) => {
                    const worker = new EphemerisWorker();
                    worker.addEventListener('message', (event) => this._onMessage(event.data));
                    worker.addEventListener('error', (event) => this._fail(event.message || 'worker error'));
                    return /** @type {Worker} */ (worker);
                })
                .catch((error) => {
                    this._fail(String(error?.message ?? error));
                    return null;
                });
        }
        return this._worker;
    }

    /** @param {string} reason */
    _fail(reason) {
        if (!this._failed) console.warn('[ephemeris] worker unavailable, computing inline:', reason);
        this._failed = true;
        this.stats.workerFailed = true;
        for (const { reject } of this._pending.values()) reject(new Error(reason));
        this._pending.clear();
    }

    /** @param {{id: number, ok: boolean, result?: any, error?: string}} message */
    _onMessage(message) {
        const pending = this._pending.get(message.id);
        if (!pending) return;
        this._pending.delete(message.id);
        this.stats.lastRoundTripMs = performance.now() - pending.sentAt;
        if (message.ok) pending.resolve(message.result);
        else pending.reject(new Error(message.error || 'ephemeris request failed'));
    }

    /**
     * Send one request to the worker.
     * @param {string} kind
     * @param {any} payload
     * @returns {Promise<any>}
     */
    async _post(kind, payload) {
        const worker = await this._ensureWorker();
        if (!worker || this._failed) throw new Error('ephemeris worker unavailable');
        const id = this._nextId++;
        this.stats.requests++;
        return new Promise((resolve, reject) => {
            this._pending.set(id, { resolve, reject, sentAt: performance.now() });
            worker.postMessage({ id, kind, payload });
        });
    }

    /**
     * Run a body request, delivering only the newest answer per kind (a slow
     * worker reply never overwrites a fresher one). Inline, `onResult` runs
     * before this returns.
     * @template R
     * @param {'planets'|'zodiac'} kind
     * @param {any} payload
     * @param {(result: R) => void} onResult
     */
    run(kind, payload, onResult) {
        const seq = (this._latest[kind] = (this._latest[kind] ?? 0) + 1);
        if (this.inline) {
            this.stats.inlineRequests++;
            onResult(/** @type {R} */ (this._inline(kind, payload)));
            return;
        }
        this._post(kind, payload)
            .catch(() => this._inline(kind, payload))
            .then((result) => {
                if (this._latest[kind] === seq) onResult(result);
            });
    }

    /**
     * One exact answer, for capture paths that must not interpolate.
     * @param {'planets'|'zodiac'} kind
     * @param {any} payload
     * @returns {Promise<any>}
     */
    async request(kind, payload) {
        if (this.inline) {
            this.stats.inlineRequests++;
            return this._inline(kind, payload);
        }
        return this._post(kind, payload).catch(() => this._inline(kind, payload));
    }

    /**
     * @param {'planets'|'zodiac'} kind
     * @param {any} payload
     */
    _inline(kind, payload) {
        return kind === 'planets' ? computePlanetSample(payload) : computeZodiacSample(payload);
    }

    /**
     * A satellite engine on whichever side the client runs. The worker keeps
     * its own catalog (snapshot, then live elements over it) so SGP4 and the
     * element sets never load on this thread.
     * @returns {Promise<SatelliteEngine>}
     */
    async createSatelliteEngine() {
        if (this.inline) return createInlineSatelliteEngine();
        /** @type {SatelliteCatalogSummary} */
        let summary;
        try {
            summary = await this._post('satellites:init', null);
        } catch {
            return createInlineSatelliteEngine();
        }
        /** @type {SatelliteEngine|null} */
        let fallback = null;
        const client = this;
        return {
            inline: false,
            summary: () => (fallback ? fallback.summary() : summary),
            async solve(request) {
                if (fallback) return fallback.solve(request);
                try {
                    const sample = await client._post('satellites:solve', request);
                    if (sample.catalogVersion !== summary.catalogVersion) {
                        summary = await client._post('satellites:summary', null);
                    }
                    return sample;
                } catch {
                    fallback = fallback ?? (await createInlineSatelliteEngine());
                    return fallback.solve(request);
                }
            },
            async refreshLive() {
                if (fallback) return fallback.refreshLive();
                try {
                    summary = await client._post('satellites:live', null);
                } catch {
                    // Keep drawing whatever the worker already has.
                }
                return summary;
            },
            dispose() {
                fallback?.dispose();
            }
        };
    }

    terminate() {
        void this._worker?.then((worker) => worker?.terminate());
        this._worker = null;
        this._pending.clear();
    }
}

/** @type {EphemerisClient|null} */
let sharedClient = null;

/**
 * The page-wide client. Layers share one worker.
 * @returns {EphemerisClient}
 */
export function getEphemerisClient() {
    if (!sharedClient) sharedClient = new EphemerisClient();
    return sharedClient;
}

/**
 * Replace the shared client (tests, or `null` to reset).
 * @param {EphemerisClient|null} client
 */
export function setEphemerisClient(client) {
    sharedClient?.terminate();
    sharedClient = client;
}
