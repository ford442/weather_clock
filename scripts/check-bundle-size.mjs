import { readFile, readdir, stat } from 'node:fs/promises';
import { posix, resolve } from 'node:path';
import vm from 'node:vm';
import { BUDGETS, checkPwaAssets, formatKb } from './pwa-assets.mjs';

const distDir = resolve('dist');
const manifest = JSON.parse(await readFile(resolve(distDir, '.vite/manifest.json'), 'utf8'));
const manifestEntries = Object.values(manifest);
const entry = manifestEntries.find((chunk) => chunk.isEntry);
const appChunk = manifestEntries.find((chunk) => chunk.name === 'app');

if (!entry?.file || !appChunk?.file) {
    throw new Error('Could not find the entry and app chunks in dist/.vite/manifest.json');
}

const { size } = await stat(resolve(distDir, appChunk.file));
console.log(`Application bundle ${appChunk.file}: ${formatKb(size)} (limit: ${formatKb(BUDGETS.appChunkBytes)})`);

if (size > BUDGETS.appChunkBytes) {
    throw new Error(`Application bundle exceeds the ${formatKb(BUDGETS.appChunkBytes)} limit`);
}

const entryImports = new Set(entry.imports || []);
const webgpuChunkKey = Object.entries(manifest).find(([, chunk]) => chunk.name === 'three-webgpu')?.[0];
if (webgpuChunkKey && entryImports.has(webgpuChunkKey)) {
    throw new Error('The entry bundle statically imports the optional Three.js WebGPU chunk');
}

// The ?offscreen=1 render-worker prototype, the precipitation TSL executor and
// the volumetric cloud passes are opt-in too: none may be part of the boot graph.
for (const name of ['offscreen', 'weather-webgpu', 'clouds-webgpu', 'clouds-webgl']) {
    const key = Object.entries(manifest).find(([, chunk]) => chunk.name === name)?.[0];
    if (key && (entryImports.has(key) || (appChunk.imports || []).includes(key))) {
        throw new Error(`The boot bundle statically imports the optional ${name} chunk`);
    }
}

// The satellite layer (SGP4 + TLE snapshot) is opt-in and must never load at
// boot: neither the entry nor the app chunk may import it statically.
const satellitesChunkKey = Object.entries(manifest).find(([, chunk]) => chunk.name === 'satellites')?.[0];
if (!satellitesChunkKey) {
    throw new Error('Could not find the satellites chunk in dist/.vite/manifest.json');
}
if (entryImports.has(satellitesChunkKey) || (appChunk.imports || []).includes(satellitesChunkKey)) {
    throw new Error('The boot bundle statically imports the optional satellites chunk');
}

// The drawing half of the satellite layer is its own lazy chunk and must not
// drag SGP4 in with it: with a worker, satellite.js only ever loads there.
const layerChunk = manifestEntries.find((chunk) => chunk.name === 'satellite-layer');
if (!layerChunk) {
    throw new Error('Could not find the satellite-layer chunk in dist/.vite/manifest.json');
}
if ((layerChunk.imports || []).includes(satellitesChunkKey)) {
    throw new Error('The satellite drawing layer statically imports the SGP4 satellites chunk');
}

// The ephemeris worker carries the planets, zodiac and SGP4. Vite emits it as
// a standalone asset (not in the manifest), so look for it on disk.
const assets = await readdir(resolve(distDir, 'assets'));
const workerFile = assets.find((file) => /^ephemeris\.worker-[\w-]+\.js$/.test(file));
if (!workerFile) {
    throw new Error('Could not find the ephemeris worker in dist/assets');
}
const workerSource = await readFile(resolve(distDir, 'assets', workerFile), 'utf8');
if (!workerSource.includes('ZARYA')) {
    throw new Error(`The ephemeris worker ${workerFile} does not carry the satellite snapshot`);
}
const workerKb = ((await stat(resolve(distDir, 'assets', workerFile))).size / 1000).toFixed(2);
console.log(`Ephemeris worker ${workerFile}: ${workerKb} kB`);

// #152: JS kernels are the source of truth. The WASM loader lives under bench/
// and is not on any app import path, so no built chunk may carry it.
const appSource = await readFile(resolve(distDir, appChunk.file), 'utf8');
if (/_step_particles|weather-native/.test(appSource)) {
    throw new Error('The boot bundle carries the WASM native loader; it belongs to bench/ only');
}

// ── Boot size and PWA precache (policy: pwa-assets.mjs) ─────────────────────

/** Every file in dist/, as posix paths relative to it, with its size. */
async function listFiles() {
    const files = new Map();
    for (const item of await readdir(distDir, { recursive: true, withFileTypes: true })) {
        if (!item.isFile()) continue;
        const full = resolve(item.parentPath, item.name);
        files.set(full.slice(distDir.length + 1).replaceAll('\\', '/'), (await stat(full)).size);
    }
    return files;
}

/**
 * Run the generated service worker against a recording stand-in for Workbox:
 * what it would precache, and which runtime routes it registers.
 */
async function readServiceWorker() {
    let precache = [];
    const routes = [];
    const recorded = {
        precacheAndRoute: (entries) => (precache = entries.map((entry) => entry.url)),
        registerRoute: (match, handler) => routes.push({ match, handler })
    };
    const workbox = new Proxy(recorded, {
        // Capitalised names are Workbox classes (strategies, plugins); the rest are calls.
        get: (target, key) =>
            target[key] ??
            (/^[A-Z]/.test(String(key))
                ? class {
                      strategy = key;
                  }
                : () => {})
    });
    const scope = { define: (_dependencies, factory) => factory(workbox), addEventListener() {} };
    scope.self = scope;
    vm.runInNewContext(await readFile(resolve(distDir, 'sw.js'), 'utf8'), scope);
    if (!precache.length) throw new Error('dist/sw.js registered no precache entries');

    const isCacheFirst = (path) => {
        const url = new URL(path, 'https://app.invalid/weather-clock/');
        const route = routes.find(({ match }) =>
            typeof match === 'function' ? match({ url }) : (match?.test?.(url.href) ?? false)
        );
        return route?.handler?.strategy === 'CacheFirst';
    };
    return { precache, isCacheFirst };
}

const files = await listFiles();

const staticImports = new Map();
for (const path of files.keys()) {
    if (!path.startsWith('assets/') || !path.endsWith('.js')) continue;
    const source = await readFile(resolve(distDir, path), 'utf8');
    // `from "./x.js"` and `import "./x.js"`, not `import("./x.js")`.
    const specifiers = source.matchAll(/(?:\bfrom|\bimport)\s*["'](\.\.?\/[^"']+\.js)["']/g);
    staticImports.set(path, [...new Set([...specifiers].map(([, to]) => posix.join(posix.dirname(path), to)))]);
}

const html = await readFile(resolve(distDir, 'index.html'), 'utf8');
const bootRoots = [...html.matchAll(/(?:src|href)="[^"]*?(assets\/[^"]+\.(?:js|css))"/g)].map(([, path]) => path);
if (!bootRoots.includes(entry.file)) {
    throw new Error(`Could not find the entry script ${entry.file} in dist/index.html`);
}

const report = checkPwaAssets({ files, bootRoots, staticImports, ...(await readServiceWorker()) });

function printComposition(title, groups) {
    console.log(`\n${title}`);
    const rows = Object.entries(groups).sort(([, a], [, b]) => b.bytes - a.bytes);
    const total = rows.reduce((sum, [, g]) => ({ bytes: sum.bytes + g.bytes, count: sum.count + g.count }), {
        bytes: 0,
        count: 0
    });
    for (const [name, { bytes, count }] of [...rows, ['total', total]]) {
        console.log(`  ${name.padEnd(16)}${formatKb(bytes).padStart(12)}  ${String(count).padStart(3)} files`);
    }
}

printComposition('Build output (dist/)', report.buildComposition);
printComposition('Precache, downloaded at install (dist/sw.js)', report.precacheComposition);
console.log('\nOpt-in assets, cached on first use');
for (const { name, paths, bytes, maxBytes } of report.features) {
    console.log(`  ${name}: ${formatKb(bytes)} (limit: ${formatKb(maxBytes)})`);
    for (const path of paths) console.log(`    ${formatKb(files.get(path)).padStart(10)}  ${path}`);
}
console.log(`\nBoot assets: ${formatKb(report.bootBytes)} (limit: ${formatKb(BUDGETS.bootBytes)})`);
console.log(`Precache:    ${formatKb(report.precacheBytes)} (limit: ${formatKb(BUDGETS.precacheBytes)})`);

if (report.violations.length) {
    throw new Error(`PWA budget check failed:\n  - ${report.violations.join('\n  - ')}`);
}
