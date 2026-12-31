import { test, expect } from '@playwright/test';
import {
    launchApp,
    launchVisualApp,
    renderScenario,
    mockAllNetwork,
    buildForecastDays,
    FORECAST_VIGNETTE_HOURS,
    VISUAL_CAPTURE
} from './helpers.js';

/**
 * Visual regression: eight time/weather scenarios at 1280×720 on SwiftShader.
 * launchVisualApp() holds the date, place, network, randomness and frame count
 * still, so two runs of one commit give the same pixels. A difference is a
 * change in the app; recapture only after looking at it.
 *
 * `threshold` is the pixelmatch per-pixel YIQ deadband; `maxDiffPixelRatio` is
 * each scenario's allowed mismatch. Precipitation takes the ambient colour and
 * is faint once the lighting has settled, so `falling` also asserts that the
 * system is drawing rather than leaving that to the pixels.
 */
const SCENARIOS = [
    { name: 'sunny_day', hour: 12, code: 0, maxDiffPixelRatio: 0.02 },
    { name: 'cloudy_day', hour: 12, code: 3, maxDiffPixelRatio: 0.22 },
    { name: 'heavy_rain', hour: 12, code: 65, maxDiffPixelRatio: 0.35, falling: 'currRain' },
    { name: 'thunderstorm', hour: 12, code: 95, maxDiffPixelRatio: 0.35, falling: 'currRain' },
    { name: 'snow', hour: 12, code: 75, maxDiffPixelRatio: 0.15, falling: 'currSnow' },
    { name: 'night_clear', hour: 23, code: 0, maxDiffPixelRatio: 0.02 },
    { name: 'sunset', hour: 18.5, code: 0, maxDiffPixelRatio: 0.02 },
    { name: 'fog', hour: 8, code: 45, maxDiffPixelRatio: 0.4 }
];

// Scenario hours are local to the capture's location, not to CI's UTC.
test.use({ timezoneId: VISUAL_CAPTURE.timezoneId });

for (const scenario of SCENARIOS) {
    test(`visual: ${scenario.name}`, async ({ page }) => {
        await launchVisualApp(page);
        await renderScenario(page, scenario);
        if (scenario.falling) {
            const falling = await page.evaluate((name) => {
                const system = window.aetherDebug.weatherEffects[name];
                return { visible: system.mesh.visible, active: system.activeCount > 0 };
            }, scenario.falling);
            expect(falling).toEqual({ visible: true, active: true });
        }
        // NOTE: expect(page).toHaveScreenshot() cannot be used here — its
        // stability check requires two identical consecutive screenshots, which
        // a live WebGL animation loop never produces. Compare the buffer directly.
        const screenshot = await page.screenshot({ animations: 'disabled' });
        expect(screenshot).toMatchSnapshot(`${scenario.name}.png`, {
            maxDiffPixelRatio: scenario.maxDiffPixelRatio,
            threshold: 0.1
        });
    });
}

test.describe('app and forecast smoke checks', () => {
    test.beforeEach(async ({ page }) => {
        await mockAllNetwork(page);
    });

    test('debug hooks and core UI are ready', async ({ page }) => {
        await launchApp(page);

        const dateText = (await page.locator('#date-display').innerText()).trim();
        expect(dateText.length).toBeGreaterThanOrEqual(3);
        expect(dateText).not.toBe('--');

        const debugState = await page.evaluate(() => {
            const effects = window.aetherDebug?.weatherEffects;
            return {
                ready: Boolean(window.setDebugTime && window.setDebugWeather && effects),
                dustZones: Boolean(effects?.pastDust && effects?.currDust && effects?.futureDust),
                playButton: Boolean(document.querySelector('#scrubber-play-btn'))
            };
        });
        expect(debugState).toEqual({ ready: true, dustZones: true, playButton: true });
    });

    test('forecast focused view renders all vignettes', async ({ page }) => {
        await launchApp(page);
        await page.evaluate(() => window.setDebugWeather(0));

        const days = buildForecastDays();
        await page.evaluate(async (mockDays) => {
            const controller = window.modeController;
            if (!controller) throw new Error('ModeController is unavailable');

            window.aetherDebug.getWeatherData().dailyForecast = mockDays;
            await controller.switchMode('clock');
            await controller.switchMode('forecast');
            controller.forecastController.days = mockDays;
            controller.forecastController.focusedIndex = 0;
            controller.forecastUI.renderCards(mockDays);
            controller.forecastController.focusDay(0);
        }, days);
        await page.waitForTimeout(300);

        for (let index = 0; index < days.length; index++) {
            await page.evaluate(
                ([i, hour]) => {
                    const forecast = window.modeController.forecastController;
                    forecast.focusDay(i);
                    forecast.setVignetteHour(hour);
                },
                [index, FORECAST_VIGNETTE_HOURS[index]]
            );
            await page.waitForTimeout(150);

            const state = await page.evaluate(() => ({
                mode: window.modeController.getMode(),
                cards: document.querySelectorAll('.forecast-card').length,
                focused: document.querySelectorAll('.forecast-card.focused').length,
                atmosphere: Boolean(window.aetherDebug.sky.userData.atmosphere)
            }));
            expect(state).toEqual({ mode: 'forecast', cards: days.length, focused: 1, atmosphere: true });
        }
    });
});
