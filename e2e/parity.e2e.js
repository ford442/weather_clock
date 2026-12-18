import { test, expect } from '@playwright/test';

/**
 * WebGL ↔ WebGPU parity for the kernel-generated materials (#193).
 *
 * The harness (e2e/parity/) renders each case on the native WebGLRenderer and
 * on WebGPURenderer, reads back float pixels, and evaluates the JS executor of
 * the same kernel at every pixel centre. playwright.config.js routes this spec
 * to the `webgpu` project only, whose browser has a (SwiftShader) WebGPU adapter.
 *
 * Both backends' strips are compared against ONE baseline image, so a change
 * that moves one backend and not the other fails here even when each still
 * "looks fine".
 */

async function openHarness(page) {
    // The dev server mounts the app (and this harness) under vite's `base`.
    await page.goto('/weather-clock/e2e/parity/index.html');
    await page.waitForFunction(() => window.parityReady === true, null, { timeout: 60_000 });
}

test('moon: terminator, earthshine, warmth and eclipse match across backends', async ({ page }) => {
    await openHarness(page);
    const result = await page.evaluate(() => window.parity.moon());
    expect(result.webgpuAvailable).toBe(true);

    for (const c of result.cases) {
        // Same kernel, same f32 arithmetic: the two GPUs agree to rounding.
        expect(c.webglVsWebgpu.maxAbs, `${c.name}: WebGL vs WebGPU`).toBeLessThan(2e-3);
        // Both match the double-precision JS executor; the residue is sphere tessellation.
        expect(c.webglVsReference.meanAbs, `${c.name}: WebGL vs reference`).toBeLessThan(1e-3);
        expect(c.webgpuVsReference.meanAbs, `${c.name}: WebGPU vs reference`).toBeLessThan(1e-3);
        expect(c.webgpuVsReference.maxAbs, `${c.name}: WebGPU vs reference (max)`).toBeLessThan(2e-2);
    }

    const webgl = await page.locator('canvas[data-strip="webgl"]').screenshot();
    const webgpu = await page.locator('canvas[data-strip="webgpu"]').screenshot();
    expect(webgl).toMatchSnapshot('moon-parity.png', { maxDiffPixelRatio: 0.002, threshold: 0.05 });
    expect(webgpu).toMatchSnapshot('moon-parity.png', { maxDiffPixelRatio: 0.002, threshold: 0.05 });
});

test('moon: crater grain agrees between the two GPUs', async ({ page }) => {
    await openHarness(page);
    const cases = await page.evaluate(() => window.parity.moonGrain());
    expect(cases).not.toBeNull();
    // sin(~1e4) in f32 is not bit-stable across shader compilers; the grain is
    // ±0.1 by design, so allow a little drift but not a different pattern.
    for (const c of cases) expect(c.meanAbs, c.name).toBeLessThan(0.01);
});

test('aurora: rays, hem and colour ramp match across backends', async ({ page }) => {
    await openHarness(page);
    const r = await page.evaluate(() => window.parity.aurora());
    // WebGL discards alpha ≤ 0.002 (SKY_LAYER_SHADING.discardBelow); WebGPU blends it.
    expect(r.webglVsWebgpu.maxAbs).toBeLessThan(0.0025);
    expect(r.webglVsReference.meanAbs).toBeLessThan(1e-3);
    expect(r.webgpuVsReference.maxAbs).toBeLessThan(2e-3);
});

test('precipitation: the TSL compute and the CPU executor step the same particles', async ({ page }) => {
    await openHarness(page);
    const r = await page.evaluate(() => window.parity.precipitation());
    // One step from the same seed: same hash, same respawns, f32 vs f64 rounding only.
    expect(r.rain.firstStep.diverged).toBe(0);
    expect(r.rain.firstStep.maxAbsAgreeing).toBeLessThan(1e-4);
    // Four simulated seconds later the f32 GPU and the f64-math CPU still agree
    // (a drop within an ulp of the dial could in principle flip its respawn).
    expect(r.rain.positions.divergedFraction).toBeLessThan(0.002);
    expect(r.rain.velocities.divergedFraction).toBeLessThan(0.002);
    expect(r.rain.cpuHits).toBeGreaterThan(100);
    expect(r.rain.splashLife.divergedFraction).toBeLessThan(0.01);
    expect(Math.abs(r.rain.liveSplashes.gpu - r.rain.liveSplashes.cpu)).toBeLessThanOrEqual(2);
    // The swirl is sin() of a phase up to ~20 rad, which f32 rounds a little.
    expect(r.snow.positions.divergedFraction).toBeLessThan(0.005);
});
