/**
 * The cloud-noise worker (Vite `?worker`, module worker). Bakes the cloud
 * volume's 3D Perlin–Worley texture and the blue-noise jitter tile once, off
 * the main thread (~1 s of arithmetic at 64³), and hands the bytes back in a
 * transfer list. Same `{id, kind, payload}` protocol as the other workers
 * (`workers/rpc.js`).
 */
import { bakeCloudNoise } from '../sky/cloud-noise.js';
import { serveRequests } from './rpc.js';

serveRequests(/** @type {any} */ (self), async (kind, payload) => {
    if (kind !== 'bake') throw new Error(`cloud-noise worker: unknown request '${kind}'`);
    const result = bakeCloudNoise(payload ?? {});
    return { result, transfer: [result.noise.buffer, result.blueNoise.buffer] };
});
