/**
 * The satellite half of the ephemeris: SGP4 for the whole catalog at one
 * instant, packed into typed arrays the drawing layer can copy straight into
 * its buffers (or interpolate between two of).
 *
 * Pure: no Three.js, no DOM. It runs inside `workers/ephemeris.worker.js`, and
 * as the lazy `satellites` chunk on the main thread only when workers are not
 * available (unit tests, `?test=1` without `&worker=1`, old browsers).
 */
import { equatorialToVector } from './celestialCoordinates.js';
import { magnitudeToBrightness, magnitudeToPointSize } from './magnitude.js';
import { SATELLITE_CONFIG, isSatelliteDrawable, propagateSatellite } from './satellites.js';
import { getSnapshotCatalog, loadLiveCatalog } from './satelliteCatalog.js';
import { ISS_COLOR, SATELLITE_COLOR, SATELLITE_SAMPLE_CONFIG } from './satellite-sample-config.js';

export { ISS_COLOR, SATELLITE_COLOR, SATELLITE_SAMPLE_CONFIG };

/**
 * @typedef {{
 *   when: number,
 *   observer: import('./satellites.js').SatelliteObserver,
 *   radius: number,
 *   trail?: boolean
 * }} SatelliteSampleRequest
 *
 * One instant, indexed by catalog slot so two samples line up for
 * interpolation. `drawable[i]` is 1 when slot `i` is above the horizon and
 * bright enough to draw; the other arrays are only meaningful there.
 * @typedef {{
 *   when: number,
 *   observerKey: string,
 *   catalogVersion: number,
 *   tracked: number,
 *   xyz: Float32Array,
 *   size: Float32Array,
 *   color: Float32Array,
 *   drawable: Uint8Array,
 *   trailXyz: Float32Array,
 *   trailColor: Float32Array,
 *   trailCount: number,
 *   positions: import('./satellites.js').SatellitePosition[]
 * }} SatelliteSample
 *
 * @typedef {{tracked: number, source: 'snapshot'|'live', newestEpochMs: number, catalogVersion: number}} SatelliteCatalogSummary
 */

/**
 * @param {import('./satellites.js').SatelliteObserver} observer
 * @returns {string}
 */
export function satelliteObserverKey(observer) {
    return `${observer.latitude.toFixed(4)},${observer.longitude.toFixed(4)}`;
}

/**
 * Solve every satellite in a catalog at one instant.
 * @param {import('./satellites.js').SatelliteElements[]} satellites
 * @param {SatelliteSampleRequest} request
 * @param {number} [catalogVersion]
 * @returns {SatelliteSample}
 */
export function computeSatelliteSample(satellites, { when, observer, radius, trail = true }, catalogVersion = 0) {
    const n = satellites.length;
    const xyz = new Float32Array(n * 3);
    const size = new Float32Array(n);
    const color = new Float32Array(n * 3);
    const drawable = new Uint8Array(n);
    /** @type {import('./satellites.js').SatellitePosition[]} */
    const positions = [];
    let issSlot = -1;

    for (let i = 0; i < n; i++) {
        const position = propagateSatellite(satellites[i], when, observer);
        if (!position || !isSatelliteDrawable(position)) continue;
        drawable[i] = 1;
        positions.push(position);
        if (position.isIss) issSlot = i;
        const vector = equatorialToVector(position.ra, position.dec, radius);
        xyz[i * 3] = vector.x;
        xyz[i * 3 + 1] = vector.y;
        xyz[i * 3 + 2] = vector.z;
        size[i] =
            magnitudeToPointSize(position.magnitude) + (position.isIss ? SATELLITE_SAMPLE_CONFIG.issSizeBoost : 0);
        const [r, g, b] = position.isIss ? ISS_COLOR : SATELLITE_COLOR;
        const brightness = magnitudeToBrightness(position.magnitude);
        color[i * 3] = r * brightness;
        color[i * 3 + 1] = g * brightness;
        color[i * 3 + 2] = b * brightness;
    }
    positions.sort((a, b) => a.magnitude - b.magnitude);

    const { trailSamples } = SATELLITE_SAMPLE_CONFIG;
    const trailXyz = new Float32Array(trailSamples * 3);
    const trailColor = new Float32Array(trailSamples * 3);
    const trailCount =
        trail && issSlot >= 0 ? solveIssTrail(satellites[issSlot], when, observer, radius, trailXyz, trailColor) : 0;

    return {
        when,
        observerKey: satelliteObserverKey(observer),
        catalogVersion,
        tracked: n,
        xyz,
        size,
        color,
        drawable,
        trailXyz,
        trailColor,
        trailCount,
        positions
    };
}

/**
 * The ISS trail is solved, not remembered: each vertex is the ISS's own
 * position a moment earlier in simulated time, so a photo or time-lapse frame
 * draws the same tail and a jump in time cannot leave a streak.
 * @param {import('./satellites.js').SatelliteElements} elements
 * @param {number} when
 * @param {import('./satellites.js').SatelliteObserver} observer
 * @param {number} radius
 * @param {Float32Array} outXyz
 * @param {Float32Array} outColor
 * @returns {number} vertices written
 */
function solveIssTrail(elements, when, observer, radius, outXyz, outColor) {
    const { trailSamples, trailSpanMs, trailHorizonFadeDeg, eclipsedTrailFactor } = SATELLITE_SAMPLE_CONFIG;
    let count = 0;
    for (let k = 0; k < trailSamples; k++) {
        const sample = propagateSatellite(elements, when - (k / (trailSamples - 1)) * trailSpanMs, observer);
        if (!sample) break;
        const vector = equatorialToVector(sample.ra, sample.dec, radius);
        outXyz[count * 3] = vector.x;
        outXyz[count * 3 + 1] = vector.y;
        outXyz[count * 3 + 2] = vector.z;
        const age = 1 - k / (trailSamples - 1);
        const horizon = Math.max(0, Math.min(1, sample.altitudeDeg / trailHorizonFadeDeg));
        const light = sample.sunlit ? 1 : eclipsedTrailFactor;
        const fade = age * age * horizon * light;
        outColor[count * 3] = ISS_COLOR[0] * fade;
        outColor[count * 3 + 1] = ISS_COLOR[1] * fade;
        outColor[count * 3 + 2] = ISS_COLOR[2] * fade;
        count++;
    }
    return count;
}

/**
 * The typed arrays of a sample, for a `postMessage` transfer list.
 * @param {SatelliteSample} sample
 * @returns {ArrayBuffer[]}
 */
export function satelliteSampleTransferables(sample) {
    return [sample.xyz, sample.size, sample.color, sample.drawable, sample.trailXyz, sample.trailColor].map(
        (array) => /** @type {ArrayBuffer} */ (array.buffer)
    );
}

/**
 * Holds one catalog and solves against it. The worker keeps one of these; the
 * inline engine wraps another.
 */
export class SatelliteEphemeris {
    /** @param {import('./satelliteCatalog.js').SatelliteCatalog} [catalog] */
    constructor(catalog) {
        this.catalog = catalog ?? getSnapshotCatalog();
        this.version = 0;
    }

    /** @returns {SatelliteCatalogSummary} */
    summary() {
        return {
            tracked: this.catalog.satellites.length,
            source: this.catalog.source,
            newestEpochMs: this.catalog.newestEpochMs,
            catalogVersion: this.version
        };
    }

    /**
     * @param {import('./satelliteCatalog.js').SatelliteCatalog} catalog
     * @returns {boolean} whether the catalog changed
     */
    setCatalog(catalog) {
        if (!catalog?.satellites?.length) return false;
        this.catalog = catalog;
        this.version++;
        return true;
    }

    /**
     * Lay live Celestrak elements over the snapshot. Never throws.
     * @param {Parameters<typeof loadLiveCatalog>[0]} [options]
     * @returns {Promise<SatelliteCatalogSummary>}
     */
    async refreshLive(options) {
        try {
            const catalog = await loadLiveCatalog(options);
            if (catalog.source === 'live') this.setCatalog(catalog);
        } catch (error) {
            console.warn('Satellite elements refresh failed:', error);
        }
        return this.summary();
    }

    /**
     * @param {SatelliteSampleRequest} request
     * @returns {SatelliteSample}
     */
    solve(request) {
        return computeSatelliteSample(this.catalog.satellites, request, this.version);
    }
}

/** The ISS's NORAD id, re-exported so the drawing layer needs no SGP4 import. */
export const ISS_ID = SATELLITE_CONFIG.issId;

/**
 * A synchronous engine over a catalog, for the inline path and unit tests.
 * @param {import('./satelliteCatalog.js').SatelliteCatalog} [catalog]
 * @returns {import('./ephemeris-client.js').SatelliteEngine}
 */
export function createInlineEngine(catalog) {
    const ephemeris = new SatelliteEphemeris(catalog);
    return {
        inline: true,
        summary: () => ephemeris.summary(),
        solve: (request) => ephemeris.solve(request),
        refreshLive: () => ephemeris.refreshLive(),
        dispose() {}
    };
}
