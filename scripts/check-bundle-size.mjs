import { readFile, readdir, stat } from 'node:fs/promises';
import { resolve } from 'node:path';

const MAX_ENTRY_BYTES = 500_000;
const distDir = resolve('dist');
const manifest = JSON.parse(await readFile(resolve(distDir, '.vite/manifest.json'), 'utf8'));
const manifestEntries = Object.values(manifest);
const entry = manifestEntries.find((chunk) => chunk.isEntry);
const appChunk = manifestEntries.find((chunk) => chunk.name === 'app');

if (!entry?.file || !appChunk?.file) {
    throw new Error('Could not find the entry and app chunks in dist/.vite/manifest.json');
}

const { size } = await stat(resolve(distDir, appChunk.file));
const sizeKb = (size / 1000).toFixed(2);
const limitKb = (MAX_ENTRY_BYTES / 1000).toFixed(0);

console.log(`Application bundle ${appChunk.file}: ${sizeKb} kB (limit: ${limitKb} kB)`);

if (size > MAX_ENTRY_BYTES) {
    throw new Error(`Application bundle exceeds the ${limitKb} kB limit`);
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
