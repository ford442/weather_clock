/**
 * Shared helpers for e2e specs.
 *
 * Every page loads with `?test=1` (service worker disabled) and scenarios are
 * driven through the app's debug hooks (window.setDebugTime / setDebugWeather).
 */

/** Minimal Open-Meteo / Nominatim fixtures so functional specs are hermetic. */
export const FIXTURES = {
    nominatimSearch: [
        {
            display_name: 'London, Greater London, England, United Kingdom',
            lat: '51.5074',
            lon: '-0.1278',
            address: { country_code: 'gb' }
        }
    ],
    nominatimReverse: {
        display_name: 'New York, United States',
        address: { country_code: 'us' }
    },
    openMeteoCurrent: {
        current: {
            temperature_2m: 18.5,
            apparent_temperature: 17.8,
            relative_humidity_2m: 60,
            weather_code: 1,
            cloud_cover: 25,
            wind_speed_10m: 12,
            wind_direction_10m: 200,
            visibility: 10000,
            rain: 0,
            showers: 0,
            snowfall: 0,
            pressure_msl: 1015,
            uv_index: 3
        },
        hourly: {
            time: [],
            temperature_2m: [],
            weather_code: [],
            cloud_cover: [],
            wind_speed_10m: []
        }
    },
    openMeteoArchive: {
        hourly: {
            time: [],
            temperature_2m: [],
            weather_code: [],
            cloud_cover: [],
            wind_speed_10m: []
        }
    },
    /** Air-quality payload with both AQI scales, particulates and pollen populated. */
    openMeteoAirQuality: {
        current: {
            pm10: 24.5,
            pm2_5: 12.3,
            ozone: 68,
            us_aqi: 82,
            european_aqi: 38,
            birch_pollen: 12,
            grass_pollen: 55,
            ragweed_pollen: 3
        }
    },
    emptyJson: {}
};

/**
 * Route all external weather/geocoding endpoints to fixtures.
 * Call before page.goto so no real network traffic escapes.
 */
export async function mockExternalAPIs(page) {
    await page.route('https://nominatim.openstreetmap.org/search*', (route) =>
        route.fulfill({ contentType: 'application/json', body: JSON.stringify(FIXTURES.nominatimSearch) })
    );
    await page.route('https://nominatim.openstreetmap.org/reverse*', (route) =>
        route.fulfill({ contentType: 'application/json', body: JSON.stringify(FIXTURES.nominatimReverse) })
    );
    await page.route('https://api.open-meteo.com/v1/forecast*', (route) =>
        route.fulfill({ contentType: 'application/json', body: JSON.stringify(FIXTURES.openMeteoCurrent) })
    );
    await page.route('https://archive-api.open-meteo.com/v1/archive*', (route) =>
        route.fulfill({ contentType: 'application/json', body: JSON.stringify(FIXTURES.openMeteoArchive) })
    );
    await page.route('https://air-quality-api.open-meteo.com/**', (route) =>
        route.fulfill({ contentType: 'application/json', body: JSON.stringify(FIXTURES.emptyJson) })
    );
    await page.route('https://previous-runs-api.open-meteo.com/**', (route) =>
        route.fulfill({ contentType: 'application/json', body: JSON.stringify(FIXTURES.emptyJson) })
    );
    await page.route('https://ensemble-api.open-meteo.com/**', (route) =>
        route.fulfill({ contentType: 'application/json', body: JSON.stringify(FIXTURES.emptyJson) })
    );
    // NWS alerts: no active alerts by default (the banner stays hidden).
    await page.route('https://api.weather.gov/**', (route) =>
        route.fulfill({ contentType: 'application/geo+json', body: JSON.stringify({ features: [] }) })
    );
}

/**
 * Point the Nominatim search fixture at a specific city/country, so specs can
 * exercise locale-dependent behavior (e.g. which AQI scale leads).
 * @param {import('@playwright/test').Page} page
 * @param {{displayName: string, lat: string, lon: string, countryCode: string}} place
 */
export async function mockSearchResult(page, place) {
    await page.unroute('https://nominatim.openstreetmap.org/search*');
    await page.route('https://nominatim.openstreetmap.org/search*', (route) =>
        route.fulfill({
            contentType: 'application/json',
            body: JSON.stringify([
                {
                    display_name: place.displayName,
                    lat: place.lat,
                    lon: place.lon,
                    address: { country_code: place.countryCode }
                }
            ])
        })
    );
}

/**
 * Run the in-app location search, which re-fetches weather, air quality and
 * alerts for the selected place.
 * @param {import('@playwright/test').Page} page
 * @param {string} query
 */
export async function searchForLocation(page, query) {
    await page.locator('#search-btn').click();
    const input = page.locator('#location-search');
    await input.fill(query);
    await input.press('Enter');
}

/**
 * Override the fixture routes with custom payloads. Call after mockExternalAPIs
 * and before launchApp.
 * @param {import('@playwright/test').Page} page
 * @param {{airQuality?: object, current?: object}} payloads
 */
export async function mockHealthData(page, { airQuality = FIXTURES.openMeteoAirQuality, current = null } = {}) {
    await page.unroute('https://air-quality-api.open-meteo.com/**');
    await page.route('https://air-quality-api.open-meteo.com/**', (route) =>
        route.fulfill({ contentType: 'application/json', body: JSON.stringify(airQuality) })
    );
    if (current) {
        await page.unroute('https://api.open-meteo.com/v1/forecast*');
        await page.route('https://api.open-meteo.com/v1/forecast*', (route) =>
            route.fulfill({
                contentType: 'application/json',
                body: JSON.stringify({
                    ...FIXTURES.openMeteoCurrent,
                    current: { ...FIXTURES.openMeteoCurrent.current, ...current }
                })
            })
        );
    }
}

/**
 * Wait for the app's boot to finish (main.js sets the flag): debug hooks wired
 * and the first weather load, with its extras, applied or reported as failed.
 * Polls on a timer so it also works while the visual specs hold the clock still.
 * @param {import('@playwright/test').Page} page
 */
export async function waitForAppReady(page) {
    await page.waitForFunction(() => document.body.dataset.appReady === 'true', null, {
        timeout: 90_000,
        polling: 100
    });
}

/**
 * Device scale factor for specs that check behaviour, not pixels: the CSS layout
 * is the same 1280×720, but the canvas is drawn at 640×360. Every Playwright
 * action waits for animation frames, and on software WebGL a frame's cost is
 * mostly its pixel count. The visual specs stay at 1.
 */
export const BEHAVIOR_SCALE = 0.5;

/** Load the app in test mode and wait until it has booted. */
export async function launchApp(page, { query = '' } = {}) {
    const separator = query ? '&' : '';
    await page.goto(`/?test=1${separator}${query}`);
    await waitForAppReady(page);
}

/**
 * Let the live loop draw the current state, ease the lighting to its target,
 * then draw that. Use instead of sleeping through a lighting transition.
 * @param {import('@playwright/test').Page} page
 */
export async function settleScene(page) {
    await page.evaluate(async () => {
        const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
        await frame();
        await frame();
        window.aetherDebug.settleLighting();
        await frame();
        await frame();
    });
}

/**
 * Route every endpoint to a fixture, and fail anything else that would leave
 * the machine, so a new endpoint cannot make a run depend on the network.
 * @param {import('@playwright/test').Page} page
 */
export async function mockAllNetwork(page) {
    // Routes registered later win, so the catch-all goes first.
    await page.route(/^https?:\/\/(?!(127\.0\.0\.1|localhost)[:/])/, (route) => route.abort());
    await mockExternalAPIs(page);
}

/**
 * What the visual specs hold still. Change any of it and the baselines change.
 */
export const VISUAL_CAPTURE = Object.freeze({
    /**
     * Noon in New York (the app's default location) on the September equinox,
     * so each scenario hour looks like its name: sunrise 06:44, sunset 18:55.
     */
    instant: '2026-09-22T16:00:00Z',
    timezoneId: 'America/New_York',
    /** Frames drawn after the scenario is applied: 6 s of scene time. */
    frames: 30,
    frameMs: 200
});

/**
 * Boot for a screenshot: no network, a fixed place, a seeded `Math.random`, and
 * a clock that only moves when the spec moves it. The frame count, every frame's
 * delta, and so every particle are then the same on any machine.
 * @param {import('@playwright/test').Page} page
 */
export async function launchVisualApp(page) {
    await mockAllNetwork(page);
    await page.addInitScript(() => {
        // mulberry32
        let seed = 0x9e3779b9;
        Math.random = () => {
            seed = (seed + 0x6d2b79f5) | 0;
            let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
            t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
            return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        };
        // A saved place: no geolocation attempt and no fallback notice.
        localStorage.setItem('weatherclock_lat', '40.7128');
        localStorage.setItem('weatherclock_lon', '-74.006');
        localStorage.setItem('weatherclock_location', 'New York');
    });
    const instant = new Date(VISUAL_CAPTURE.instant);
    await page.clock.install({ time: new Date(instant.getTime() - 1000) });
    await page.clock.pauseAt(instant);
    await launchApp(page);
    await page.evaluate(() => document.fonts.ready);
}

/**
 * Apply a time/weather scenario and draw it. Time goes first, because the debug
 * timeline is generated around the simulation time.
 * @param {import('@playwright/test').Page} page
 * @param {{hour: number, code: number}} scenario
 */
export async function renderScenario(page, { hour, code }) {
    await page.evaluate(
        ([h, c]) => {
            window.setDebugTime(h);
            window.setDebugWeather(c);
            window.aetherDebug.settleLighting();
        },
        [hour, code]
    );
    for (let frame = 0; frame < VISUAL_CAPTURE.frames; frame++) {
        await page.clock.fastForward(VISUAL_CAPTURE.frameMs);
    }
}

/**
 * Build five mock daily-forecast entries (exact port of build_forecast_days()
 * from the retired Python suite) used to drive the forecast-focused view.
 */
export function buildForecastDays() {
    const scenarios = [
        { name: 'clear', code: 0, cloud: 8, rain: 0, snow: 0, wind: 8, direction: 90, hour: 12 },
        { name: 'cloudy', code: 3, cloud: 92, rain: 0, snow: 0, wind: 14, direction: 180, hour: 12 },
        { name: 'rain', code: 65, cloud: 88, rain: 12, snow: 0, wind: 28, direction: 240, hour: 14 },
        { name: 'snow', code: 75, cloud: 82, rain: 0, snow: 5, wind: 16, direction: 30, hour: 11 },
        { name: 'high wind', code: 2, cloud: 45, rain: 0, snow: 0, wind: 42, direction: 300, hour: 16 }
    ];
    return scenarios.map((s, index) => {
        const date = `2026-06-${19 + index}`;
        const visibility = s.cloud < 80 ? 9000 : 4200;
        return {
            date,
            weatherCode: s.code,
            condition: s.name,
            tempMax: 24 - index,
            tempMin: 12 - index,
            tMax: 24 - index,
            tMin: 12 - index,
            cloudCover: s.cloud,
            visibility,
            precipSum: s.rain + s.snow,
            rainSum: s.rain,
            showersSum: 0,
            snowfallSum: s.snow,
            windSpeedMax: s.wind,
            windDir: s.direction,
            hourly: [
                {
                    time: `${date}T12:00`,
                    weatherCode: s.code,
                    cloudCover: s.cloud,
                    visibility,
                    rain: s.rain,
                    snowfall: s.snow,
                    windSpeed: s.wind,
                    windDirection: s.direction
                }
            ]
        };
    });
}

/** Hours used by the forecast-focus smoke assertions, per card index. */
export const FORECAST_VIGNETTE_HOURS = [12, 12, 14, 11, 16];
