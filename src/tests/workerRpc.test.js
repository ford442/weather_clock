import { describe, expect, it } from 'vitest';
import { RpcClient, postEvent, serveRequests } from '../workers/rpc.js';

/**
 * A worker and its scope wired back to back through two in-memory ports.
 * Messages are delivered asynchronously, as `postMessage` does.
 */
function createPair() {
    /** @type {Record<string, Array<(event: {data: any}) => void>>} */
    const toWorker = { message: [] };
    /** @type {Record<string, Array<(event: any) => void>>} */
    const toPage = { message: [], error: [] };
    const scope = {
        addEventListener: (/** @type {string} */ type, /** @type {any} */ fn) => toWorker[type].push(fn),
        postMessage: (/** @type {any} */ data) =>
            queueMicrotask(() => toPage.message.forEach((fn) => fn({ data: structuredClone(data) })))
    };
    const worker = /** @type {any} */ ({
        addEventListener: (/** @type {string} */ type, /** @type {any} */ fn) => toPage[type].push(fn),
        postMessage: (/** @type {any} */ data) =>
            queueMicrotask(() => toWorker.message.forEach((fn) => fn({ data: structuredClone(data) }))),
        terminate: () => {}
    });
    return { scope, worker };
}

describe('worker rpc protocol (ephemeris + render workers)', () => {
    it('answers requests by id and reports failures as rejections', async () => {
        const { scope, worker } = createPair();
        serveRequests(scope, async (kind, payload) => {
            if (kind === 'double') return { result: payload * 2 };
            throw new Error(`Unknown request: ${kind}`);
        });
        const client = new RpcClient(worker);
        const [a, b] = await Promise.all([client.call('double', 4), client.call('double', 21)]);
        expect([a, b]).toEqual([8, 42]);
        await expect(client.call('nope')).rejects.toThrow('Unknown request: nope');
        expect(client.lastRoundTripMs).toBeGreaterThanOrEqual(0);
    });

    it('delivers unsolicited events to listeners, not to pending calls', async () => {
        const { scope, worker } = createPair();
        serveRequests(scope, async () => ({ result: 'ok' }));
        const client = new RpcClient(worker);
        /** @type {any[]} */
        const seen = [];
        const off = client.on('ready', (data) => seen.push(data));
        postEvent(scope, 'ready', { backend: 'webgl' });
        expect(await client.call('ping')).toBe('ok');
        expect(seen).toEqual([{ backend: 'webgl' }]);
        off();
        postEvent(scope, 'ready', { backend: 'webgpu' });
        await client.call('ping');
        expect(seen).toHaveLength(1);
    });
});
