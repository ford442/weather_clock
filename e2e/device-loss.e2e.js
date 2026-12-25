import { test, expect } from '@playwright/test';
import { launchApp, mockExternalAPIs } from './helpers.js';

/**
 * WebGPU device loss, on a real device. Runs in the `webgpu` Playwright project
 * (see playwright.config.js). `device.destroy()` is the only way a page can
 * force the loss; it resolves the same `device.lost` promise a GPU reset does.
 */
test('a lost WebGPU device reloads once onto WebGL', async ({ page }) => {
    const errors = [];
    let loads = 0;
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('load', () => loads++);
    await mockExternalAPIs(page);
    await launchApp(page);
    const backend = () => page.evaluate(() => window.aetherDebug?.getRendererInfo()?.backend);
    expect(await backend()).toBe('webgpu');

    const reloaded = page.waitForEvent('load');
    await page.evaluate(() => window.modeController.renderer.backend.device.destroy());
    await reloaded;

    await page.waitForFunction(() => window.aetherDebug?.getRendererInfo()?.backend === 'webgl', null, {
        timeout: 90_000
    });
    await page.waitForTimeout(3000);
    expect(loads).toBe(2);
    expect(await page.evaluate(() => sessionStorage.getItem('weatherclock_force_webgl_once'))).toBeNull();
    expect(errors).toEqual([]);
});
