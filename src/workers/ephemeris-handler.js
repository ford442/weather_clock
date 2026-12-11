/**
 * The ephemeris worker's request handler, separate from the worker entry so
 * unit tests can drive it without a Worker.
 */
import { computePlanetSample, computeZodiacSample } from '../sky/ephemeris-bodies.js';
import { SatelliteEphemeris, satelliteSampleTransferables } from '../sky/ephemeris-satellites.js';

/** @type {SatelliteEphemeris|null} */
let satellites = null;

function ensureSatellites() {
    if (!satellites) satellites = new SatelliteEphemeris();
    return satellites;
}

/**
 * @param {string} kind
 * @param {any} payload
 * @returns {Promise<{result: any, transfer: Transferable[]}>}
 */
export async function handleEphemerisRequest(kind, payload) {
    switch (kind) {
        case 'planets': {
            const result = computePlanetSample(payload);
            return { result, transfer: [result.xyz.buffer] };
        }
        case 'zodiac':
            return { result: computeZodiacSample(payload), transfer: [] };
        case 'satellites:init':
        case 'satellites:summary':
            return { result: ensureSatellites().summary(), transfer: [] };
        case 'satellites:live':
            return { result: await ensureSatellites().refreshLive(), transfer: [] };
        case 'satellites:solve': {
            const result = ensureSatellites().solve(payload);
            return { result, transfer: satelliteSampleTransferables(result) };
        }
        default:
            throw new Error(`Unknown ephemeris request: ${kind}`);
    }
}
