/**
 * The ephemeris worker (Vite `?worker`, module worker). Runs the planets, the
 * ELP-2000 Moon and zodiac placements, and SGP4 over the whole satellite
 * catalog off the main thread. Positions come back as `Float32Array`s in a
 * transfer list, never copied.
 *
 * Protocol (`workers/rpc.js`, shared with the render worker): `{id, kind,
 * payload}` in, `{id, ok, result | error}` out. The satellite catalog lives
 * here: the snapshot on first use, live Celestrak elements laid over it on
 * request, so satellite.js never loads on the page.
 */
import { handleEphemerisRequest } from './ephemeris-handler.js';
import { serveRequests } from './rpc.js';

serveRequests(/** @type {any} */ (self), handleEphemerisRequest);
