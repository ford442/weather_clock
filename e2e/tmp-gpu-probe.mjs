// TEMPORARY: which launch flags keep a presented WebGPU canvas alive on the CI runner?
import { chromium } from 'playwright';
const base = ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--enable-unsafe-webgpu', '--use-webgpu-adapter=swiftshader', '--enable-unsafe-swiftshader'];
const vulkan = ['--enable-features=Vulkan', '--use-vulkan=swiftshader'];
const variants = {
    current: [...vulkan, '--use-angle=vulkan'],
    nosurface: [...vulkan, '--use-angle=vulkan', '--disable-vulkan-surface'],
    angleSwiftshader: ['--use-angle=swiftshader'],
    vulkanOnly: [...vulkan, '--use-angle=swiftshader', '--disable-vulkan-surface'],
    noAngle: [...vulkan, '--disable-vulkan-surface']
};
const headed = process.argv[2] === 'headed';
for (const [name, extra] of Object.entries(variants)) {
    let stderr = '';
    const browser = await chromium.launch({
        channel: 'chromium',
        headless: !headed,
        args: [...base, ...extra],
        logger: { isEnabled: (n) => n === 'browser', log: (_n, _s, msg) => (stderr += `${msg}\n`) }
    });
    const count = (re) => (stderr.match(re) || []).length;
    let backend = 'none';
    let afterDestroy = '-';
    try {
        const page = await browser.newPage();
        await page.goto('http://127.0.0.1:5173/weather-clock/?test=1');
        await page.waitForFunction(() => document.body.dataset.appReady === 'true', null, { timeout: 60_000 });
        await page.waitForTimeout(4000);
        backend = await page.evaluate(() => window.aetherDebug?.getRendererInfo()?.backend);
        if (backend === 'webgpu') {
            const reloaded = page.waitForEvent('load', { timeout: 30_000 });
            await page.evaluate(() => window.modeController.renderer.backend.device.destroy());
            await reloaded;
            await page.waitForFunction(() => window.aetherDebug?.getRendererInfo()?.backend === 'webgl', null, { timeout: 60_000 });
            afterDestroy = 'webgl';
        }
    } catch (error) {
        afterDestroy = error.message.split('\n')[0];
    }
    console.log(`PROBE ${headed ? 'headed' : 'headless'} ${name}: backend=${backend} afterDestroy=${afterDestroy} gpuInitExits=${count(/Exiting GPU process/g)} surfaceMissing=${count(/Extension not supported: VK_KHR_surface/g)} sharedImageFail=${count(/Could not find SharedImageBackingFactory/g)}`);
    await browser.close();
}
