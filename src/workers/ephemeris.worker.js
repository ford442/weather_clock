/**
 * The ephemeris worker (Vite `?worker`, module worker). Runs the planets, the
 * ELP-2000 Moon and zodiac placements, and SGP4 over the whole satellite
 * catalog off the main thread. Positions come back as `Float32Array`s in a
 * transfer list, never copied.
 *
 * Protocol: `{id, kind, payload}` in, `{id, ok, result | error}` out. The
 * satellite catalog lives here: the snapshot on first use, live Celestrak
 * elements laid over it on request, so satellite.js never loads on the page.
 */
import { handleEphemerisRequest } from './ephemeris-handler.js';

self.addEventListener('message', (event) => {
    const { id, kind, payload } = event.data || {};
    handleEphemerisRequest(kind, payload).then(
        ({ result, transfer }) => self.postMessage({ id, ok: true, result }, { transfer }),
        (error) => self.postMessage({ id, ok: false, error: String(error?.message ?? error) })
    );
});
