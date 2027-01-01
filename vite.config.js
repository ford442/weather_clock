import { defineConfig } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';
import { fileURLToPath } from 'node:url';
import { OPTIONAL_DIR, chunkFileNames, workerOutput } from './scripts/pwa-assets.mjs';

const normalizeId = (id) => id.replaceAll('\\', '/');

function manualChunks(id) {
    const normalizedId = normalizeId(id);

    // Keep the optional renderer out of the WebGL boot graph. Both WebGPU
    // entry points share three.core.js, which remains in the core chunk.
    if (
        normalizedId.includes('/node_modules/three/build/three.webgpu') ||
        normalizedId.includes('/node_modules/three/build/three.tsl') ||
        normalizedId.includes('/node_modules/three/examples/jsm/tsl/')
    ) {
        return 'three-webgpu';
    }

    // The satellite drawing layer: Three.js buffers only, no SGP4. Fetched the
    // first time someone turns satellites on, on either ephemeris path.
    if (normalizedId.endsWith('/src/effects/satellite-layer.js')) {
        return 'satellite-layer';
    }

    // SGP4, the TLE snapshot and the satellite ephemeris. Normally these live in
    // the ephemeris worker (built separately); this chunk is the inline
    // fallback, only fetched when no worker is available.
    if (
        normalizedId.includes('/node_modules/satellite.js/') ||
        normalizedId.endsWith('/src/sky/satellites.js') ||
        normalizedId.endsWith('/src/sky/satelliteCatalog.js') ||
        normalizedId.endsWith('/src/sky/data/satellite-snapshot.json') ||
        normalizedId.endsWith('/src/sky/satellite-wasm-stub.js') ||
        normalizedId.endsWith('/src/sky/ephemeris-satellites.js')
    ) {
        return 'satellites';
    }

    if (normalizedId.includes('/node_modules/three/examples/jsm/')) {
        return 'three-addons';
    }

    if (normalizedId.includes('/node_modules/three/')) {
        return 'three-core';
    }

    // The precipitation kernels as TSL compute: only the WebGPU path loads it.
    if (normalizedId.endsWith('/src/effects/precipitation/gpu-executor.js')) {
        return 'weather-webgpu';
    }

    // The ?offscreen=1 render-worker prototype (page half); detect.js stays in app.
    if (normalizedId.includes('/src/offscreen/') && !normalizedId.endsWith('/src/offscreen/detect.js')) {
        return 'offscreen';
    }

    if (normalizedId.includes('/src/timeline/')) {
        return 'timeline';
    }

    if (normalizedId.includes('/src/forecast/') || normalizedId.endsWith('/src/dailyScene.js')) {
        return 'forecast';
    }

    // The volumetric cloud passes (#194), one per backend, loaded by
    // PostProcessingPipeline.setClouds(). The TSL node imports three/webgpu
    // statically, so it must never fall into the app chunk.
    if (normalizedId.endsWith('/src/effects/clouds/CloudVolumeNode.js')) {
        return 'clouds-webgpu';
    }
    if (
        normalizedId.endsWith('/src/effects/clouds/cloud-pass-webgl.js') ||
        normalizedId.endsWith('/src/effects/clouds/cloud-shaders-glsl.js')
    ) {
        return 'clouds-webgl';
    }

    // The historical replay loads on the first `R`.
    if (normalizedId.includes('/src/replay/') || normalizedId.endsWith('/src/net/replayHistory.js')) {
        return 'replay';
    }

    // Time-lapse export (MediaRecorder sweep) loads on the first `L`.
    if (normalizedId.endsWith('/src/capture/timelapse.js')) {
        return 'timelapse';
    }

    if (normalizedId.includes('/src/')) {
        return 'app';
    }
}

export default defineConfig({
    base: '/weather-clock/',
    resolve: {
        alias: [
            {
                // satellite.js's optional Emscripten propagators; see the stub.
                find: /^#wasm-(single|multi)-thread$/,
                replacement: fileURLToPath(new URL('./src/sky/satellite-wasm-stub.js', import.meta.url))
            }
        ]
    },
    // The ephemeris worker is a module worker; ES output lets it code-split
    // and keeps `import.meta.url` working inside it.
    worker: {
        format: 'es',
        rollupOptions: {
            output: workerOutput
        }
    },
    server: {
        // Bind IPv4 as well as IPv6 so Cursor Cloud port forwarding (127.0.0.1)
        // and CI smoke tests can reach the dev server.
        host: true,
        port: 5173
    },
    preview: {
        host: true,
        port: 4173
    },
    plugins: [
        VitePWA({
            registerType: 'prompt',
            injectRegister: false,
            manifest: {
                name: '3D Weather Clock',
                short_name: 'Weather Clock',
                description: 'A photorealistic 3D weather clock with live forecasts, astronomy, and time simulation.',
                theme_color: '#2E1A47',
                background_color: '#050608',
                display: 'fullscreen',
                start_url: '/weather-clock/',
                scope: '/weather-clock/',
                icons: [
                    {
                        src: 'icon-192x192.png',
                        sizes: '192x192',
                        type: 'image/png'
                    },
                    {
                        src: 'icon-512x512.png',
                        sizes: '512x512',
                        type: 'image/png'
                    },
                    {
                        src: 'maskable-icon-512x512.png',
                        sizes: '512x512',
                        type: 'image/png',
                        purpose: 'maskable'
                    }
                ]
            },
            workbox: {
                clientsClaim: true,
                globPatterns: ['**/*.{js,css,html,woff2,png,svg,ico,webmanifest}'],
                // Opt-in assets (the ?offscreen=1 renderer, inline SGP4) are not
                // part of an install. The route below caches each the first
                // time it is requested; see scripts/pwa-assets.mjs.
                globIgnores: ['**/native/**', '**/*.wasm', `${OPTIONAL_DIR}/**`],
                runtimeCaching: [
                    // First match wins, so the specific rules lead.
                    {
                        // The replay dates its history by the request and keeps
                        // its own copies; a cached reply would pass for new.
                        urlPattern: /^https:\/\/(archive-)?api\.open-meteo\.com\/.*timeformat=unixtime/,
                        handler: 'NetworkOnly'
                    },
                    {
                        // The nowcast is worthless stale: network first, and only
                        // an hour-old copy to fall back on offline.
                        urlPattern: /^https:\/\/api\.open-meteo\.com\/v1\/forecast\?.*minutely_15=/,
                        handler: 'NetworkFirst',
                        options: {
                            cacheName: 'openmeteo-nowcast',
                            expiration: { maxEntries: 10, maxAgeSeconds: 60 * 60 }
                        }
                    },
                    {
                        // 1991-2020 normals never change and are costly to fetch.
                        urlPattern: /^https:\/\/archive-api\.open-meteo\.com\/v1\/archive\?.*start_date=1991-01-01/,
                        handler: 'CacheFirst',
                        options: {
                            cacheName: 'openmeteo-normals',
                            expiration: { maxEntries: 6, maxAgeSeconds: 60 * 60 * 24 * 180 }
                        }
                    },
                    {
                        urlPattern: /^https:\/\/api\.open-meteo\.com\/v1\/forecast/,
                        handler: 'StaleWhileRevalidate',
                        options: {
                            cacheName: 'openmeteo-forecast',
                            expiration: {
                                maxEntries: 50,
                                maxAgeSeconds: 60 * 60 * 24 // 1 day
                            }
                        }
                    },
                    {
                        urlPattern: /^https:\/\/archive-api\.open-meteo\.com\/v1\/archive/,
                        handler: 'StaleWhileRevalidate',
                        options: {
                            cacheName: 'openmeteo-archive',
                            expiration: {
                                maxEntries: 50,
                                maxAgeSeconds: 60 * 60 * 24 * 7 // 7 days
                            }
                        }
                    },
                    {
                        urlPattern: /^https:\/\/air-quality-api\.open-meteo\.com\/v1\/air-quality/,
                        handler: 'StaleWhileRevalidate',
                        options: {
                            cacheName: 'openmeteo-airquality',
                            expiration: {
                                maxEntries: 20,
                                maxAgeSeconds: 60 * 60 * 6 // 6 hours
                            }
                        }
                    },
                    {
                        urlPattern: new RegExp(`/${OPTIONAL_DIR}/[^/]+\\.js$`),
                        handler: 'CacheFirst',
                        options: {
                            cacheName: 'optional-features',
                            expiration: {
                                maxEntries: 18, // about three builds' worth
                                maxAgeSeconds: 60 * 60 * 24 * 90 // 90 days; filenames are content-hashed
                            }
                        }
                    },
                    {
                        // Celestrak asks clients not to poll; 6 h matches how
                        // often their GP elements are actually refreshed.
                        urlPattern: /^https:\/\/celestrak\.org\/NORAD\/elements\/gp\.php/,
                        handler: 'CacheFirst',
                        options: {
                            cacheName: 'celestrak-gp',
                            expiration: {
                                maxEntries: 4,
                                maxAgeSeconds: 60 * 60 * 6 // 6 hours
                            }
                        }
                    },
                    {
                        // The same-origin sky proxy's Celestrak route (proxy/).
                        urlPattern: ({ url }) => /\/celestrak\/visual$/.test(url.pathname),
                        handler: 'CacheFirst',
                        options: {
                            cacheName: 'celestrak-gp-proxy',
                            expiration: { maxEntries: 2, maxAgeSeconds: 60 * 60 * 6 }
                        }
                    },
                    {
                        urlPattern: /^https:\/\/nominatim\.openstreetmap\.org\/reverse/,
                        handler: 'CacheFirst',
                        options: {
                            cacheName: 'nominatim-reverse',
                            expiration: {
                                maxEntries: 100,
                                maxAgeSeconds: 60 * 60 * 24 * 30 // 30 days
                            }
                        }
                    },
                    {
                        urlPattern: /^https:\/\/nominatim\.openstreetmap\.org\/search/,
                        handler: 'NetworkOnly'
                    }
                ]
            }
        })
    ],
    build: {
        target: 'esnext',
        // The UI icons are tiny SVGs; keep the limit explicit so they stay
        // inline if they move from HTML/CSS into imported asset files.
        assetsInlineLimit: 4096,
        manifest: true,
        // Large optional vendor chunks are expected; the application-owned
        // boot chunk has a stricter 500 kB CI gate.
        chunkSizeWarningLimit: 750,
        rollupOptions: {
            output: {
                manualChunks,
                chunkFileNames
            }
        }
    }
});
