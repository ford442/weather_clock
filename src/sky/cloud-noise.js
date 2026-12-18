/**
 * The cloud volume's noise, baked once (#194): a tileable 3D Perlin–Worley /
 * Worley-fbm texture for the cloud shapes and a void-and-cluster blue-noise
 * tile for the ray-march jitter.
 *
 * Pure and deterministic (seeded), no Three.js, no DOM: it runs in
 * `workers/cloud-noise.worker.js` in the app and inline in unit tests, and
 * both produce the same bytes.
 *
 * 3D texture layout (RGBA8, `size³`, x fastest):
 * - R: Perlin–Worley — Perlin fbm dilated by Worley fbm (billowy base shapes),
 *   histogram-equalized so coverage maps linearly onto sky fraction
 * - G, B, A: inverted Worley fbm at 4, 8, 16 cells per tile
 * The low frequencies shape the clouds; sampled again at a finer tile, G..A
 * erode their edges.
 */

export const CLOUD_NOISE_CONFIG = Object.freeze({
    size: 64,
    blueNoiseSize: 64,
    seed: 0x5eed194,
    /** Perlin lattice cells per tile for the lowest octave, and its octave count. */
    perlinFrequency: 4,
    perlinOctaves: 4,
    /** Worley cells per tile for G; B and A double it. */
    worleyFrequency: 4,
    /** Void-and-cluster: Gaussian σ (pixels) and the initial pattern's density. */
    blueSigma: 1.5,
    blueInitialDensity: 0.1
});

/**
 * Small seeded PRNG (mulberry32).
 * @param {number} seed
 * @returns {() => number} in [0, 1)
 */
export function seededRandom(seed) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/**
 * Integer hash of a lattice cell (wrapped to the period by the caller).
 * @param {number} x
 * @param {number} y
 * @param {number} z
 * @param {number} seed
 */
function hash3(x, y, z, seed) {
    let h = Math.imul(x, 0x8da6b343) ^ Math.imul(y, 0xd8163841) ^ Math.imul(z, 0xcb1ab31f) ^ seed;
    h = Math.imul(h ^ (h >>> 13), 0x5bd1e995);
    h ^= h >>> 15;
    return h >>> 0;
}

/** @param {number} t */
const fade = (t) => t * t * t * (t * (t * 6 - 15) + 10);

/** 12 edge gradients of a cube (Perlin's improved noise). */
const GRADIENTS = [
    [1, 1, 0],
    [-1, 1, 0],
    [1, -1, 0],
    [-1, -1, 0],
    [1, 0, 1],
    [-1, 0, 1],
    [1, 0, -1],
    [-1, 0, -1],
    [0, 1, 1],
    [0, -1, 1],
    [0, 1, -1],
    [0, -1, -1]
];

/**
 * Tileable gradient noise at `(x, y, z)` in lattice units, period `period`.
 * Returns roughly [-1, 1].
 * @param {number} x
 * @param {number} y
 * @param {number} z
 * @param {number} period
 * @param {number} seed
 */
export function tileablePerlin(x, y, z, period, seed) {
    const x0 = Math.floor(x);
    const y0 = Math.floor(y);
    const z0 = Math.floor(z);
    const fx = x - x0;
    const fy = y - y0;
    const fz = z - z0;
    const u = fade(fx);
    const v = fade(fy);
    const w = fade(fz);
    /**
     * @param {number} ix
     * @param {number} iy
     * @param {number} iz
     * @param {number} dx
     * @param {number} dy
     * @param {number} dz
     */
    const corner = (ix, iy, iz, dx, dy, dz) => {
        const wx = ((ix % period) + period) % period;
        const wy = ((iy % period) + period) % period;
        const wz = ((iz % period) + period) % period;
        const g = GRADIENTS[hash3(wx, wy, wz, seed) % 12];
        return g[0] * dx + g[1] * dy + g[2] * dz;
    };
    const lerp = (/** @type {number} */ a, /** @type {number} */ b, /** @type {number} */ t) => a + (b - a) * t;
    const x00 = lerp(corner(x0, y0, z0, fx, fy, fz), corner(x0 + 1, y0, z0, fx - 1, fy, fz), u);
    const x10 = lerp(corner(x0, y0 + 1, z0, fx, fy - 1, fz), corner(x0 + 1, y0 + 1, z0, fx - 1, fy - 1, fz), u);
    const x01 = lerp(corner(x0, y0, z0 + 1, fx, fy, fz - 1), corner(x0 + 1, y0, z0 + 1, fx - 1, fy, fz - 1), u);
    const x11 = lerp(
        corner(x0, y0 + 1, z0 + 1, fx, fy - 1, fz - 1),
        corner(x0 + 1, y0 + 1, z0 + 1, fx - 1, fy - 1, fz - 1),
        u
    );
    return lerp(lerp(x00, x10, v), lerp(x01, x11, v), w);
}

/**
 * One feature point per cell of a `cells³` grid, in cell-local [0, 1)³.
 * @param {number} cells
 * @param {number} seed
 * @returns {Float32Array}
 */
function worleyFeatures(cells, seed) {
    const random = seededRandom(seed);
    const points = new Float32Array(cells * cells * cells * 3);
    for (let i = 0; i < points.length; i++) points[i] = random();
    return points;
}

/**
 * Tileable Worley F1 (distance to the nearest feature point, in cell units,
 * clamped to 1) at a point given in [0, 1)³ texture space.
 * @param {number} x
 * @param {number} y
 * @param {number} z
 * @param {number} cells
 * @param {Float32Array} features
 */
export function tileableWorley(x, y, z, cells, features) {
    const px = x * cells;
    const py = y * cells;
    const pz = z * cells;
    const cx = Math.floor(px);
    const cy = Math.floor(py);
    const cz = Math.floor(pz);
    let best = 9;
    for (let oz = -1; oz <= 1; oz++) {
        for (let oy = -1; oy <= 1; oy++) {
            for (let ox = -1; ox <= 1; ox++) {
                const nx = cx + ox;
                const ny = cy + oy;
                const nz = cz + oz;
                const wx = ((nx % cells) + cells) % cells;
                const wy = ((ny % cells) + cells) % cells;
                const wz = ((nz % cells) + cells) % cells;
                const f = (wx + wy * cells + wz * cells * cells) * 3;
                const dx = nx + features[f] - px;
                const dy = ny + features[f + 1] - py;
                const dz = nz + features[f + 2] - pz;
                const d = dx * dx + dy * dy + dz * dz;
                if (d < best) best = d;
            }
        }
    }
    return Math.min(1, Math.sqrt(best));
}

/**
 * Bake the RGBA8 cloud noise volume.
 * @param {{size?: number, seed?: number}} [options]
 * @returns {Uint8Array} `size³ × 4` bytes, x fastest
 */
export function generateCloudNoise(options = {}) {
    const c = CLOUD_NOISE_CONFIG;
    const size = options.size ?? c.size;
    const seed = options.seed ?? c.seed;
    // Worley octaves 4..64 cells (capped at the voxel resolution).
    /** @type {Map<number, Float32Array>} */
    const features = new Map();
    /** @param {number} cells */
    const worley = (cells) => {
        const n = Math.min(cells, size);
        if (!features.has(n)) features.set(n, worleyFeatures(n, seed + n * 7919));
        return n;
    };
    const f0 = worley(c.worleyFrequency);
    const f1 = worley(c.worleyFrequency * 2);
    const f2 = worley(c.worleyFrequency * 4);
    const f3 = worley(c.worleyFrequency * 8);
    const f4 = worley(c.worleyFrequency * 16);
    const out = new Uint8Array(size * size * size * 4);
    const perlinWorley = new Float32Array(size * size * size);
    const inv = 1 / size;
    let o = 0;
    for (let z = 0; z < size; z++) {
        for (let y = 0; y < size; y++) {
            for (let x = 0; x < size; x++) {
                const u = (x + 0.5) * inv;
                const v = (y + 0.5) * inv;
                const w = (z + 0.5) * inv;
                const w0 = 1 - tileableWorley(u, v, w, f0, /** @type {Float32Array} */ (features.get(f0)));
                const w1 = 1 - tileableWorley(u, v, w, f1, /** @type {Float32Array} */ (features.get(f1)));
                const w2 = 1 - tileableWorley(u, v, w, f2, /** @type {Float32Array} */ (features.get(f2)));
                const w3 = 1 - tileableWorley(u, v, w, f3, /** @type {Float32Array} */ (features.get(f3)));
                const w4 = 1 - tileableWorley(u, v, w, f4, /** @type {Float32Array} */ (features.get(f4)));
                const g = w0 * 0.625 + w1 * 0.25 + w2 * 0.125;
                const b = w1 * 0.625 + w2 * 0.25 + w3 * 0.125;
                const a = w2 * 0.625 + w3 * 0.25 + w4 * 0.125;

                let perlin = 0;
                let amplitude = 1;
                let norm = 0;
                for (let octave = 0; octave < c.perlinOctaves; octave++) {
                    const period = c.perlinFrequency << octave;
                    perlin += amplitude * tileablePerlin(u * period, v * period, w * period, period, seed + octave);
                    norm += amplitude;
                    amplitude *= 0.5;
                }
                const p01 = Math.min(1, Math.max(0, (perlin / norm) * 0.75 + 0.5));
                // Perlin–Worley: remap(perlin, 0, 1, worley, 1) — Perlin dilated by Worley.
                const r = g + p01 * (1 - g);

                perlinWorley[o >> 2] = r;
                o++;
                out[o++] = Math.round(g * 255);
                out[o++] = Math.round(b * 255);
                out[o++] = Math.round(a * 255);
            }
        }
    }
    equalizeInto(perlinWorley, out, 0, 4);
    return out;
}

/**
 * Write `values` into byte channel `channel` of `out` by rank, so the channel
 * is uniformly distributed over 0..255: a layer's coverage fraction then
 * covers about that fraction of the sky, whatever the noise's own histogram.
 * @param {Float32Array} values
 * @param {Uint8Array} out
 * @param {number} channel
 * @param {number} stride
 */
function equalizeInto(values, out, channel, stride) {
    const order = new Uint32Array(values.length);
    for (let i = 0; i < order.length; i++) order[i] = i;
    order.sort((a, b) => values[a] - values[b]);
    const scale = 255 / Math.max(1, values.length - 1);
    for (let rank = 0; rank < order.length; rank++) out[order[rank] * stride + channel] = Math.round(rank * scale);
}

/**
 * Void-and-cluster blue noise (Ulichney 1993) on a toroidal `size²` tile:
 * every rank 0..size²−1 appears once, and each rank's pixels are as far from
 * each other as the tile allows, so a per-pixel offset jitters without the
 * clumps white noise leaves.
 * @param {{size?: number, seed?: number, sigma?: number}} [options]
 * @returns {Uint8Array} `size²` bytes, rank scaled to 0..255
 */
export function generateBlueNoise(options = {}) {
    const c = CLOUD_NOISE_CONFIG;
    const size = options.size ?? c.blueNoiseSize;
    const sigma = options.sigma ?? c.blueSigma;
    const random = seededRandom((options.seed ?? c.seed) ^ 0xb1e);
    const n = size * size;

    // Gaussian of the wrapped offset, one entry per (dx, dy).
    const kernel = new Float64Array(n);
    for (let dy = 0; dy < size; dy++) {
        for (let dx = 0; dx < size; dx++) {
            const wx = Math.min(dx, size - dx);
            const wy = Math.min(dy, size - dy);
            kernel[dx + dy * size] = Math.exp(-(wx * wx + wy * wy) / (2 * sigma * sigma));
        }
    }
    const energy = new Float64Array(n);
    const bits = new Uint8Array(n);
    /** @param {number} p @param {number} sign */
    const splat = (p, sign) => {
        const px = p % size;
        const py = (p / size) | 0;
        for (let y = 0; y < size; y++) {
            const ky = (((y - py) % size) + size) % size;
            for (let x = 0; x < size; x++) {
                const kx = (((x - px) % size) + size) % size;
                energy[x + y * size] += sign * kernel[kx + ky * size];
            }
        }
    };
    /** @param {number} want 1 → tightest cluster (max energy among 1s), 0 → largest void (min among 0s) */
    const extreme = (want) => {
        let best = -1;
        let bestEnergy = want ? -Infinity : Infinity;
        for (let p = 0; p < n; p++) {
            if (bits[p] !== want) continue;
            const e = energy[p];
            if (want ? e > bestEnergy : e < bestEnergy) {
                bestEnergy = e;
                best = p;
            }
        }
        return best;
    };

    // Initial binary pattern, then relax it until removing the tightest
    // cluster and refilling the largest void lands on the same pixel.
    const initial = Math.max(1, Math.round(n * c.blueInitialDensity));
    let placed = 0;
    while (placed < initial) {
        const p = Math.floor(random() * n);
        if (bits[p]) continue;
        bits[p] = 1;
        splat(p, 1);
        placed++;
    }
    for (let guard = 0; guard < n; guard++) {
        const cluster = extreme(1);
        bits[cluster] = 0;
        splat(cluster, -1);
        const voidPixel = extreme(0);
        bits[voidPixel] = 1;
        splat(voidPixel, 1);
        if (voidPixel === cluster) break;
    }

    const ranks = new Int32Array(n).fill(-1);
    const prototype = bits.slice();
    const prototypeEnergy = energy.slice();
    // Phase 1: rank the prototype's points by removing the tightest cluster.
    for (let rank = initial - 1; rank >= 0; rank--) {
        const cluster = extreme(1);
        bits[cluster] = 0;
        splat(cluster, -1);
        ranks[cluster] = rank;
    }
    // Phase 2/3: from the prototype, fill the largest void until the tile is full.
    bits.set(prototype);
    energy.set(prototypeEnergy);
    for (let rank = initial; rank < n; rank++) {
        const voidPixel = extreme(0);
        bits[voidPixel] = 1;
        splat(voidPixel, 1);
        ranks[voidPixel] = rank;
    }

    const out = new Uint8Array(n);
    for (let p = 0; p < n; p++) out[p] = Math.floor((ranks[p] * 256) / n);
    return out;
}

/**
 * @typedef {Object} CloudNoiseResult
 * @property {Uint8Array} noise  RGBA8 volume
 * @property {number} size
 * @property {Uint8Array} blueNoise  R8 tile
 * @property {number} blueNoiseSize
 * @property {number} ms  Time spent baking
 */

/**
 * Bake both textures.
 * @param {{size?: number, blueNoiseSize?: number, seed?: number}} [options]
 * @returns {CloudNoiseResult}
 */
export function bakeCloudNoise(options = {}) {
    const started = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const size = options.size ?? CLOUD_NOISE_CONFIG.size;
    const blueNoiseSize = options.blueNoiseSize ?? CLOUD_NOISE_CONFIG.blueNoiseSize;
    const noise = generateCloudNoise({ size, seed: options.seed });
    const blueNoise = generateBlueNoise({ size: blueNoiseSize, seed: options.seed });
    const ended = typeof performance !== 'undefined' ? performance.now() : Date.now();
    return { noise, size, blueNoise, blueNoiseSize, ms: ended - started };
}
