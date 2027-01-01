import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    REPLAY_HISTORY_CONFIG,
    buildReplayHistory,
    createReplayCache,
    loadReplayHistory,
    mergeReplayResponses,
    replayHistoryUrls
} from '../net/replayHistory.js';
import { addDays, displayTimeZone, startOfZonedDay, zonedDate, zonedMidnights } from '../replay/zoned-days.js';

const HOUR = 3600_000;
const NOW = Date.parse('2026-06-19T14:20:00Z');

/** Hourly response from `from` to `to`; `skip` hours come back null. */
function response(from, to, { temp = 10, skip = () => false, timezone = 'Europe/Berlin' } = {}) {
    const time = [];
    for (let t = Date.parse(from); t <= Date.parse(to); t += HOUR) time.push(t / 1000);
    const column = (/** @type {number} */ v) => time.map((t) => (skip(t * 1000) ? null : v));
    return {
        timezone,
        utc_offset_seconds: 7200,
        hourly: {
            time,
            temperature_2m: column(temp),
            weather_code: column(61),
            cloud_cover: column(80),
            wind_speed_10m: column(12),
            rain: column(1.5)
        }
    };
}

const archive = (options) => response('2026-06-06T00:00Z', '2026-06-19T21:00Z', options);
const fill = (options) => response('2026-06-17T00:00Z', '2026-06-20T21:00Z', { temp: 20, ...options });

/** Answers the two requests and counts them. */
function server({ archiveReply = archive(), fillReply = fill() } = {}) {
    return vi.fn(async (/** @type {URL} */ url) => {
        const reply = String(url).includes('archive-api') ? archiveReply : fillReply;
        if (reply instanceof Error) throw reply;
        return reply;
    });
}

beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('the requests', () => {
    it('ask for 14 days ending today (UTC), in epoch seconds', () => {
        const { archive: a, fill: f } = replayHistoryUrls(52.5, 13.4, NOW);
        expect(a.searchParams.get('start_date')).toBe('2026-06-06');
        expect(a.searchParams.get('end_date')).toBe('2026-06-19');
        for (const url of [a, f]) {
            expect(url.searchParams.get('timeformat')).toBe('unixtime');
            expect(url.searchParams.get('timezone')).toBe('auto');
            // 14 days × 15 variables is 1.5 billed calls; more of either multiplies it.
            expect(url.searchParams.get('hourly')?.split(',').length).toBeLessThanOrEqual(15);
        }
    });
});

describe('merging', () => {
    it('keeps the archive where it has a reading and fills the rest from the forecast run', () => {
        const hole = Date.parse('2026-06-18T05:00Z');
        const payload = mergeReplayResponses(archive({ skip: (t) => t === hole }), fill(), NOW);
        const at = (iso) => payload.hourly.temperature_2m[payload.hourly.time.indexOf(Date.parse(iso) / 1000)];
        expect(at('2026-06-18T04:00Z')).toBe(10);
        expect(at('2026-06-18T05:00Z')).toBe(20);
        expect(at('2026-06-20T05:00Z')).toBe(20); // past the archive's end
        const { time } = payload.hourly;
        expect(time.every((t, i) => i === 0 || t > time[i - 1])).toBe(true);
    });

    it('drops an hour that is missing from both, and survives malformed replies', () => {
        const hole = Date.parse('2026-06-10T05:00Z');
        const payload = mergeReplayResponses(archive({ skip: (t) => t === hole }), null, NOW);
        expect(payload.hourly.time).not.toContain(hole / 1000);
        expect(mergeReplayResponses({}, null, NOW)).toBeNull();
        expect(mergeReplayResponses({ hourly: { time: ['2026-06-10T00:00', null] } }, null, NOW)).toBeNull();
        expect(buildReplayHistory(null)).toBeNull();
        expect(buildReplayHistory(/** @type {any} */ ({ fetchedAt: NOW }))).toBeNull();
    });
});

describe('the boundary', () => {
    it('is the fetch time: history ends there and the forecast after it is kept apart', () => {
        const history = buildReplayHistory(mergeReplayResponses(archive(), fill(), NOW));
        expect(history.boundaryMs).toBe(NOW);
        expect(history.endMs).toBe(NOW);
        expect(history.segments.at(-1).endMs).toBeGreaterThan(NOW + 3 * HOUR);
    });

    it('does not move as a saved copy ages', () => {
        const payload = mergeReplayResponses(archive(), fill(), NOW);
        const before = buildReplayHistory(payload);
        vi.setSystemTime(NOW + 30 * HOUR);
        expect(buildReplayHistory(JSON.parse(JSON.stringify(payload)))).toEqual(before);
    });

    it('stops at the last reading when the archive lags behind and the fill failed', () => {
        const lagging = response('2026-06-06T00:00Z', '2026-06-17T23:00Z');
        const history = buildReplayHistory(mergeReplayResponses(lagging, null, NOW));
        expect(history.endMs).toBe(Date.parse('2026-06-17T23:00Z'));
        expect(history.boundaryMs).toBe(NOW);
    });

    it('is no history at all when every reading lies ahead of it', () => {
        expect(
            buildReplayHistory(mergeReplayResponses(null, response('2026-06-19T15:00Z', '2026-06-20T00:00Z'), NOW))
        ).toBeNull();
    });
});

describe('gaps', () => {
    it('split the history at a missing day but not at a missing hour or two', () => {
        const missingDay = (t) => new Date(t).toISOString().startsWith('2026-06-10');
        const shortGap = (t) => t === Date.parse('2026-06-12T05:00Z') || t === Date.parse('2026-06-12T06:00Z');
        const history = buildReplayHistory(
            mergeReplayResponses(archive({ skip: (t) => missingDay(t) || shortGap(t) }), fill(), NOW)
        );
        expect(history.segments).toHaveLength(2);
        expect(new Date(history.segments[0].endMs).toISOString()).toBe('2026-06-09T23:00:00.000Z');
        expect(new Date(history.segments[1].startMs).toISOString()).toBe('2026-06-11T00:00:00.000Z');
    });
});

describe('loading', () => {
    it('takes two requests, then none for an hour, then two again', async () => {
        const fetchJSON = server();
        const cache = createReplayCache();
        const first = await loadReplayHistory(fetchJSON, 52.5, 13.4, cache);
        expect(first.stale).toBe(false);
        vi.setSystemTime(NOW + REPLAY_HISTORY_CONFIG.ttlMs - 1);
        await loadReplayHistory(fetchJSON, 52.5, 13.4, cache);
        expect(fetchJSON).toHaveBeenCalledTimes(2);
        vi.setSystemTime(NOW + REPLAY_HISTORY_CONFIG.ttlMs + 1);
        const later = await loadReplayHistory(fetchJSON, 52.5, 13.4, cache);
        expect(fetchJSON).toHaveBeenCalledTimes(4);
        expect(later.history.boundaryMs).toBe(NOW + REPLAY_HISTORY_CONFIG.ttlMs + 1);
    });

    it('keeps places apart', async () => {
        const fetchJSON = server();
        const cache = createReplayCache();
        await loadReplayHistory(fetchJSON, 52.5, 13.4, cache);
        await loadReplayHistory(fetchJSON, 40.7, -74, cache);
        expect(fetchJSON).toHaveBeenCalledTimes(4);
    });

    it('goes without the fill when only that fails', async () => {
        const fetchJSON = server({ fillReply: new Error('down') });
        const { history, stale } = await loadReplayHistory(fetchJSON, 52.5, 13.4, createReplayCache());
        expect(stale).toBe(false);
        expect(history.endMs).toBe(NOW);
    });

    it('serves an old copy as stale when the archive fails or comes back empty, for a week', async () => {
        for (const archiveReply of [new Error('down'), { hourly: {} }]) {
            vi.setSystemTime(NOW);
            const cache = createReplayCache();
            await loadReplayHistory(server(), 52.5, 13.4, cache);
            const broken = server({ archiveReply, fillReply: new Error('down') });

            vi.setSystemTime(NOW + 6 * 24 * HOUR);
            const { history, stale } = await loadReplayHistory(broken, 52.5, 13.4, cache);
            expect(stale).toBe(true);
            expect(history.boundaryMs).toBe(NOW);

            vi.setSystemTime(NOW + 8 * 24 * HOUR);
            await expect(loadReplayHistory(broken, 52.5, 13.4, cache)).rejects.toThrow();
        }
    });

    it('rejects with the cause when there is no copy', async () => {
        const down = new Error('down');
        await expect(loadReplayHistory(server({ archiveReply: down }), 52.5, 13.4, createReplayCache())).rejects.toBe(
            down
        );
    });

    it('reads its copy back after a reload, and refetches over a corrupt one', async () => {
        const store = new Map();
        vi.stubGlobal('localStorage', {
            getItem: (k) => store.get(k) ?? null,
            setItem: (k, v) => store.set(k, v),
            removeItem: (k) => store.delete(k),
            key: (i) => [...store.keys()][i],
            get length() {
                return store.size;
            }
        });
        const fetchJSON = server();
        const fresh = await loadReplayHistory(fetchJSON, 52.5, 13.4, createReplayCache());
        const reloaded = await loadReplayHistory(fetchJSON, 52.5, 13.4, createReplayCache());
        expect(reloaded).toEqual(fresh);
        expect(fetchJSON).toHaveBeenCalledTimes(2);

        const [key] = store.keys();
        expect(key.startsWith(REPLAY_HISTORY_CONFIG.storagePrefix)).toBe(true);
        store.set(key, JSON.stringify({ timestamp: NOW, data: { fetchedAt: NOW, hourly: null } }));
        const { stale } = await loadReplayHistory(fetchJSON, 52.5, 13.4, createReplayCache());
        expect(stale).toBe(false);
        expect(fetchJSON).toHaveBeenCalledTimes(4);
    });
});

describe('days in the location’s time zone', () => {
    const zone = (timezone, utcOffsetSeconds = 0) => ({ timezone, utcOffsetSeconds });
    const hoursIn = (date, z) => (startOfZonedDay(addDays(date, 1), z) - startOfZonedDay(date, z)) / HOUR;

    it.each([
        ['America/New_York', '2026-03-08', 23],
        ['America/New_York', '2026-11-01', 25],
        ['America/New_York', '2026-07-01', 24],
        ['Europe/Berlin', '2026-03-29', 23],
        ['Europe/Berlin', '2026-10-25', 25],
        ['Australia/Lord_Howe', '2026-04-05', 24.5],
        // Clocks skip midnight here: the day starts at 01:00.
        ['Asia/Beirut', '2026-03-29', 23],
        ['Asia/Kathmandu', '2026-06-19', 24]
    ])('%s %s lasts %d h', (timezone, date, hours) => {
        const z = zone(timezone);
        expect(hoursIn(date, z)).toBe(hours);
        const start = startOfZonedDay(date, z);
        expect(zonedDate(start, z)).toBe(date);
        expect(zonedDate(start - 1, z)).toBe(addDays(date, -1));
    });

    it('finds the midnight itself, whatever zone this machine is in', () => {
        expect(startOfZonedDay('2026-06-19', zone('Asia/Tokyo'))).toBe(Date.parse('2026-06-18T15:00Z'));
        expect(startOfZonedDay('2026-06-19', zone('Pacific/Kiritimati'))).toBe(Date.parse('2026-06-18T10:00Z'));
        expect(startOfZonedDay('2026-06-19', zone('America/Los_Angeles'))).toBe(Date.parse('2026-06-19T07:00Z'));
    });

    it('lists one midnight per day across a clock change', () => {
        const z = zone('America/New_York');
        const ticks = zonedMidnights(Date.parse('2026-03-06T12:00Z'), Date.parse('2026-03-11T12:00Z'), z);
        expect(ticks.map((ms) => zonedDate(ms, z))).toEqual([
            '2026-03-07',
            '2026-03-08',
            '2026-03-09',
            '2026-03-10',
            '2026-03-11'
        ]);
    });

    it('falls back to the reported offset for a zone this browser does not know', () => {
        const z = zone('Mars/Olympus_Mons', -5 * 3600);
        expect(startOfZonedDay('2026-06-19', z)).toBe(Date.parse('2026-06-19T05:00Z'));
        expect(displayTimeZone(z)).toBeUndefined();
        expect(displayTimeZone(zone('Europe/Berlin'))).toBe('Europe/Berlin');
    });
});
