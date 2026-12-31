import { test, expect } from '@playwright/test';
import { FIXTURES, mockExternalAPIs, launchApp, BEHAVIOR_SCALE } from './helpers.js';

test.use({ deviceScaleFactor: BEHAVIOR_SCALE });

/** Today's date in the browser, which playwright.config pins to UTC. */
const today = new Date().toISOString().slice(0, 10);
const hhmm = (minutes) =>
    `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;

/** A dry hourly day, with a minutely_15 spell whose onset falls at 14:37. */
function forecastBody(url) {
    if (url.includes('minutely_15=')) {
        const times = Array.from({ length: 40 }, (_, i) => 10 * 60 + i * 15);
        const rain = times.map((m) => (m === 14 * 60 + 45 ? 1.6 : m >= 15 * 60 && m <= 19 * 60 ? 3 : 0));
        return {
            minutely_15: {
                time: times.map((m) => `${today}T${hhmm(m)}`),
                precipitation: rain,
                rain
            }
        };
    }
    const hours = Array.from({ length: 24 }, (_, h) => h);
    const column = (v) => hours.map(() => v);
    return {
        ...FIXTURES.openMeteoCurrent,
        hourly: {
            time: hours.map((h) => `${today}T${hhmm(h * 60)}`),
            temperature_2m: column(18),
            weather_code: column(2),
            cloud_cover: column(40),
            wind_speed_10m: column(8)
        }
    };
}

test.describe('precipitation nowcast', () => {
    test('a 14:37 onset reaches the future zone and the present at 14:37 sim time', async ({ page }) => {
        await mockExternalAPIs(page);
        await page.unroute('https://api.open-meteo.com/v1/forecast*');
        await page.route('https://api.open-meteo.com/v1/forecast*', (route) =>
            route.fulfill({ contentType: 'application/json', body: JSON.stringify(forecastBody(route.request().url())) })
        );
        await launchApp(page);
        await page.waitForFunction(() => window.aetherDebug.getNowcastState() !== null, null, { timeout: 60_000 });

        const setTime = (h, m) =>
            page.evaluate(([hour, minute]) => window.aetherDebug.getSimulationTime().setHours(hour, minute, 0, 0), [h, m]);
        const drops = () =>
            page.evaluate(() => ({
                present: window.aetherDebug.weatherEffects.currRain.activeCount,
                future: window.aetherDebug.weatherEffects.futureRain.activeCount
            }));

        await setTime(10, 30);
        await expect.poll(drops).toEqual({ present: 0, future: 0 });

        await setTime(14, 37);
        await expect.poll(async () => (await drops()).future).toBeGreaterThan(0);
        await expect.poll(async () => (await drops()).present).toBeGreaterThan(0);
        const arrival = await page.evaluate(() => window.aetherDebug.getNowcastState().arrival);
        expect(arrival.strength).toBeGreaterThan(0.8);
    });
});
