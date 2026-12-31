/**
 * What the service worker precaches, what it fetches on demand, and how big
 * each may be. `vite.config.js` lays the build out from this and
 * `check-bundle-size.mjs` enforces it on the result. Pure: no file or network
 * access, so `src/tests/pwaBudget.test.js` can run it on a made-up build.
 */

/** Opt-in assets are emitted here: never precached, runtime-cached on first use. */
export const OPTIONAL_DIR = 'assets/optional';

/**
 * The exception policy. A script may stay out of the precache only by being
 * claimed here, by chunk name (never by hash), with its own size budget.
 */
export const OPTIONAL_FEATURES = Object.freeze([
    {
        name: 'offscreen renderer (?offscreen=1)',
        // The page half, the render worker, and the chunks only that worker loads.
        chunks: ['offscreen', 'render.worker', 'three.webgpu', 'three.tsl', 'gpu-executor'],
        maxBytes: 1_550_000
    },
    {
        name: 'inline SGP4 (satellites without a worker)',
        chunks: ['satellites'],
        maxBytes: 40_000
    }
]);

export const BUDGETS = Object.freeze({
    /** The application-owned chunk. */
    appChunkBytes: 500_000,
    /** Everything index.html needs before the app can start: scripts and CSS. */
    bootBytes: 1_300_000,
    /** Everything a PWA install downloads. */
    precacheBytes: 2_600_000
});

const MAIN_OPTIONAL_CHUNKS = new Set(['offscreen', 'satellites']);
const ASSET = 'assets/[name]-[hash].js';
const OPTIONAL_ASSET = `${OPTIONAL_DIR}/[name]-[hash].js`;

/** Rollup file naming for the page build. @param {{name: string}} chunk */
export const chunkFileNames = (chunk) => (MAIN_OPTIONAL_CHUNKS.has(chunk.name) ? OPTIONAL_ASSET : ASSET);

/**
 * Rollup file naming for the worker builds. Only the render worker is opt-in,
 * and only it splits into chunks; a default worker that started to would fail
 * the check as unclaimed.
 */
export const workerOutput = Object.freeze({
    entryFileNames: (/** @type {{name: string}} */ chunk) => (chunk.name === 'render.worker' ? OPTIONAL_ASSET : ASSET),
    chunkFileNames: OPTIONAL_ASSET
});

/** The chunk name in `dir/name-hash.ext`. @param {string} path */
export const chunkName = (path) => path.slice(path.lastIndexOf('/') + 1).replace(/-[\w-]{8}\.\w+$/, '');

/** @param {number} bytes */
export const formatKb = (bytes) => `${(bytes / 1000).toFixed(1)} kB`;

/** @param {string} path */
const isOptional = (path) => path.startsWith(`${OPTIONAL_DIR}/`);

/**
 * @param {string} path
 * @param {Set<string>} boot
 */
function categoryOf(path, boot) {
    if (isOptional(path)) return 'optional';
    if (boot.has(path)) return 'boot';
    if (path.startsWith('.vite/')) return 'build metadata';
    if (path === 'sw.js' || /^workbox-[\w-]+\.js$/.test(path)) return 'service worker';
    if (/\.woff2?$/.test(path)) return 'fonts';
    if (/\.worker-[\w-]+\.js$/.test(path)) return 'workers';
    if (path.startsWith('assets/')) return 'on demand';
    return 'shell';
}

/**
 * The files reachable from `roots` through static imports alone.
 * @param {string[]} roots
 * @param {Map<string, string[]>} staticImports
 */
function staticClosure(roots, staticImports) {
    const seen = new Set();
    const queue = [...roots];
    while (queue.length) {
        const path = /** @type {string} */ (queue.pop());
        if (seen.has(path)) continue;
        seen.add(path);
        queue.push(...(staticImports.get(path) ?? []));
    }
    return seen;
}

/**
 * @param {Iterable<string>} paths
 * @param {Map<string, number>} files
 */
const totalBytes = (paths, files) => [...paths].reduce((sum, path) => sum + (files.get(path) ?? 0), 0);

/**
 * @param {Iterable<string>} paths
 * @param {Map<string, number>} files
 * @param {Set<string>} boot
 */
function composition(paths, files, boot) {
    /** @type {Record<string, {bytes: number, count: number}>} */
    const groups = {};
    for (const path of paths) {
        const group = (groups[categoryOf(path, boot)] ??= { bytes: 0, count: 0 });
        group.bytes += files.get(path) ?? 0;
        group.count += 1;
    }
    return groups;
}

/**
 * Check one build against the policy.
 * @param {object} build
 * @param {Map<string, number>} build.files every file in dist/, path → bytes
 * @param {string[]} build.precache paths in the service worker's precache manifest
 * @param {string[]} build.bootRoots scripts and stylesheets index.html references
 * @param {Map<string, string[]>} build.staticImports script → the scripts it imports statically
 * @param {(path: string) => boolean} build.isCacheFirst whether a runtime CacheFirst route serves the path
 */
export function checkPwaAssets({ files, precache, bootRoots, staticImports, isCacheFirst }) {
    /** @type {string[]} */
    const violations = [];
    const precached = new Set(precache);
    const boot = staticClosure(bootRoots, staticImports);

    for (const path of precached) {
        if (!files.has(path)) violations.push(`precache lists ${path}, which the build did not emit`);
        if (isOptional(path)) violations.push(`opt-in asset ${path} is precached`);
    }

    // Offline after install: all that is not opt-in has to be there.
    for (const path of files.keys()) {
        const needed = path === 'index.html' || /^assets\/.*\.(js|css|woff2)$/.test(path);
        if (needed && !isOptional(path) && !precached.has(path)) {
            violations.push(`${path} is not precached, so it is missing offline`);
        }
    }

    for (const [path, imports] of staticImports) {
        if (isOptional(path)) continue;
        for (const target of imports.filter(isOptional)) {
            violations.push(`${path} statically imports the opt-in asset ${target}`);
        }
    }

    const optional = [...files.keys()].filter(isOptional);
    const claimed = new Set(OPTIONAL_FEATURES.flatMap((feature) => feature.chunks));
    for (const path of optional) {
        if (!claimed.has(chunkName(path))) violations.push(`${path} is claimed by no entry in OPTIONAL_FEATURES`);
        if (!isCacheFirst(path)) violations.push(`${path} has no CacheFirst runtime route`);
    }

    const features = OPTIONAL_FEATURES.map((feature) => {
        const paths = optional.filter((path) => feature.chunks.includes(chunkName(path)));
        for (const chunk of feature.chunks) {
            if (!paths.some((path) => chunkName(path) === chunk)) {
                violations.push(`${feature.name}: no "${chunk}" chunk in ${OPTIONAL_DIR}/`);
            }
        }
        const bytes = totalBytes(paths, files);
        if (bytes > feature.maxBytes) {
            violations.push(`${feature.name} is ${formatKb(bytes)}, over ${formatKb(feature.maxBytes)}`);
        }
        return { name: feature.name, paths, bytes, maxBytes: feature.maxBytes };
    });

    const bootBytes = totalBytes(boot, files);
    const precacheBytes = totalBytes(precached, files);
    if (bootBytes > BUDGETS.bootBytes) {
        violations.push(`boot assets are ${formatKb(bootBytes)}, over ${formatKb(BUDGETS.bootBytes)}`);
    }
    if (precacheBytes > BUDGETS.precacheBytes) {
        violations.push(`precache is ${formatKb(precacheBytes)}, over ${formatKb(BUDGETS.precacheBytes)}`);
    }

    return {
        violations,
        bootBytes,
        precacheBytes,
        features,
        buildComposition: composition(files.keys(), files, boot),
        precacheComposition: composition(precached, files, boot)
    };
}
