import { defineConfig } from '@playwright/test';

/**
 * Optional: a Chromium binary for when the installed browsers do not match the
 * pinned @playwright/test (e.g. a container with a preinstalled build). Leave
 * unset on CI, where `npx playwright install chromium` provides the match.
 */
const chromiumPath = process.env.PLAYWRIGHT_CHROMIUM_PATH || undefined;

/** Specs that need a WebGPU adapter; every other spec runs on the WebGL project. */
const WEBGPU_SPECS = /(parity|device-loss)\.e2e\.js/;

/**
 * Playwright Test configuration for visual regression + functional e2e.
 *
 * Specs use the `.e2e.js` suffix (see testMatch) so Vitest never picks them up.
 * Launch flags force SwiftShader (software WebGL) so baselines render identically
 * on CI and local machines — keep them in sync with the committed snapshots.
 */
export default defineConfig({
    testDir: 'e2e',
    testMatch: /.*\.e2e\.js/,
    timeout: 120_000,
    fullyParallel: false,
    workers: 1, // Software WebGL: run serially for deterministic screenshots
    retries: process.env.CI ? 1 : 0,
    reporter: [['html', { open: 'never' }], ['list']],

    use: {
        baseURL: 'http://127.0.0.1:5173',
        viewport: { width: 1280, height: 720 },
        // Scenarios set local clock hours (setDebugTime), so the sun's position —
        // and with it the sundial's shadow and every daylight baseline — depends
        // on the browser's timezone. Pin it to CI's so a laptop in CEST doesn't
        // screenshot New York at a different solar hour.
        timezoneId: 'UTC',
        launchOptions: {
            executablePath: chromiumPath,
            args: [
                '--no-sandbox',
                '--disable-setuid-sandbox',
                '--disable-dev-shm-usage',
                '--use-gl=swiftshader',
                '--enable-unsafe-swiftshader'
            ]
        },
        screenshot: 'only-on-failure',
        trace: 'retain-on-failure'
    },

    projects: [
        // WebGL baselines (headless shell + SwiftShader GL). Unchanged since the Python suite.
        { name: 'chromium', testIgnore: WEBGPU_SPECS, use: { browserName: 'chromium' } },
        // WebGPU: full Chromium (the headless shell cannot back a WebGPU canvas)
        // on SwiftShader's Vulkan ICD, which exposes a WebGPU adapter. Runs the
        // backend-parity and device-loss specs only.
        //
        // CI runs it headed, under xvfb: headless, the runner cannot create the
        // swap chain for a presented WebGPU canvas, and the device is lost at
        // boot. `--disable-vulkan-surface` draws to that window without one.
        {
            name: 'webgpu',
            testMatch: WEBGPU_SPECS,
            use: {
                browserName: 'chromium',
                channel: 'chromium',
                headless: !process.env.PLAYWRIGHT_HEADED_WEBGPU,
                launchOptions: {
                    executablePath: chromiumPath,
                    args: [
                        '--no-sandbox',
                        '--disable-setuid-sandbox',
                        '--disable-dev-shm-usage',
                        '--enable-unsafe-webgpu',
                        '--enable-features=Vulkan',
                        '--use-vulkan=swiftshader',
                        '--use-angle=swiftshader',
                        '--disable-vulkan-surface',
                        '--use-webgpu-adapter=swiftshader',
                        '--enable-unsafe-swiftshader'
                    ]
                }
            }
        }
    ],

    webServer: {
        command: 'npm run dev',
        url: 'http://127.0.0.1:5173',
        reuseExistingServer: !process.env.CI,
        timeout: 120_000
    }
});
