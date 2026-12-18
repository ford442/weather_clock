import { describe, it, expect } from 'vitest';
import {
    generateBlueNoise,
    generateCloudNoise,
    seededRandom,
    tileablePerlin,
    tileableWorley
} from '../sky/cloud-noise.js';
import { clearCloudNoiseCache, requestCloudNoise, shouldUseCloudNoiseWorker } from '../sky/cloud-noise-client.js';

const SIZE = 16;

describe('cloud noise volume', () => {
    const noise = generateCloudNoise({ size: SIZE, seed: 7 });
    /** @param {number} x @param {number} y @param {number} z @param {number} c */
    const at = (x, y, z, c) =>
        noise[((((z + SIZE) % SIZE) * SIZE + ((y + SIZE) % SIZE)) * SIZE + ((x + SIZE) % SIZE)) * 4 + c];

    it('is RGBA8 of size³ and deterministic per seed', () => {
        expect(noise.length).toBe(SIZE ** 3 * 4);
        expect(generateCloudNoise({ size: SIZE, seed: 7 })).toEqual(noise);
        expect(generateCloudNoise({ size: SIZE, seed: 8 })).not.toEqual(noise);
    });

    it('equalizes the Perlin–Worley channel so coverage maps onto sky fraction', () => {
        let above = 0;
        for (let i = 0; i < noise.length; i += 4) if (noise[i] >= 128) above++;
        expect(above / SIZE ** 3).toBeCloseTo(0.5, 1);
        let min = 255;
        let max = 0;
        for (let i = 0; i < noise.length; i += 4) {
            min = Math.min(min, noise[i]);
            max = Math.max(max, noise[i]);
        }
        expect(min).toBe(0);
        expect(max).toBe(255);
    });

    it('tiles: the seam differs no more than neighbouring voxels inside the tile do', () => {
        let seam = 0;
        let interior = 0;
        for (let z = 0; z < SIZE; z++) {
            for (let y = 0; y < SIZE; y++) {
                for (let c = 1; c < 4; c++) {
                    seam += Math.abs(at(SIZE - 1, y, z, c) - at(0, y, z, c));
                    interior += Math.abs(at(SIZE / 2 - 1, y, z, c) - at(SIZE / 2, y, z, c));
                }
            }
        }
        expect(seam).toBeLessThan(interior * 1.6);
    });

    it('perlin and worley primitives wrap at their period', () => {
        expect(tileablePerlin(0.3, 1.7, 2.2, 4, 1)).toBeCloseTo(tileablePerlin(4.3, 1.7, 6.2, 4, 1), 12);
        const random = seededRandom(3);
        const features = new Float32Array(4 * 4 * 4 * 3).map(() => random());
        expect(tileableWorley(0.01, 0.5, 0.5, 4, features)).toBeCloseTo(tileableWorley(1.01, 0.5, 0.5, 4, features), 6);
    });
});

describe('blue noise', () => {
    const size = 16;
    const tile = generateBlueNoise({ size, seed: 5 });

    it('holds every rank once (flat histogram)', () => {
        const counts = new Array(size * size).fill(0);
        const ranks = Array.from(tile, (v) => Math.round((v * size * size) / 256));
        for (const r of ranks) counts[r]++;
        expect(counts.every((c) => c === 1)).toBe(true);
    });

    it('spreads the lowest ranks apart more than white noise would', () => {
        // The darkest 10 % of pixels: nearest-neighbour distance on the torus.
        const n = size * size;
        const picks = [];
        for (let p = 0; p < n; p++) if (tile[p] < 26) picks.push([p % size, Math.floor(p / size)]);
        let minDist = Infinity;
        for (let i = 0; i < picks.length; i++) {
            for (let j = i + 1; j < picks.length; j++) {
                const dx = Math.min(Math.abs(picks[i][0] - picks[j][0]), size - Math.abs(picks[i][0] - picks[j][0]));
                const dy = Math.min(Math.abs(picks[i][1] - picks[j][1]), size - Math.abs(picks[i][1] - picks[j][1]));
                minDist = Math.min(minDist, Math.hypot(dx, dy));
            }
        }
        expect(minDist).toBeGreaterThanOrEqual(2);
    });
});

describe('noise client', () => {
    it('bakes inline without a Worker and shares one bake per request', async () => {
        clearCloudNoiseCache();
        expect(shouldUseCloudNoiseWorker()).toBe(false);
        const first = requestCloudNoise({ size: 8, blueNoiseSize: 8 });
        const second = requestCloudNoise({ size: 8, blueNoiseSize: 8 });
        expect(second).toBe(first);
        const result = await first;
        expect(result.mode).toBe('inline');
        expect(result.noise.length).toBe(8 ** 3 * 4);
        expect(result.blueNoise.length).toBe(64);
    });
});
