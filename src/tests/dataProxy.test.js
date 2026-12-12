import { describe, expect, it, vi } from 'vitest';
import { DATA_FEEDS, dataFeedUrls } from '../net/dataProxy.js';
import { loadLiveCatalog } from '../sky/satelliteCatalog.js';
import { fetchLatestKp } from '../sky/aurora.js';
import worker, { matchRoute } from '../../proxy/worker.js';

describe('sky data proxy chain', () => {
    it('is direct-only without a proxy, proxy-first with one', () => {
        expect(dataFeedUrls('celestrak-visual', '')).toEqual([DATA_FEEDS['celestrak-visual'].direct]);
        expect(dataFeedUrls('swpc-kp', '/sky-proxy/')).toEqual(['/sky-proxy/swpc/kp', DATA_FEEDS['swpc-kp'].direct]);
    });

    it('never puts a location in a proxy URL', () => {
        for (const url of dataFeedUrls('celestrak-visual', '/sky-proxy')) expect(url).not.toMatch(/lat|lon/i);
    });

    it('falls from the proxy to Celestrak, then to the snapshot', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const omm = [
            {
                OBJECT_NAME: 'ISS (ZARYA)',
                NORAD_CAT_ID: 25544,
                EPOCH: '2026-12-11T12:00:00',
                MEAN_MOTION: 15.5,
                ECCENTRICITY: 0.0005,
                INCLINATION: 51.6,
                RA_OF_ASC_NODE: 10,
                ARG_OF_PERICENTER: 20,
                MEAN_ANOMALY: 30,
                BSTAR: 0.0001,
                MEAN_MOTION_DOT: 0,
                MEAN_MOTION_DDOT: 0,
                EPHEMERIS_TYPE: 0,
                CLASSIFICATION_TYPE: 'U',
                ELEMENT_SET_NO: 999,
                REV_AT_EPOCH: 1
            }
        ];
        const calls = [];
        const fetchImpl = vi.fn(async (url) => {
            calls.push(url);
            if (url.startsWith('/sky-proxy')) return { ok: false, status: 502 };
            return { ok: true, json: async () => omm };
        });
        const urls = dataFeedUrls('celestrak-visual', '/sky-proxy');
        const live = await loadLiveCatalog({ fetchImpl: /** @type {any} */ (fetchImpl), urls });
        expect(calls).toEqual(urls);
        expect(live.source).toBe('live');

        const dead = await loadLiveCatalog({
            fetchImpl: /** @type {any} */ (
                vi.fn(async () => {
                    throw new Error('offline');
                })
            ),
            urls
        });
        expect(dead.source).toBe('snapshot');
    });

    it('Kp tries the proxy first and stops at the first good sample', async () => {
        const fetchJSONImpl = vi.fn(async () => [{ time_tag: '2026-12-12T00:00:00', estimated_kp: 4.33 }]);
        const sample = await fetchLatestKp({
            fetchJSONImpl,
            urls: ['/sky-proxy/swpc/kp', DATA_FEEDS['swpc-kp'].direct]
        });
        expect(sample).not.toBeNull();
        expect(fetchJSONImpl).toHaveBeenCalledTimes(1);
        expect(fetchJSONImpl.mock.calls[0][0]).toBe('/sky-proxy/swpc/kp');
    });
});

describe('proxy worker', () => {
    it('routes only the two fixed feeds', () => {
        expect(matchRoute('/sky-proxy/celestrak/visual')).toBe('celestrak/visual');
        expect(matchRoute('/swpc/kp')).toBe('swpc/kp');
        expect(matchRoute('/celestrak/active')).toBeNull();
    });

    it('relays with a long Cache-Control and ignores the query string', async () => {
        const upstream = vi.fn(async () => new Response('[]', { status: 200 }));
        vi.stubGlobal('fetch', upstream);
        const res = await worker.fetch(
            new Request('https://clock.example/sky-proxy/celestrak/visual?lat=40&GROUP=active'),
            {},
            { waitUntil() {} }
        );
        expect(res.status).toBe(200);
        expect(res.headers.get('Cache-Control')).toMatch(/max-age=21600/);
        expect(String(upstream.mock.calls[0][0])).toBe(
            'https://celestrak.org/NORAD/elements/gp.php?GROUP=visual&FORMAT=json'
        );
        vi.unstubAllGlobals();
    });
});
