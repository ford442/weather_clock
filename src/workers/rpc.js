/**
 * The one message protocol every worker here speaks (ephemeris, render):
 *
 * - request:  `{id, kind, payload}` → reply `{id, ok: true, result}` or
 *   `{id, ok: false, error}`; results may travel in a transfer list.
 * - event:    `{event, data}` from the worker, unsolicited (frame stats).
 *
 * `serveRequests` is the worker half, `RpcClient` the page half. No DOM.
 */

/**
 * @typedef {(kind: string, payload: any) => Promise<{result: any, transfer?: Transferable[]}>} RequestHandler
 */

/**
 * Answer `{id, kind, payload}` requests on a worker scope with `handle`.
 * @param {{addEventListener: (type: 'message', listener: (event: MessageEvent) => void) => void, postMessage: (message: any, options?: {transfer?: Transferable[]}) => void}} scope
 * @param {RequestHandler} handle
 */
export function serveRequests(scope, handle) {
    scope.addEventListener('message', (event) => {
        const { id, kind, payload } = event.data || {};
        if (typeof kind !== 'string') return;
        handle(kind, payload).then(
            ({ result, transfer = [] }) => scope.postMessage({ id, ok: true, result }, { transfer }),
            (error) => scope.postMessage({ id, ok: false, error: String(error?.message ?? error) })
        );
    });
}

/**
 * Post an unsolicited event from a worker.
 * @param {{postMessage: (message: any) => void}} scope
 * @param {string} event
 * @param {any} data
 */
export function postEvent(scope, event, data) {
    scope.postMessage({ event, data });
}

export class RpcClient {
    /** @param {Worker} worker */
    constructor(worker) {
        this.worker = worker;
        this._nextId = 1;
        /** @type {Map<number, {resolve: (value: any) => void, reject: (error: Error) => void, sentAt: number}>} */
        this._pending = new Map();
        /** @type {Map<string, Set<(data: any) => void>>} */
        this._listeners = new Map();
        /** Last request's round trip, ms. */
        this.lastRoundTripMs = /** @type {number|null} */ (null);
        worker.addEventListener('message', (event) => this._onMessage(event.data));
        worker.addEventListener('error', (event) => this._failAll(event.message || 'worker error'));
    }

    /** @param {any} message */
    _onMessage(message) {
        if (message && typeof message.event === 'string') {
            for (const listener of this._listeners.get(message.event) ?? []) listener(message.data);
            return;
        }
        const pending = this._pending.get(message?.id);
        if (!pending) return;
        this._pending.delete(message.id);
        this.lastRoundTripMs = performance.now() - pending.sentAt;
        if (message.ok) pending.resolve(message.result);
        else pending.reject(new Error(message.error || 'worker request failed'));
    }

    /** @param {string} reason */
    _failAll(reason) {
        for (const { reject } of this._pending.values()) reject(new Error(reason));
        this._pending.clear();
    }

    /**
     * @param {string} kind
     * @param {any} [payload]
     * @param {Transferable[]} [transfer]
     * @returns {Promise<any>}
     */
    call(kind, payload = null, transfer = []) {
        const id = this._nextId++;
        return new Promise((resolve, reject) => {
            this._pending.set(id, { resolve, reject, sentAt: performance.now() });
            this.worker.postMessage({ id, kind, payload }, { transfer });
        });
    }

    /**
     * @param {string} event
     * @param {(data: any) => void} listener
     * @returns {() => void} unsubscribe
     */
    on(event, listener) {
        if (!this._listeners.has(event)) this._listeners.set(event, new Set());
        const set = /** @type {Set<(data: any) => void>} */ (this._listeners.get(event));
        set.add(listener);
        return () => set.delete(listener);
    }

    terminate() {
        this._failAll('terminated');
        this.worker.terminate();
    }
}
