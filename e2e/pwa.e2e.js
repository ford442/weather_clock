/**
 * The installed app, from a real production build: what an install downloads,
 * that it boots offline, and that opt-in assets (scripts/pwa-assets.mjs) are
 * fetched on first use and fail gracefully before it.
 *
 * Every other spec runs on the dev server under `?test=1`, which has no service
 * worker, so this one builds and serves its own copy. "Offline" is that server
 * shut down.
 */
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { build, preview } from 'vite';
import config from '../playwright.config.js';

const PORT = 4179;
const BASE = `http://127.0.0.1:${PORT}/weather-clock/`;
const OFFSCREEN = `${BASE}?offscreen=1&forceWebGL=1`;
const BOOT_TIMEOUT = 90_000;

test.use({
    launchOptions: {
        ...config.use.launchOptions,
        // The service worker's fetches bypass page.route(), so cut the outside
        // world off in the browser: no live weather, and nothing to vary.
        args: [
            ...config.use.launchOptions.args,
            '--no-proxy-server',
            '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'
        ]
    }
});

let outDir;
/** @type {Awaited<ReturnType<typeof preview>>|null} */
let server = null;
/** Paths the server was asked for, the service worker's own fetches included. */
let requested = [];

async function goOnline() {
    server = await preview({
        build: { outDir },
        preview: { port: PORT, strictPort: true, host: '127.0.0.1' },
        logLevel: 'warn',
        plugins: [
            {
                name: 'record-requests',
                configurePreviewServer: (s) => {
                    s.middlewares.use((req, _res, next) => {
                        requested.push(req.url);
                        next();
                    });
                }
            }
        ]
    });
}

async function goOffline() {
    await server?.close();
    server = null;
}

test.beforeAll(async () => {
    test.setTimeout(180_000);
    outDir = join(test.info().project.outputDir, 'pwa-dist');
    await build({ build: { outDir, emptyOutDir: true }, logLevel: 'warn' });
});

test.beforeEach(async () => {
    requested = [];
    await goOnline();
});

test.afterEach(goOffline);

const appReady = (page) =>
    expect(page.locator('body')).toHaveAttribute('data-app-ready', 'true', { timeout: BOOT_TIMEOUT });

/** A finished install: the worker is active (precache filled) and in control. */
async function install(page) {
    await page.goto(BASE);
    await appReady(page);
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null, null, { timeout: BOOT_TIMEOUT });
}

/** Every URL in the caches whose name contains `name`. */
const cachedUrls = (page, name) =>
    page.evaluate(async (part) => {
        const names = (await caches.keys()).filter((key) => key.includes(part));
        const requests = await Promise.all(names.map(async (key) => (await caches.open(key)).keys()));
        return requests.flat().map((request) => request.url);
    }, name);

test('installs without the opt-in assets and boots offline', async ({ page }) => {
    test.setTimeout(420_000);
    await install(page);

    const precached = await cachedUrls(page, 'precache');
    for (const chunk of ['app-', 'three-core-', 'three-webgpu-', 'timeline-', 'forecast-', 'ephemeris.worker-']) {
        expect(precached.join('\n')).toContain(`/assets/${chunk}`);
    }
    expect(precached.filter((url) => url.includes('/assets/optional/'))).toEqual([]);
    expect(requested.filter((url) => url.includes('/assets/optional/'))).toEqual([]);

    await goOffline();
    await page.reload();
    await appReady(page);
    await expect(page.locator('#canvas-container canvas')).toBeVisible();

    // Satellites draw from precached code: the layer, and SGP4 in the worker.
    expect(await page.evaluate(() => window.aetherDebug.setSatellites(true))).toBe(true);

    // Without a worker they need the opt-in SGP4 chunk, which was never fetched.
    await page.goto(`${BASE}?worker=0`);
    await appReady(page);
    expect(await page.evaluate(() => window.aetherDebug.setSatellites(true))).toBe(false);

    // The offscreen renderer was never fetched either: the standard one boots.
    await page.goto(OFFSCREEN);
    await expect(page.locator('.toast', { hasText: 'optional renderer could not load' })).toBeVisible();
    await appReady(page);
    await expect(page.locator('body')).not.toHaveAttribute('data-offscreen');
    await expect(page.locator('#canvas-container canvas')).toHaveCount(1);
});

test('caches an opt-in renderer on first use, then runs it offline', async ({ page }) => {
    test.setTimeout(420_000);
    await install(page);

    await page.goto(OFFSCREEN);
    await expect(page.locator('body')).toHaveAttribute('data-offscreen', 'worker', { timeout: BOOT_TIMEOUT });
    await appReady(page);
    await expect
        .poll(async () => (await cachedUrls(page, 'optional-features')).join('\n'))
        .toContain('/assets/optional/render.worker-');

    await goOffline();
    await page.reload();
    await expect(page.locator('body')).toHaveAttribute('data-offscreen', 'worker', { timeout: BOOT_TIMEOUT });
});
