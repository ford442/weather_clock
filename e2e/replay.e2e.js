import { test, expect } from '@playwright/test';
import { mockExternalAPIs, mockSearchResult, searchForLocation, launchApp, BEHAVIOR_SCALE } from './helpers.js';

test.use({ deviceScaleFactor: BEHAVIOR_SCALE });

const HOUR = 3600;
const DAY = 24 * HOUR;
const nowSeconds = () => Math.floor(Date.now() / 1000);

/**
 * Hourly history as the replay asks for it. Three days back it snows, two days
 * back it pours, and the sixth day back is missing.
 */
function history({ from, to }) {
    const now = nowSeconds();
    const time = [];
    for (let t = Math.ceil(from / HOUR) * HOUR; t <= to; t += HOUR) time.push(t);
    const daysBack = (t) => Math.floor((now - t) / DAY);
    const by = (fn) => time.map((t) => (daysBack(t) === 6 ? null : fn(t, daysBack(t))));
    return {
        timezone: 'America/New_York',
        utc_offset_seconds: -18000,
        hourly: {
            time,
            temperature_2m: by(
                (t) =>
                    6 + 6 * Math.sin(((t % DAY) / DAY) * 2 * Math.PI) - 12 * Math.exp(-(((now - t) / DAY - 3.5) ** 2))
            ),
            weather_code: by((t, d) => ({ 3: 75, 2: 65 })[d] ?? 1),
            cloud_cover: by((t, d) => (d === 2 || d === 3 ? 95 : 20)),
            wind_speed_10m: by(() => 12),
            wind_direction_10m: by(() => 200),
            rain: by((t, d) => (d === 2 ? 4 : 0)),
            snowfall: by((t, d) => (d === 3 ? 2 : 0))
        }
    };
}

/** Serve the replay's two requests, count them, and fail them while `broken`. */
async function serveHistory(page) {
    const seen = { requests: 0, broken: false };
    const serve = (range) => (route) => {
        seen.requests++;
        if (seen.broken) return route.fulfill({ status: 500, body: '{}' });
        return route.fulfill({ contentType: 'application/json', body: JSON.stringify(history(range())) });
    };
    await page.route(
        /archive-api\.open-meteo\.com.*timeformat=unixtime/,
        serve(() => ({ from: nowSeconds() - 13 * DAY, to: nowSeconds() + 2 * HOUR }))
    );
    await page.route(
        /\/\/api\.open-meteo\.com.*timeformat=unixtime/,
        serve(() => ({ from: nowSeconds() - 2 * DAY, to: nowSeconds() + 2 * DAY }))
    );
    return seen;
}

const replayState = (page) =>
    page.evaluate(() => {
        const state = window.aetherDebug.getReplayState();
        return (
            state && {
                ...state,
                cursor: +state.cursor,
                from: +state.from,
                to: +state.to,
                start: +state.start,
                end: +state.end,
                boundary: +state.boundary
            }
        );
    });

async function openReplay(page) {
    await page.locator('#replay-open').click();
    await expect(page.locator('#replay-bar')).toBeVisible();
}

test.beforeEach(async ({ page }) => {
    await mockExternalAPIs(page);
});

test('scrubs recorded weather and sky together, then returns to the live clock', async ({ page }) => {
    const seen = await serveHistory(page);
    await launchApp(page);
    const live = await page.evaluate(() => ({
        time: +window.aetherDebug.getSimulationTime(),
        weather: JSON.stringify(window.aetherDebug.getWeatherData()),
        // The element itself may still be counting up to it.
        temp: `${Math.round((window.aetherDebug.getWeatherData().current.temp * 9) / 5 + 32)}°`
    }));
    expect(seen.requests).toBe(0);

    await openReplay(page);
    await expect(page.locator('#timeline-scrubber')).toBeHidden();
    const opened = await replayState(page);
    expect(opened.segments).toBe(2);
    expect(opened.boundary).toBeLessThanOrEqual(Date.now());
    expect(opened.end).toBeLessThanOrEqual(opened.boundary);

    // Drag the cursor to the snow, three and a half days back.
    const cursor = page.getByRole('slider', { name: 'Replay time' });
    const rail = await page.locator('.replay-rail').boundingBox();
    const xOf = (ms) => {
        const spanEnd = opened.boundary + 12 * HOUR * 1000;
        return rail.x + ((ms - opened.start) / (spanEnd - opened.start)) * rail.width;
    };
    const snowAt = opened.boundary - 3.5 * DAY * 1000;
    const grip = await cursor.boundingBox();
    await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
    await page.mouse.down();
    for (let i = 1; i <= 8; i++) {
        await page.mouse.move(grip.x + ((xOf(snowAt) - grip.x) * i) / 8, grip.y + 10);
    }
    await page.mouse.up();
    await expect(page.locator('#current-description')).toHaveText(/snow/i);
    const scene = await page.evaluate(() => {
        const at = window.aetherDebug.getSimulationTime();
        return {
            at: +at,
            sky: +window.aetherDebug.getSkyBodies().date || +window.aetherDebug.getNightSkyState().date,
            snowing: window.aetherDebug.weatherEffects.narrative.current.severity
        };
    });
    expect(Math.abs(scene.at - snowAt)).toBeLessThan(2 * HOUR * 1000);
    expect(scene.sky).toBe(scene.at);
    expect(scene.snowing).toBeGreaterThan(0);

    // Past the boundary there is nothing to replay.
    await cursor.press('End');
    await cursor.press('PageUp');
    expect((await replayState(page)).cursor).toBe(opened.end);
    await expect(page.locator('.drawer.expanded')).toHaveCount(0);

    // One load served all of that.
    expect(seen.requests).toBe(2);

    await page.keyboard.press('Escape');
    await expect(page.locator('#replay-bar')).toHaveCount(0);
    await expect(page.locator('#timeline-scrubber')).toBeVisible();
    await expect(page.locator('#current-temp')).toHaveText(live.temp);
    const after = await page.evaluate(() => ({
        time: +window.aetherDebug.getSimulationTime(),
        weather: JSON.stringify(window.aetherDebug.getWeatherData())
    }));
    expect(after.time).toBeGreaterThanOrEqual(live.time);
    expect(Math.abs(after.time - Date.now())).toBeLessThan(60_000);
    expect(after.weather).toBe(live.weather);

    // Reopening within the hour uses the copy in hand.
    await page.keyboard.press('r');
    await expect(page.locator('#replay-bar')).toBeVisible();
    expect(seen.requests).toBe(2);
});

test('plays from the start of the range to its end and stops', async ({ page }) => {
    await serveHistory(page);
    await launchApp(page);
    await openReplay(page);
    // Two hours, so software WebGL gets through it.
    const from = page.getByRole('slider', { name: 'Replay from' });
    await from.press('End');
    await from.press('ArrowLeft');
    await from.press('ArrowLeft');
    const { from: start, to: end } = await replayState(page);
    expect(end - start).toBe(2 * HOUR * 1000);

    await page.getByRole('slider', { name: 'Replay time' }).press('Home');
    await page.getByRole('button', { name: 'Play replay' }).click();
    expect((await replayState(page)).cursor).toBeGreaterThanOrEqual(start);
    await expect(page.getByRole('button', { name: 'Play replay' })).toBeVisible({ timeout: 20_000 });
    const done = await replayState(page);
    expect(done.playing).toBe(false);
    expect(done.cursor).toBe(end);
});

test('replays a saved copy when the archive is down, says so, and recovers', async ({ page }) => {
    const seen = await serveHistory(page);
    await launchApp(page);
    await openReplay(page);
    await page.keyboard.press('Escape');

    // Age the saved copy past its hour.
    const threeHoursAgo = Date.now() - 3 * HOUR * 1000;
    await page.evaluate((at) => {
        const key = Object.keys(localStorage).find((k) => k.startsWith('weatherclock_replay_v1_'));
        const entry = JSON.parse(localStorage.getItem(key));
        entry.timestamp = entry.data.fetchedAt = at;
        localStorage.setItem(key, JSON.stringify(entry));
    }, threeHoursAgo);
    seen.broken = true;
    await launchApp(page);
    await openReplay(page);
    await expect(page.locator('.replay-stale')).toContainText('Saved copy from');
    // What was forecast when the copy was saved is still not history.
    expect((await replayState(page)).boundary).toBe(threeHoursAgo);

    seen.broken = false;
    await page.locator('.replay-stale button').click();
    await expect(page.locator('.replay-stale')).toBeHidden();
    expect((await replayState(page)).boundary).toBeGreaterThan(threeHoursAgo);
});

test('choosing another place closes the replay', async ({ page }) => {
    await serveHistory(page);
    await launchApp(page);
    await openReplay(page);
    await mockSearchResult(page, {
        displayName: 'Tokyo, Japan',
        lat: '35.6762',
        lon: '139.6503',
        countryCode: 'jp'
    });
    await searchForLocation(page, 'Tokyo');
    await expect(page.locator('#location')).toHaveText('Tokyo');
    await expect(page.locator('#replay-bar')).toHaveCount(0);
});

test('a past day in the timeline opens its own replay; a forecast day cannot', async ({ page }) => {
    await serveHistory(page);
    const date = (offset) => new Date(Date.now() + offset * DAY * 1000).toISOString().slice(0, 10);
    const days = (from, to) => {
        const time = Array.from({ length: to - from + 1 }, (_, i) => date(from + i));
        return {
            utc_offset_seconds: 0,
            daily: {
                time,
                temperature_2m_max: time.map(() => 20),
                temperature_2m_min: time.map(() => 10),
                temperature_2m_mean: time.map(() => 15),
                weather_code: time.map(() => 1)
            }
        };
    };
    const json = (body) => (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) });
    await page.route(/archive-api\.open-meteo\.com\/v1\/archive\?.*daily=/, json(days(-10, -1)));
    await page.route(/api\.open-meteo\.com\/v1\/forecast\?.*forecast_days=10&past_days=10/, json(days(-10, 9)));
    await launchApp(page);
    await page.keyboard.press('t');
    await expect(page.locator('#timeline-ui-container')).toHaveClass(/visible/, { timeout: 30_000 });

    const select = (type) =>
        page.evaluate((wanted) => {
            const { controller } = window.modeController.timelineAdapter;
            const columns = controller.dayColumns.filter((c) => c.data.type === wanted);
            const column = columns[columns.length - 1];
            controller.selectDay(column);
            return column.data.date;
        }, type);
    const button = page.getByRole('button', { name: 'Replay this day' });
    await select('forecast');
    await expect(button).toBeHidden();
    const day = await select('historical');
    await button.click();
    await expect(page.locator('#replay-bar')).toBeVisible({ timeout: 30_000 });

    const { from, to, timezone } = await replayState(page);
    const local = (ms) =>
        new Intl.DateTimeFormat('sv-SE', { timeZone: timezone, dateStyle: 'short', timeStyle: 'short' }).format(ms);
    expect(local(from)).toBe(`${day} 00:00`);
    expect(to).toBeGreaterThan(from);
});
