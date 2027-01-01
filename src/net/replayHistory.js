/**
 * replayHistory.js - Two weeks of hourly weather for the historical replay.
 *
 * Pure apart from the injected `fetchJSON` and cache: no DOM, no Three.js.
 *
 * Window: 14 calendar days, today included. Open-Meteo bills a request by
 * weeks × variables, and two weeks of the archive's 15 variables is 1.5 calls;
 * a longer window would multiply that. Two requests cover it:
 *  - the archive, which ends at today's UTC date and is refused past it;
 *  - a short forecast run, for hours the archive has not got: today in zones
 *    ahead of UTC, any late reanalysis, and the few hours past the boundary that
 *    the scene's future zone reads.
 *
 * Both ask for `timeformat=unixtime`. Open-Meteo's ISO times carry one UTC
 * offset for the whole response, so they are an hour off across a clock change.
 */

import { archiveUrl, forecastUrl } from './openMeteoClient.js';
import { TTLCache } from './weatherCache.js';
import { ARCHIVE_HOURLY_VARIABLES, parseHourlyPoint } from '../weather/fetch.js';
import { buildCacheKey } from '../weather/cache.js';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

export const REPLAY_HISTORY_CONFIG = Object.freeze({
    /** Calendar days, today included. */
    days: 14,
    /** The forecast run that completes the archive: days back, and days from today. */
    fillPastDays: 2,
    fillForecastDays: 2,
    ttlMs: HOUR_MS,
    /** After a failed refresh a copy up to this old is replayed, and labelled. */
    maxStaleMs: 7 * DAY_MS,
    storagePrefix: 'weatherclock_replay_v1_',
    maxStorageEntries: 3,
    /** Readings further apart than this are a gap: never interpolated, skipped by playback. */
    maxInterpolatedGapMs: 3 * HOUR_MS
});

/** An hour without one of these is a missing hour. */
const REQUIRED_COLUMNS = ['temperature_2m', 'weather_code', 'cloud_cover', 'wind_speed_10m'];
const COLUMNS = ARCHIVE_HOURLY_VARIABLES.split(',');

/** @param {number} ms */
const utcDate = (ms) => new Date(ms).toISOString().slice(0, 10);

/**
 * @param {number} lat
 * @param {number} lon
 * @param {number} now epoch ms
 * @returns {{archive: URL, fill: URL}}
 */
export function replayHistoryUrls(lat, lon, now) {
    const shared = { hourly: ARCHIVE_HOURLY_VARIABLES, timezone: 'auto', timeformat: 'unixtime' };
    return {
        archive: archiveUrl(lat, lon, {
            start_date: utcDate(now - (REPLAY_HISTORY_CONFIG.days - 1) * DAY_MS),
            end_date: utcDate(now),
            ...shared
        }),
        fill: forecastUrl(lat, lon, {
            past_days: REPLAY_HISTORY_CONFIG.fillPastDays,
            forecast_days: REPLAY_HISTORY_CONFIG.fillForecastDays,
            ...shared
        })
    };
}

/**
 * Fold the two responses into one set of hourly columns, in time order without
 * duplicates. The archive's reading wins; hours missing from both are left out.
 * @param {any} archive
 * @param {any} fill null when that request failed
 * @param {number} fetchedAt epoch ms
 * @returns {ReplayPayload|null} null without a usable hour
 */
export function mergeReplayResponses(archive, fill, fetchedAt) {
    /** @type {Map<number, {hourly: Record<string, any[]>, i: number}>} */
    const rows = new Map();
    for (const hourly of [archive?.hourly, fill?.hourly]) {
        if (!Array.isArray(hourly?.time)) continue;
        hourly.time.forEach((/** @type {unknown} */ time, /** @type {number} */ i) => {
            if (typeof time !== 'number' || !Number.isFinite(time) || rows.has(time)) return;
            if (REQUIRED_COLUMNS.every((column) => Number.isFinite(hourly[column]?.[i]))) rows.set(time, { hourly, i });
        });
    }
    if (rows.size === 0) return null;

    const time = [...rows.keys()].sort((a, b) => a - b);
    /** @type {ReplayPayload['hourly']} */
    const hourly = { time };
    for (const column of COLUMNS) {
        hourly[column] = time.map((t) => {
            const row = /** @type {{hourly: Record<string, any[]>, i: number}} */ (rows.get(t));
            return row.hourly[column]?.[row.i] ?? null;
        });
    }
    const zone = archive?.timezone ? archive : fill;
    return {
        fetchedAt,
        timezone: zone?.timezone ?? 'UTC',
        utcOffsetSeconds: zone?.utc_offset_seconds ?? 0,
        hourly
    };
}

/**
 * Index a payload for replay: hourly points split at gaps, and the boundary
 * between what has happened and what is still a forecast.
 *
 * The boundary is the payload's own fetch time, never the current time, so a
 * saved copy does not pass its old forecast off as history, and one payload
 * always replays the same way.
 * @param {ReplayPayload|null|undefined} payload
 * @returns {ReplayHistory|null} null when nothing in it has happened yet
 */
export function buildReplayHistory(payload) {
    const times = payload?.hourly?.time;
    if (!payload || !Array.isArray(times) || !Number.isFinite(payload.fetchedAt)) return null;

    /** @type {ReplaySegment[]} */
    const segments = [];
    for (let i = 0; i < times.length; i++) {
        const time = new Date(times[i] * 1000);
        const ms = time.getTime();
        const point = { ...parseHourlyPoint(payload.hourly, i), time };
        const last = segments[segments.length - 1];
        if (last && ms - last.endMs <= REPLAY_HISTORY_CONFIG.maxInterpolatedGapMs) {
            last.points.push(point);
            last.endMs = ms;
        } else {
            segments.push({ startMs: ms, endMs: ms, points: [point] });
        }
    }

    const boundaryMs = payload.fetchedAt;
    const past = segments.filter((segment) => segment.startMs < boundaryMs);
    if (past.length === 0) return null;
    return {
        segments,
        startMs: past[0].startMs,
        endMs: Math.min(boundaryMs, past[past.length - 1].endMs),
        boundaryMs,
        timezone: payload.timezone,
        utcOffsetSeconds: payload.utcOffsetSeconds
    };
}

/** @returns {TTLCache} */
export function createReplayCache() {
    return new TTLCache({
        storagePrefix: REPLAY_HISTORY_CONFIG.storagePrefix,
        maxStorageEntries: REPLAY_HISTORY_CONFIG.maxStorageEntries,
        defaultTtlMs: REPLAY_HISTORY_CONFIG.ttlMs
    });
}

/**
 * The replay window for a place: from the cache for an hour, otherwise two
 * requests. When the archive cannot be had, an older copy is served as `stale`.
 * @param {(url: string|URL) => Promise<any>} fetchJSON
 * @param {number} lat
 * @param {number} lon
 * @param {TTLCache} cache
 * @returns {Promise<{history: ReplayHistory, stale: boolean}>} rejects when there is nothing to replay
 */
export async function loadReplayHistory(fetchJSON, lat, lon, cache) {
    const now = Date.now();
    const key = buildCacheKey(lat, lon, 'replay');
    const held = cache.get(key, { allowExpired: true });
    const heldHistory = held ? buildReplayHistory(held.data) : null;
    const age = held ? now - held.timestamp : Infinity;
    if (heldHistory && age <= REPLAY_HISTORY_CONFIG.ttlMs) return { history: heldHistory, stale: false };

    const urls = replayHistoryUrls(lat, lon, now);
    const [archive, fill] = await Promise.allSettled([fetchJSON(urls.archive), fetchJSON(urls.fill)]);
    /** @type {unknown} */
    let failure = new Error('The archive returned no usable hours');
    if (archive.status === 'rejected') {
        failure = archive.reason;
    } else {
        const payload = mergeReplayResponses(archive.value, fill.status === 'fulfilled' ? fill.value : null, now);
        const history = buildReplayHistory(payload);
        if (history) {
            cache.set(key, payload);
            return { history, stale: false };
        }
    }

    if (heldHistory && age <= REPLAY_HISTORY_CONFIG.maxStaleMs) {
        console.warn('Replay history could not be refreshed, using a saved copy:', failure);
        return { history: heldHistory, stale: true };
    }
    throw failure;
}
