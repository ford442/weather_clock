/**
 * Frame-time report for the `?offscreen=1` render-worker prototype (#193).
 *
 * Loads the app with the same render scene running (a) inline on the main
 * thread and (b) in the render worker on a transferred OffscreenCanvas, with
 * and without synthetic main-thread load (`&jank=<ms>` busy-waits that long in
 * every main-thread frame), and prints a Markdown table of the render loop's
 * frame interval, its CPU cost, and GpuFrameTimer's GPU time.
 *
 * Usage (dev server running, `npm run dev`):
 *   node bench/offscreen-frame-time.mjs [baseUrl]
 * Env:
 *   BACKEND=webgl|webgpu     (default webgl)
 *   VIEWPORT=640x360         (default; software rasterisers are slow)
 *   JANK=0,12,40             main-thread busy ms per frame
 *   MEASURE_MS=8000
 *   CHROMIUM=/path/to/chrome (WebGPU needs a full Chromium, not the headless shell)
 *   CHROME_ARGS="..."        override launch flags
 */
import { chromium } from 'playwright';

const baseUrl = process.argv[2] || 'http://127.0.0.1:5173/weather-clock/';
const backend = process.env.BACKEND || 'webgl';
const [width, height] = (process.env.VIEWPORT || '640x360').split('x').map(Number);
const janks = (process.env.JANK || '0,12,40').split(',').map(Number);
const measureMs = Number(process.env.MEASURE_MS || 8000);
const defaultArgs =
    backend === 'webgpu'
        ? [
              '--enable-unsafe-webgpu',
              '--enable-features=Vulkan',
              '--use-vulkan=swiftshader',
              '--use-angle=vulkan',
              '--use-webgpu-adapter=swiftshader',
              '--enable-unsafe-swiftshader'
          ]
        : ['--use-gl=swiftshader', '--enable-unsafe-swiftshader'];
const args = process.env.CHROME_ARGS ? process.env.CHROME_ARGS.split(' ') : defaultArgs;

const browser = await chromium.launch({
    ...(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {}),
    args
});

async function run(mode, jank) {
    const page = await (await browser.newContext({ viewport: { width, height }, timezoneId: 'UTC' })).newPage();
    await page.route(/open-meteo|nominatim|weather\.gov|celestrak|swpc/, (route) => route.abort());
    const query = new URLSearchParams({ test: '1', offscreen: '1' });
    if (backend === 'webgl') query.set('forceWebGL', '1');
    if (mode === 'inline') query.set('inline', '1');
    if (jank) query.set('jank', String(jank));
    await page.goto(`${baseUrl}?${query}`);
    await page.waitForFunction(() => window.aetherDebug?.offscreen, null, { timeout: 120_000 });
    await page.evaluate(() => {
        window.setDebugTime(14);
        window.setDebugWeather(65); // heavy rain: the precipitation kernels are busy
    });
    await page.waitForTimeout(3000);
    await page.evaluate(() => window.aetherDebug.resetFrameTiming());
    await page.waitForTimeout(measureMs);
    const result = await page.evaluate(async () => ({
        offscreen: window.aetherDebug.offscreen,
        timing: await window.aetherDebug.getFrameTiming(),
        main: window.aetherDebug.getMainThreadTiming(),
        info: await window.aetherDebug.getRendererInfo()
    }));
    await page.context().close();
    return result;
}

const fmt = (v) => (v == null ? '—' : v.toFixed(1));
const rows = [];
for (const jank of janks) {
    for (const mode of ['inline', 'worker']) {
        const r = await run(mode, jank);
        const t = r.timing;
        rows.push(
            `| ${mode} | ${r.offscreen.backend} | ${jank} | ${fmt(t.interval.medianMs)} | ${fmt(t.interval.p90Ms)} | ` +
                `${fmt(t.interval.maxMs)} | ${(1000 / (t.interval.medianMs || Infinity)).toFixed(1)} | ` +
                `${fmt(t.cpu.medianMs)} | ${fmt(t.gpu.medianMs)} ${t.gpu.source ? `(${t.gpu.source})` : ''} | ` +
                `${fmt(r.main.medianMs)} | ${r.info.particles.rain} |`
        );
        console.error(`done: ${mode} jank=${jank}`);
    }
}
await browser.close();

console.log(`Viewport ${width}×${height}, heavy rain (code 65), low tier, ${measureMs / 1000} s window.\n`);
console.log(
    '| render loop | backend | main-thread jank (ms/frame) | frame interval median (ms) | p90 | max | fps | render CPU median (ms) | GPU median (ms) | main-thread frame median (ms) | rain drops |'
);
console.log('|---|---|---|---|---|---|---|---|---|---|---|');
for (const row of rows) console.log(row);
