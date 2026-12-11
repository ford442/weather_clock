/**
 * The slow sky bodies as one worker-friendly request each: the planets (JPL
 * Keplerian elements, precessed to the date and laid onto the star sphere) and
 * the zodiac placements (Sun, ELP-2000 Moon, planets → signs).
 *
 * Pure: no Three.js, no DOM. The same functions run inside
 * `workers/ephemeris.worker.js` and, when workers are unavailable, inline on
 * the main thread through `ephemeris-client.js`. Results carry typed arrays so
 * the worker can hand them back with a transfer list instead of a copy.
 */
import { equatorialToVector, julianCenturies, precessFromJ2000 } from './celestialCoordinates.js';
import { NAKED_EYE_PLANETS, getPlanetPositions } from './planets.js';
import { getZodiacState } from './zodiac.js';

/**
 * @typedef {{when: number, ids?: string[], radius: number}} PlanetSampleRequest
 * @typedef {{
 *   when: number,
 *   positions: import('./planets.js').PlanetPosition[],
 *   xyz: Float32Array
 * }} PlanetSample
 * @typedef {{when: number, mode?: import('./zodiac.js').ZodiacMode}} ZodiacSampleRequest
 * @typedef {{when: number, state: ReturnType<typeof getZodiacState>}} ZodiacSample
 */

/**
 * Planet positions of date on the star sphere, in the equatorial frame the sky
 * group rotates. `xyz[3i..3i+2]` belongs to `ids[i]`; a planet the ephemeris
 * could not place is left at the origin and has no entry in `positions`.
 * @param {PlanetSampleRequest} request
 * @returns {PlanetSample}
 */
export function computePlanetSample({ when, ids = NAKED_EYE_PLANETS, radius }) {
    const positions = getPlanetPositions(when, ids);
    const centuries = julianCenturies(when);
    const xyz = new Float32Array(ids.length * 3);
    for (let i = 0; i < ids.length; i++) {
        const planet = positions[i];
        if (!planet) continue;
        const { ra, dec } = precessFromJ2000(planet.ra, planet.dec, centuries);
        const vector = equatorialToVector(ra, dec, radius);
        xyz[i * 3] = vector.x;
        xyz[i * 3 + 1] = vector.y;
        xyz[i * 3 + 2] = vector.z;
    }
    return { when, positions, xyz };
}

/**
 * Which sign the Sun, Moon and planets stand in under a convention.
 * @param {ZodiacSampleRequest} request
 * @returns {ZodiacSample}
 */
export function computeZodiacSample({ when, mode = 'tropical' }) {
    return { when, state: getZodiacState(when, { mode }) };
}
