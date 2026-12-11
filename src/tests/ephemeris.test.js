import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { EphemerisClient, shouldUseEphemerisWorker } from '../sky/ephemeris-client.js';
import { computePlanetSample, computeZodiacSample } from '../sky/ephemeris-bodies.js';
import { computeSatelliteSample, createInlineEngine } from '../sky/ephemeris-satellites.js';
import { getSnapshotCatalog } from '../sky/satelliteCatalog.js';
import { SATELLITE_CONFIG, getSatellitePositions, propagateSatellite } from '../sky/satellites.js';
import { getPlanetPositions } from '../sky/planets.js';
import { getZodiacState } from '../sky/zodiac.js';
import { handleEphemerisRequest } from '../workers/ephemeris-handler.js';
import { SatelliteLayer } from '../effects/satellite-layer.js';

const NYC = { latitude: 40.7128, longitude: -74.006 };
const snapshot = getSnapshotCatalog();
const issElements = snapshot.satellites.find((entry) => entry.id === SATELLITE_CONFIG.issId);

/** The first instant after the snapshot epoch with the ISS well up over New York. */
function issOverhead() {
    for (let t = snapshot.newestEpochMs; t < snapshot.newestEpochMs + 3 * 86400000; t += 30000) {
        const position = propagateSatellite(issElements, t, NYC);
        if (position && position.altitudeDeg > 25 && position.sunlit) return t;
    }
    throw new Error('no ISS pass found');
}

describe('ephemeris (inline path)', () => {
    it('runs inline in unit tests, so layers answer in the same call', () => {
        expect(shouldUseEphemerisWorker()).toBe(false);
        const client = new EphemerisClient();
        expect(client.inline).toBe(true);
        let answered = null;
        client.run('planets', { when: Date.UTC(2026, 0, 1), radius: 2000 }, (sample) => (answered = sample));
        expect(answered).not.toBeNull();
    });

    it('lays the planets on the sphere exactly as the pure ephemeris places them', () => {
        const when = Date.UTC(2026, 5, 21, 3);
        const sample = computePlanetSample({ when, radius: 2000 });
        const reference = getPlanetPositions(when);
        expect(sample.positions).toEqual(reference);
        expect(sample.xyz).toBeInstanceOf(Float32Array);
        for (let i = 0; i < reference.length; i++) {
            const r = Math.hypot(sample.xyz[i * 3], sample.xyz[i * 3 + 1], sample.xyz[i * 3 + 2]);
            expect(r).toBeCloseTo(2000, 1);
        }
    });

    it('returns the same zodiac placements as the pure module', () => {
        const when = Date.UTC(2026, 2, 20, 12);
        expect(computeZodiacSample({ when, mode: 'sidereal' }).state).toEqual(
            getZodiacState(when, { mode: 'sidereal' })
        );
    });

    it('packs one slot per catalog entry and draws what getSatellitePositions draws', () => {
        const when = issOverhead();
        const sample = computeSatelliteSample(snapshot.satellites, { when, observer: NYC, radius: 20000 });
        const reference = getSatellitePositions(snapshot.satellites, when, NYC);
        expect(sample.tracked).toBe(snapshot.satellites.length);
        expect(sample.drawable.reduce((n, flag) => n + flag, 0)).toBe(reference.length);
        expect(sample.positions).toEqual(reference);
        const iss = snapshot.satellites.indexOf(issElements);
        expect(sample.drawable[iss]).toBe(1);
        expect(Math.hypot(sample.xyz[iss * 3], sample.xyz[iss * 3 + 1], sample.xyz[iss * 3 + 2])).toBeCloseTo(20000, 0);
        expect(sample.trailCount).toBeGreaterThan(1);
    });
});

describe('ephemeris worker handler', () => {
    it('hands back transferable buffers for planets and satellites', async () => {
        const planets = await handleEphemerisRequest('planets', { when: Date.UTC(2026, 0, 1), radius: 2000 });
        expect(planets.transfer).toEqual([planets.result.xyz.buffer]);

        const summary = await handleEphemerisRequest('satellites:init', null);
        expect(summary.result.tracked).toBe(snapshot.satellites.length);
        const solved = await handleEphemerisRequest('satellites:solve', {
            when: issOverhead(),
            observer: NYC,
            radius: 20000
        });
        expect(solved.transfer).toHaveLength(6);
        expect(solved.transfer.every((buffer) => buffer instanceof ArrayBuffer)).toBe(true);
        // Transferring really detaches them: structuredClone with a transfer list.
        const moved = structuredClone(solved.result, { transfer: solved.transfer });
        expect(moved.xyz.length).toBe(snapshot.satellites.length * 3);
        expect(solved.result.xyz.length).toBe(0);
    });

    it('rejects unknown requests', async () => {
        await expect(handleEphemerisRequest('nope', null)).rejects.toThrow(/Unknown/);
    });
});

describe('SatelliteLayer on an asynchronous (worker-style) engine', () => {
    function asyncEngine() {
        const inline = createInlineEngine(snapshot);
        let solves = 0;
        return {
            engine: {
                inline: false,
                summary: () => inline.summary(),
                solve: async (request) => {
                    solves++;
                    return inline.solve(request);
                },
                refreshLive: () => inline.refreshLive(),
                dispose() {}
            },
            solves: () => solves
        };
    }

    const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

    it('draws an interpolation between two samples, and syncTo draws the exact one', async () => {
        const { engine } = asyncEngine();
        const layer = new SatelliteLayer(new THREE.Group(), { radius: 2000, engine });
        layer.setVisible(true);
        const t0 = issOverhead();

        layer.setDate(t0, NYC);
        await flush();
        layer.setDate(t0, NYC); // ask for the next sample
        await flush();
        const a = /** @type {any} */ (layer)._a;
        const b = /** @type {any} */ (layer)._b;
        expect(a.when).toBe(t0);
        expect(b.when).toBeGreaterThan(t0);

        const mid = (a.when + b.when) / 2;
        /** @type {any} */ (layer)._inFlight = true; // hold the pair still for the check
        layer.setDate(mid, NYC);
        const iss = snapshot.satellites.indexOf(issElements);
        const slot = [...a.drawable.subarray(0, iss)].reduce((n, flag) => n + flag, 0);
        const drawn = layer.points.geometry.getAttribute('position');
        const x = drawn.getX(slot);
        const lo = Math.min(a.xyz[iss * 3], b.xyz[iss * 3]);
        const hi = Math.max(a.xyz[iss * 3], b.xyz[iss * 3]);
        expect(x).toBeGreaterThanOrEqual(lo - 1);
        expect(x).toBeLessThanOrEqual(hi + 1);
        expect(Math.hypot(drawn.getX(slot), drawn.getY(slot), drawn.getZ(slot))).toBeCloseTo(2000, 1);

        // Capture path: exactly the inline answer at that instant, no blend.
        /** @type {any} */ (layer)._inFlight = false;
        await layer.syncTo(mid, NYC);
        const exact = computeSatelliteSample(snapshot.satellites, { when: mid, observer: NYC, radius: 2000 });
        expect(drawn.getX(slot)).toBeCloseTo(exact.xyz[iss * 3], 2);
        expect(layer.getPositions()).toEqual(exact.positions);
        layer.dispose();
    });

    it('drops its samples when the clock jumps', async () => {
        const { engine, solves } = asyncEngine();
        const layer = new SatelliteLayer(new THREE.Group(), { radius: 2000, engine });
        const t0 = issOverhead();
        layer.setDate(t0, NYC);
        await flush();
        const before = solves();
        layer.setDate(t0 + 6 * 3600000, NYC);
        expect(/** @type {any} */ (layer)._a).toBeNull();
        await flush();
        expect(solves()).toBeGreaterThan(before);
        expect(/** @type {any} */ (layer)._b.when).toBe(t0 + 6 * 3600000);
        layer.dispose();
    });
});
