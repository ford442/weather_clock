/**
 * The main thread's handle on the cloud noise (#194). `requestCloudNoise()`
 * bakes the textures in `workers/cloud-noise.worker.js` and caches the promise,
 * so every cloud volume (a quality switch builds a new one) shares one bake.
 * Without a `Worker` (unit tests), with `&worker=0`, or if the worker fails,
 * the same pure function runs inline and the bytes are identical.
 */
import { bakeCloudNoise } from './cloud-noise.js';
import { RpcClient } from '../workers/rpc.js';

/** @typedef {import('./cloud-noise.js').CloudNoiseResult} CloudNoiseResult */

/**
 * @typedef {Object} CloudNoiseRequest
 * @property {number} [size]
 * @property {number} [blueNoiseSize]
 * @property {number} [seed]
 * @property {boolean} [worker]  Force the worker on or off.
 */

/** @type {Map<string, Promise<CloudNoiseResult & {mode: 'worker'|'inline'}>>} */
const cache = new Map();

/**
 * Whether to bake in a worker: whenever one exists, unless `?worker=0`.
 * The output does not depend on it, so `?test=1` may use the worker too.
 * @returns {boolean}
 */
export function shouldUseCloudNoiseWorker() {
    if (typeof Worker === 'undefined' || typeof window === 'undefined' || !window.location) return false;
    try {
        return new URLSearchParams(window.location.search).get('worker') !== '0';
    } catch {
        return false;
    }
}

/**
 * @param {CloudNoiseRequest} payload
 * @returns {Promise<CloudNoiseResult>}
 */
async function bakeInWorker(payload) {
    const { default: CloudNoiseWorker } = await import('../workers/cloud-noise.worker.js?worker');
    const worker = /** @type {Worker} */ (new CloudNoiseWorker());
    const client = new RpcClient(worker);
    try {
        return await client.call('bake', payload);
    } finally {
        client.terminate();
    }
}

/**
 * Bake (or reuse) the cloud noise.
 * @param {CloudNoiseRequest} [options]
 * @returns {Promise<CloudNoiseResult & {mode: 'worker'|'inline'}>}
 */
export function requestCloudNoise(options = {}) {
    const { worker = shouldUseCloudNoiseWorker(), ...payload } = options;
    const key = JSON.stringify(payload);
    const cached = cache.get(key);
    if (cached) return cached;
    const promise = (async () => {
        if (worker) {
            try {
                return { ...(await bakeInWorker(payload)), mode: /** @type {const} */ ('worker') };
            } catch (error) {
                console.warn('[clouds] noise worker unavailable, baking inline:', error);
            }
        }
        return { ...bakeCloudNoise(payload), mode: /** @type {const} */ ('inline') };
    })();
    cache.set(key, promise);
    promise.catch(() => cache.delete(key));
    return promise;
}

/** Forget cached bakes (tests). */
export function clearCloudNoiseCache() {
    cache.clear();
}
