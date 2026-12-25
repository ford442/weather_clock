import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import {
    launchApp,
    mockExternalAPIs,
    mockHealthData,
    mockSearchResult,
    searchForLocation,
    buildForecastDays
} from './helpers.js';

/**
 * Functional e2e specs — cheap behavior checks beyond screenshots.
 * All specs run hermetically: external APIs are routed to fixtures.
 */
test.describe('functional', () => {
    test.beforeEach(async ({ page }) => {
        await mockExternalAPIs(page);
    });

    test('toolbar icon buttons have accessible names', async ({ page }) => {
        await launchApp(page);
        const results = await new AxeBuilder({ page }).withRules(['button-name']).analyze();
        expect(results.violations).toEqual([]);

        await expect(page.locator('#search-btn')).toHaveAttribute('aria-label', 'Search location');
        await expect(page.locator('#mode-toggle')).toHaveAttribute('aria-label', 'Switch to timeline view');
    });

    test('T key cycles modes and updates ?mode=', async ({ page }) => {
        await launchApp(page);

        // Seed a daily forecast so entering forecast mode has data to render.
        await page.evaluate((days) => {
            window.aetherDebug.getWeatherData().dailyForecast = days;
        }, buildForecastDays());

        const modeToggle = page.locator('#mode-toggle');
        await expect(modeToggle).toHaveAttribute('title', 'Switch to Timeline View (T)');

        await page.keyboard.press('t');
        await expect(page).toHaveURL(/[?&]mode=timeline/);
        await expect(page.locator('#timeline-ui-container')).toHaveClass(/visible/);
        await expect(modeToggle).toHaveAttribute('title', 'Switch to 10-Day Forecast (T)');

        await page.keyboard.press('t');
        await expect(page).toHaveURL(/[?&]mode=forecast/);
        await expect(modeToggle).toHaveAttribute('title', 'Switch to Clock View (T)');

        await page.keyboard.press('t');
        await expect(page).not.toHaveURL(/[?&]mode=/);
        await expect(modeToggle).toHaveAttribute('title', 'Switch to Timeline View (T)');

        // The on-screen button follows the same cycle (ModeShell click, not index.html).
        await modeToggle.click();
        await expect(page).toHaveURL(/[?&]mode=timeline/);
    });

    test('advanced tabs and drawer grip work without the classic index.html script', async ({ page }) => {
        await launchApp(page);

        const api = await page.evaluate(() => ({
            hasValidateAll: typeof window.aetherDebug?.validateAll,
            stubGone: typeof window.DOMBindingValidator === 'undefined' && typeof window.ZIndexManager === 'undefined'
        }));
        expect(api.hasValidateAll).toBe('function');
        expect(api.stubGone).toBe(true);

        await page.locator('#panel-advanced .drawer-handle-grip').click();
        await expect(page.locator('#panel-advanced')).toHaveClass(/expanded/);

        await page.locator('#panel-advanced .tab-btn[data-tab="health"]').click();
        await expect(page.locator('#tab-health')).toHaveClass(/active/);
        await expect(page.locator('#tab-history')).not.toHaveClass(/active/);

        await page.evaluate(() => window.aetherDebug.toggleDrawer('left'));
        await expect(page.locator('#panel-left')).toHaveClass(/expanded/);
    });

    test('?forceWebGL=1 pins the renderer to the WebGL particle path', async ({ page }) => {
        await launchApp(page, { query: 'forceWebGL=1' });

        // CI runs SwiftShader (WebGL only), so this guards the flag's plumbing rather
        // than the backend switch itself — on WebGPU-capable hardware it also proves
        // the fallback is reachable for side-by-side comparison.
        const particles = await page.evaluate(() => window.aetherDebug.getPerformanceMetrics().particles);
        expect(particles.backend).toBe('cpu');
    });

    test('unit toggle persists across reload', async ({ page }) => {
        await launchApp(page);

        const toggle = page.locator('#unit-toggle');
        const initialUnit = await toggle.getAttribute('data-unit');
        const expectedUnit = initialUnit === 'metric' ? 'imperial' : 'metric';

        await toggle.click();
        await expect(toggle).toHaveAttribute('data-unit', expectedUnit);
        await expect.poll(() => page.evaluate((k) => localStorage.getItem(k), 'weatherclock_unit')).toBe(expectedUnit);

        await page.reload();
        await page.waitForFunction(() => Boolean(window.aetherDebug), null, { timeout: 90_000 });
        await expect(toggle).toHaveAttribute('data-unit', expectedUnit);
    });

    test('search flow selects mocked Nominatim result', async ({ page }) => {
        await launchApp(page);

        await page.locator('#search-btn').click(); // Expands the search container
        const input = page.locator('#location-search');
        await input.fill('London');
        await input.press('Enter');

        await expect(page.locator('#location')).toHaveText('London', { timeout: 30_000 });
        const stored = await page.evaluate(() => ({
            lat: localStorage.getItem('weatherclock_lat'),
            lon: localStorage.getItem('weatherclock_lon'),
            location: localStorage.getItem('weatherclock_location')
        }));
        expect(stored.lat).toBe('51.5074');
        expect(stored.lon).toBe('-0.1278');
        expect(stored.location).toBe('London');
    });

    test('search with no results shows error toast', async ({ page }) => {
        await page.unroute('https://nominatim.openstreetmap.org/search*');
        await page.route('https://nominatim.openstreetmap.org/search*', (route) =>
            route.fulfill({ contentType: 'application/json', body: '[]' })
        );
        await launchApp(page);

        await page.locator('#search-btn').click();
        const input = page.locator('#location-search');
        await input.fill('Nowheresville');
        await input.press('Enter');

        await expect(page.locator('.toast-error, #toast-container .toast').first()).toBeVisible({
            timeout: 15_000
        });
    });

    test('quality preference persists across reload', async ({ page }) => {
        // Note: there is no quality-selector UI in the DOM; quality persists via
        // localStorage (weatherclock_quality) and is reflected in the stats badge.
        await page.addInitScript(() => localStorage.setItem('weatherclock_quality', 'low'));
        await launchApp(page);

        await expect(page.locator('#quality-stats-badge')).toHaveText('TIER: LOW');

        // The badge becomes visible together with the FPS stats on backtick.
        await page.keyboard.press('`');
        await expect(page.locator('#quality-stats-badge')).toBeVisible();
    });

    test('health drawer and chips render mocked AQI / UV / pollen', async ({ page }) => {
        await mockHealthData(page, { current: { uv_index: 9 } });
        await mockSearchResult(page, {
            displayName: 'New York, United States',
            lat: '40.7128',
            lon: '-74.006',
            countryCode: 'us'
        });
        await launchApp(page);
        // Searching re-runs the weather + air-quality load for the selected place.
        await searchForLocation(page, 'New York');
        await expect(page.locator('#location')).toHaveText('New York', { timeout: 30_000 });

        // Chips: a US location leads with the US index.
        const aqiChip = page.locator('#current-aqi');
        await expect(aqiChip).toBeVisible({ timeout: 30_000 });
        await expect(aqiChip).toHaveText('AQI 82');
        await expect(aqiChip).toHaveAttribute('title', 'US AQI: Moderate');

        const pollenChip = page.locator('#current-pollen');
        await expect(pollenChip).toBeVisible();
        await expect(pollenChip).toHaveText('Pollen: High');

        await expect(page.locator('#current-uv')).toHaveText('UV 9');

        // Health tab of the advanced drawer.
        await page.locator('#panel-advanced .tab-btn[data-tab="health"]').click();
        await expect(page.locator('#tab-health')).toHaveClass(/active/);

        await expect(page.locator('#health-uv-value')).toHaveText('9');
        await expect(page.locator('#health-uv-label')).toContainText('Very High');

        await expect(page.locator('#health-aqi-us-value')).toHaveText('82');
        await expect(page.locator('#health-aqi-us-label')).toHaveText('Moderate');
        await expect(page.locator('#health-aqi-eu-value')).toHaveText('38');
        await expect(page.locator('#health-aqi-eu-label')).toHaveText('Fair');
        await expect(page.locator('#health-aqi-us')).toHaveClass(/primary-scale/);
        await expect(page.locator('#health-aqi-eu')).not.toHaveClass(/primary-scale/);

        await expect(page.locator('#health-pm25')).toContainText('12.3');
        await expect(page.locator('#health-pm10')).toContainText('24.5');
        await expect(page.locator('#health-ozone')).toContainText('68');

        const rows = page.locator('#health-pollen-list .pollen-row');
        await expect(rows).toHaveCount(3);
        await expect(rows.filter({ hasText: 'Grass' }).locator('.pollen-row-value')).toHaveText('High');

        // The pollen motes fade in for the high grass-pollen reading (55 grains/m³).
        await expect
            .poll(
                () =>
                    page.evaluate(() => {
                        const pollen = window.aetherDebug.weatherEffects.currPollen;
                        return pollen ? pollen.mesh.visible && pollen.mesh.material.opacity : null;
                    }),
                { timeout: 20_000 }
            )
            .toBeTruthy();
    });

    test('European AQI leads outside US-scale countries', async ({ page }) => {
        await mockHealthData(page);
        await launchApp(page);

        // The default Nominatim fixture is London (country_code "gb").
        await searchForLocation(page, 'London');
        await expect(page.locator('#location')).toHaveText('London', { timeout: 30_000 });

        await expect(page.locator('#current-aqi')).toHaveText('EU AQI 38', { timeout: 30_000 });
        await expect(page.locator('#current-aqi')).toHaveAttribute('title', 'European AQI: Fair');

        await page.locator('#panel-advanced .tab-btn[data-tab="health"]').click();
        await expect(page.locator('#health-aqi-eu')).toHaveClass(/primary-scale/);
        await expect(page.locator('#health-aqi-us')).not.toHaveClass(/primary-scale/);
    });
});

/**
 * Open-Meteo goes down. Registered after mockExternalAPIs, so it takes
 * precedence; a 400 is not retryable, which keeps the spec fast.
 * @returns {{restore: () => Promise<void>}}
 */
async function failOpenMeteo(page) {
    const handler = (route) => route.fulfill({ status: 400, body: 'unavailable' });
    await page.route(/open-meteo\.com/, handler);
    return { restore: () => page.unroute(/open-meteo\.com/, handler) };
}

test.describe('weather failure handling', () => {
    test.beforeEach(async ({ page }) => {
        await mockExternalAPIs(page);
    });

    test('a failed load shows one error state, disables the detail tabs, and Retry recovers', async ({ page }) => {
        const outage = await failOpenMeteo(page);
        await launchApp(page);

        const notice = page.locator('#weather-notice');
        await expect(notice).toBeVisible();
        await expect(page.locator('#weather-notice-text')).toHaveText('Could not load weather data.');
        await expect(page.locator('#weather-notice-retry')).toBeVisible();

        // One indicator, now an error: neither a "Loading…" header nor a spinner left behind.
        await expect(page.locator('#current-description')).toHaveText('Weather data unavailable');
        await expect(page.locator('#location')).not.toHaveText(/loading/i);
        await expect(page.locator('body')).toHaveAttribute('data-weather-state', 'error');

        // Nothing to look at yet, so the tabs say so rather than opening onto `--`.
        for (const tab of ['history', 'accuracy', 'nearby', 'health']) {
            const button = page.locator(`#panel-advanced .tab-btn[data-tab="${tab}"]`);
            await expect(button).toBeDisabled();
            await expect(button).toHaveAttribute('aria-disabled', 'true');
        }
        await page.locator('#panel-advanced .tab-btn[data-tab="health"]').click({ force: true });
        await expect(page.locator('#panel-advanced')).toHaveClass(/no-data/);
        await expect(page.locator('#panel-advanced .tab-btn.active')).toHaveAttribute('data-tab', 'history');

        await outage.restore();
        await page.locator('#weather-notice-retry').click();

        await expect(notice).toBeHidden({ timeout: 30_000 });
        await expect(page.locator('body')).toHaveAttribute('data-weather-state', 'ready');
        // Each tab opens with its own data: nearby and health do; accuracy has none in the fixtures.
        await expect(page.locator('#panel-advanced .tab-btn[data-tab="nearby"]')).toBeEnabled();
        await expect(page.locator('#panel-advanced .tab-btn[data-tab="health"]')).toBeEnabled({ timeout: 30_000 });
        await expect(page.locator('#panel-advanced .tab-btn[data-tab="accuracy"]')).toBeDisabled();
        await expect(page.locator('#panel-advanced')).not.toHaveClass(/no-data/);
    });

    test('a failed update keeps the last good weather on screen, labelled, with Retry', async ({ page }) => {
        await launchApp(page); // loads fine, so a last-known-good snapshot is stored
        await expect(page.locator('body')).toHaveAttribute('data-weather-state', 'ready');
        const placeName = await page.locator('#location').textContent();

        const outage = await failOpenMeteo(page);
        await searchForLocation(page, 'London'); // a place that has never loaded

        // The snapshot of the previous place is shown, and the banner says whose it is and when.
        const text = page.locator('#weather-notice-text');
        await expect(text).toHaveText(/^Showing cached data for .+ from .+\. Live update failed\.$/, {
            timeout: 30_000
        });
        await expect(text).toContainText(placeName.trim());
        await expect(page.locator('#location')).toHaveText(placeName);
        await expect(page.locator('body')).toHaveAttribute('data-weather-state', 'stale');
        await expect(page.locator('#weather-notice-retry')).toBeVisible();

        await outage.restore();
        await page.locator('#weather-notice-retry').click();

        await expect(page.locator('#weather-notice')).toBeHidden({ timeout: 30_000 });
        await expect(page.locator('#location')).toHaveText('London');
    });

    test('a timeline that cannot load stays on the clock with a toast and no uncaught error', async ({ page }) => {
        const pageErrors = [];
        page.on('pageerror', (error) => pageErrors.push(error.message));
        await launchApp(page);

        const outage = await failOpenMeteo(page);
        await page.keyboard.press('t');

        await expect(page.locator('#toast-container .toast-error', { hasText: /timeline/i })).toBeVisible({
            timeout: 30_000
        });
        await expect
            .poll(() => page.evaluate(() => window.modeController.isTransitioning), { timeout: 30_000 })
            .toBe(false);
        expect(await page.evaluate(() => window.modeController.currentMode)).toBe('clock');
        await expect(page).not.toHaveURL(/[?&]mode=/);
        await expect(page.locator('#panel-left')).not.toHaveClass(/hidden/);
        expect(pageErrors).toEqual([]);

        // The failed attempt left nothing behind that would open the timeline empty.
        await outage.restore();
        await page.keyboard.press('t');
        await expect(page).toHaveURL(/[?&]mode=timeline/, { timeout: 30_000 });
        await expect(page.locator('#timeline-ui-container')).toHaveClass(/visible/, { timeout: 30_000 });
    });

    test('a weather request that fails outside any handled path becomes a toast, not an uncaught error', async ({
        page
    }) => {
        const pageErrors = [];
        page.on('pageerror', (error) => pageErrors.push(error.message));
        await launchApp(page);
        await failOpenMeteo(page);

        // A real WeatherServiceError rejection that nothing awaits or catches.
        await page.evaluate(() => {
            window.modeController.weatherService.getDailyForecast(1, 2, 3);
        });

        await expect(page.locator('#toast-container .toast-error')).toContainText(/weather/i, { timeout: 15_000 });
        expect(pageErrors).toEqual([]);
    });
});

test.describe('aurora', () => {
    test.beforeEach(async ({ page }) => {
        await mockExternalAPIs(page);
    });

    test('boots with the Kp endpoint offline and draws no curtain', async ({ page }) => {
        let kpRequests = 0;
        await page.route('https://services.swpc.noaa.gov/**', (route) => {
            kpRequests++;
            return route.abort('internetdisconnected');
        });
        await launchApp(page, { query: 'aurora=live' });

        await expect(page.locator('body')).toHaveAttribute('data-weather-state', 'ready');
        expect(kpRequests).toBeGreaterThan(0);
        const state = await page.evaluate(() => window.aetherDebug.getAuroraState());
        expect(state).toMatchObject({ built: false, visible: false, opacity: 0, source: null });
    });

    test('setDebugAurora forces a curtain on a clear night', async ({ page }) => {
        await launchApp(page);
        await page.evaluate(() => {
            window.setDebugTime(0);
            window.setDebugWeather(0);
            window.setDebugAurora(9);
        });
        await expect
            .poll(() => page.evaluate(() => window.aetherDebug.getAuroraState()), { timeout: 15_000 })
            .toMatchObject({ source: 'debug', built: true, visible: true });
        const drawn = await page.evaluate(() => {
            const mesh = window.aetherDebug.scene.getObjectByName('aurora');
            return {
                inScene: Boolean(mesh),
                visible: mesh?.visible,
                backend: window.aetherDebug.getAuroraState().backend
            };
        });
        expect(drawn).toEqual({ inScene: true, visible: true, backend: expect.stringMatching(/^web(gl|gpu)$/) });

        await page.evaluate(() => window.setDebugAurora(null));
        await expect.poll(() => page.evaluate(() => window.aetherDebug.getAuroraState().visible)).toBe(false);
    });
});

test.describe('ephemeris worker', () => {
    test.beforeEach(async ({ page }) => {
        await mockExternalAPIs(page);
    });

    test('&worker=1 solves planets and satellites off the main thread', async ({ page }) => {
        const errors = [];
        page.on('pageerror', (error) => errors.push(error.message));
        await launchApp(page, { query: 'worker=1' });

        await page.evaluate(async () => {
            window.setDebugTime(0);
            window.setDebugWeather(0);
            await window.aetherDebug.setSatellites(true);
        });

        await expect
            .poll(() => page.evaluate(() => window.aetherDebug.getEphemerisState()), { timeout: 15_000 })
            .toMatchObject({ mode: 'worker', workerFailed: false, requests: expect.any(Number) });
        await expect
            .poll(() => page.evaluate(() => window.aetherDebug.getEphemerisState().requests), { timeout: 15_000 })
            .toBeGreaterThan(2);
        await expect
            .poll(() => page.evaluate(() => window.aetherDebug.getSkyBodies().catalog.satellites), {
                timeout: 15_000
            })
            .toMatchObject({ loaded: true, engine: 'worker' });

        const planets = await page.evaluate(() => window.aetherDebug.getPlanetPositions());
        expect(planets.length).toBeGreaterThan(0);
        expect(errors).toEqual([]);
    });
});

test.describe('offscreen render worker (?offscreen=1)', () => {
    test.beforeEach(async ({ page }) => {
        await mockExternalAPIs(page);
    });

    test('renders the clock scene in a worker and proxies aetherDebug', async ({ page }) => {
        const errors = [];
        page.on('pageerror', (error) => errors.push(error.message));
        await launchApp(page, { query: 'offscreen=1&forceWebGL=1' });

        const offscreen = await page.evaluate(() => window.aetherDebug.offscreen);
        expect(offscreen).toMatchObject({ mode: 'worker', backend: 'webgl' });
        await page.evaluate(() => {
            window.setDebugTime(14);
            window.setDebugWeather(65);
        });
        // Renderer state lives in the worker: these are async round trips.
        await expect
            .poll(() => page.evaluate(async () => (await window.aetherDebug.getRendererInfo()).particles.rain), {
                timeout: 15_000
            })
            .toBeGreaterThan(0);
        await expect
            .poll(() => page.evaluate(async () => (await window.aetherDebug.getFrameTiming()).frames), {
                timeout: 15_000
            })
            .toBeGreaterThan(10);
        expect(errors).toEqual([]);
    });
});

test.describe('shared moment', () => {
    test.beforeEach(async ({ page }) => {
        await mockExternalAPIs(page);
    });

    /**
     * Render the photo card and reduce it to a 16×16 luma hash: 256 grey
     * levels, so two renders of the same moment agree despite the live loop's
     * particle and twinkle noise, while a different moment (a brighter sky)
     * does not. Compared by mean absolute difference, in 0–255 grey levels.
     */
    const photoHash = (page) =>
        page.evaluate(async () => {
            const blob = await window.aetherDebug.renderPhoto();
            const bitmap = await createImageBitmap(blob);
            const canvas = document.createElement('canvas');
            canvas.width = 16;
            canvas.height = 16;
            const ctx = canvas.getContext('2d');
            ctx.drawImage(bitmap, 0, 0, 16, 16);
            const { data } = ctx.getImageData(0, 0, 16, 16);
            const grey = [];
            for (let i = 0; i < data.length; i += 4)
                grey.push(data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114);
            return grey.map(Math.round);
        });
    const distance = (a, b) => a.reduce((sum, g, i) => sum + Math.abs(g - b[i]), 0) / a.length;

    test('a shared link reopens the same place, instant, layers and frame', async ({ page, browser }) => {
        await launchApp(page);
        await page.evaluate(() => window.setDebugTime(4)); // 23:00 in New York (tests run in UTC)
        await page.keyboard.press('z'); // zodiac: tropical
        await page.waitForTimeout(1500);

        const shareUrl = await page.evaluate(() => window.aetherDebug.getShareUrl());
        expect(shareUrl).toMatch(/#sky=1;40\.71,-74\.01;\d+;\d\.1\.0;clock$/);
        const sharedTime = Number(shareUrl.split(';')[2]);
        const original = await photoHash(page);

        const second = await browser.newPage();
        await mockExternalAPIs(second);
        await second.goto(shareUrl.slice(shareUrl.indexOf('/', 'https://'.length)));
        await second.waitForFunction(() => typeof window.aetherDebug?.renderPhoto === 'function', null, {
            timeout: 90_000
        });
        await expect(second.locator('body')).toHaveAttribute('data-weather-state', 'ready', { timeout: 30_000 });
        await second.waitForTimeout(1500);

        const restored = await second.evaluate(() => ({
            time: window.aetherDebug.getSimulationTime().getTime(),
            location: window.aetherDebug.getLocation(),
            zodiac: window.aetherDebug.getNightSkyState?.().zodiac ?? null
        }));
        // Time is held at the shared instant.
        expect(restored.time).toBe(sharedTime);
        expect(restored.location).toMatchObject({ latitude: 40.71, longitude: -74.01 });

        const reproduced = await photoHash(second);
        const same = distance(original, reproduced);
        console.log(`shared-moment luma distance: same=${same.toFixed(2)}`);
        expect(same).toBeLessThan(4);

        // A different moment must not hash the same (the check has teeth).
        await second.evaluate(() => window.setDebugTime(17)); // midday in New York
        await second.waitForTimeout(7000); // lighting eases over ~5 s
        const noon = await photoHash(second);
        const other = distance(original, noon);
        console.log(`shared-moment luma distance: other=${other.toFixed(2)}`);
        expect(other).toBeGreaterThan(4 * Math.max(1, same));
        await second.close();
    });
});

test.describe('graphics context loss', () => {
    test.beforeEach(async ({ page }) => {
        await mockExternalAPIs(page);
    });

    /** Mean luminance (0..255) of the page as drawn. */
    async function brightness(page) {
        const png = (await page.screenshot()).toString('base64');
        return page.evaluate(async (data) => {
            const blob = await (await fetch(`data:image/png;base64,${data}`)).blob();
            const bitmap = await createImageBitmap(blob);
            const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d');
            context.drawImage(bitmap, 0, 0);
            const { data: rgba } = context.getImageData(0, 0, bitmap.width, bitmap.height);
            let sum = 0;
            for (let i = 0; i < rgba.length; i += 4) sum += (rgba[i] + rgba[i + 1] + rgba[i + 2]) / 3;
            return sum / (rgba.length / 4);
        }, png);
    }

    test('suspends the loop, then restores the LUT sky before resuming', async ({ page }) => {
        const errors = [];
        page.on('pageerror', (error) => errors.push(error.message));
        await launchApp(page, { query: 'forceWebGL=1' });
        // 17:00 UTC is midday in New York, so a blank sky is unmistakable.
        await page.evaluate(() => {
            window.setDebugTime(17);
            window.setDebugWeather(0);
            return window.aetherDebug.setAtmosphereTier('high');
        });
        await page.waitForFunction(() => window.aetherDebug.getAtmosphereState().lut?.skyViewRuns > 0);
        await page.waitForTimeout(6000);
        const read = () =>
            page.evaluate(() => ({
                time: window.aetherDebug.getSimulationTime().getTime(),
                lut: window.aetherDebug.getAtmosphereState().lut
            }));
        const litBefore = await brightness(page);

        await page.evaluate(() => {
            const gl = document.querySelector('#canvas-container canvas').getContext('webgl2');
            window.__loseContext = gl.getExtension('WEBGL_lose_context');
            window.__loseContext.loseContext();
        });
        await page.waitForTimeout(500);
        const lost = await read();
        await page.waitForTimeout(1000);
        expect((await read()).time).toBe(lost.time);

        await page.evaluate(() => window.__loseContext.restoreContext());
        await expect.poll(async () => (await read()).time).toBeGreaterThan(lost.time);
        const restored = await read();
        expect(restored.lut.transmittanceRuns).toBeGreaterThan(lost.lut.transmittanceRuns);
        expect(restored.lut.skyViewRuns).toBeGreaterThan(lost.lut.skyViewRuns);
        await page.waitForTimeout(3000);
        expect(await brightness(page)).toBeGreaterThan(litBefore * 0.8);
        expect(errors).toEqual([]);
    });
});
