import { test, expect } from '@playwright/test';
import { mockExternalAPIs, launchApp, BEHAVIOR_SCALE } from './helpers.js';

test.use({ deviceScaleFactor: BEHAVIOR_SCALE });

/** Dates relative to today in the browser, which playwright.config pins to UTC. */
const date = (offset) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => date(from + i));
const hours = (dates) =>
    dates.flatMap((d) => Array.from({ length: 24 }, (_, h) => `${d}T${String(h).padStart(2, '0')}:00`));

function weather(dates) {
    const time = hours(dates);
    return {
        utc_offset_seconds: 0,
        daily: {
            time: dates,
            temperature_2m_max: dates.map(() => 20),
            temperature_2m_min: dates.map(() => 10),
            temperature_2m_mean: dates.map(() => 15),
            weather_code: dates.map(() => 1)
        },
        hourly: { time, temperature_2m: time.map((_, i) => (i % 24 === 14 ? 20 : 10)) }
    };
}

/** 51 members whose highs fan out by half a degree more each day. */
function ensemble(dates) {
    const time = hours(dates);
    const hourly = { time };
    for (let m = 0; m < 51; m++) {
        const key = m === 0 ? 'temperature_2m' : `temperature_2m_member${String(m).padStart(2, '0')}`;
        hourly[key] = time.map((_, i) =>
            i % 24 === 14 ? 20 + ((Math.floor(i / 24) + 1) * 0.5 * (m - 25)) / 25 : 10
        );
    }
    return { utc_offset_seconds: 0, hourly_units: { temperature_2m: '°C' }, hourly };
}

async function openTimeline(page, ensembleBody) {
    const json = (route, body) => route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) });
    await mockExternalAPIs(page);
    await page.route('https://archive-api.open-meteo.com/v1/archive*', (route) =>
        json(route, route.request().url().includes('1991-01-01') ? {} : weather(range(-10, -1)))
    );
    await page.route(/api\.open-meteo\.com\/v1\/forecast\?.*forecast_days=10&past_days=10/, (route) =>
        json(route, weather(range(-10, 9)))
    );
    await page.route('https://ensemble-api.open-meteo.com/**', (route) => json(route, ensembleBody));
    await launchApp(page);
    await page.keyboard.press('t');
    await expect(page.locator('#timeline-ui-container')).toHaveClass(/visible/, { timeout: 30_000 });
    return page.evaluate(() =>
        window.modeController.timelineAdapter.controller.dayColumns.map((column) => ({
            type: column.data.type,
            ribbons: column.uncertaintyBand?.ribbons.map((mesh) => {
                mesh.geometry.computeBoundingBox();
                const { min, max } = mesh.geometry.boundingBox;
                return max.y - min.y;
            })
        }))
    );
}

test('forecast days carry ribbons that grow with the ensemble spread; observed days carry none', async ({ page }) => {
    const columns = await openTimeline(page, ensemble(range(0, 9)));
    await expect(page.locator('#legend-uncertainty')).toBeVisible();
    const forecast = columns.filter((c) => c.type === 'forecast');
    expect(forecast).toHaveLength(10);
    expect(columns.filter((c) => c.type === 'historical').every((c) => !c.ribbons)).toBe(true);
    const heights = forecast.map((c) => c.ribbons[0]);
    expect(heights[9]).toBeGreaterThan(heights[4]);
    expect(heights[4]).toBeGreaterThan(heights[0]);
});

test('a malformed ensemble leaves the plain timeline, with no ribbon and no key for one', async ({ page }) => {
    const pageErrors = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    const columns = await openTimeline(page, { hourly: { time: ['soon'], temperature_2m: null } });
    expect(columns).toHaveLength(20);
    expect(columns.every((c) => !c.ribbons)).toBe(true);
    await expect(page.locator('#legend-uncertainty')).toBeHidden();
    expect(pageErrors).toEqual([]);
});
