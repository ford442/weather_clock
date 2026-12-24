import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
    NORMALS_CONFIG,
    calendarDayIndex,
    createNormalsCache,
    loadClimateNormals,
    normalsUrl,
    processNormals
} from '../net/climateNormals.js';
import { TimelineData } from '../timeline/TimelineData.js';
import { temperatureScale, temperatureToY } from '../timeline/day-column-visuals.js';

const store = new Map();
global.localStorage = {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
    key: (i) => [...store.keys()][i] ?? null,
    get length() {
        return store.size;
    }
};

/** Thirty years of days: mean 10 °C (±1 by year parity), high 15, low 5. */
function archiveResponse() {
    const daily = { time: [], temperature_2m_mean: [], temperature_2m_max: [], temperature_2m_min: [] };
    for (let t = Date.UTC(1991, 0, 1); t <= Date.UTC(2020, 11, 31); t += 86400000) {
        const date = new Date(t);
        daily.time.push(date.toISOString().slice(0, 10));
        daily.temperature_2m_mean.push(date.getUTCFullYear() % 2 ? 11 : 9);
        daily.temperature_2m_max.push(15);
        daily.temperature_2m_min.push(5);
    }
    return { daily };
}

beforeEach(() => {
    store.clear();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-19T12:00:00Z'));
});

afterEach(() => {
    vi.useRealTimers();
});

describe('processNormals', () => {
    it('averages each calendar day, keeping 1 March in one slot across leap years', () => {
        const normals = processNormals(archiveResponse());
        expect(calendarDayIndex('2025-03-01')).toBe(calendarDayIndex('2024-03-01'));
        expect(Object.keys(normals.daily)).toHaveLength(366);
        const june = normals.daily[calendarDayIndex('2026-06-19') + 1];
        expect(june.mean).toBeCloseTo(10, 1);
        expect(june.max).toBeCloseTo(15, 5);
        expect(june.min).toBeCloseTo(5, 5);
        expect(june.stdDev).toBeCloseTo(1, 1);
    });

    it('refuses too little data rather than calling it a normal', () => {
        expect(processNormals({ daily: { time: ['2020-01-01'], temperature_2m_mean: [1] } })).toBeNull();
        expect(processNormals({})).toBeNull();
    });
});

describe('loadClimateNormals cache', () => {
    const load = (fetchJSON, lat = 40.71, lon = -74.01) =>
        loadClimateNormals(fetchJSON, lat, lon, createNormalsCache());

    it('asks the archive for 1991-2020 once, then serves storage for months', async () => {
        expect(normalsUrl(1, 2).searchParams.get('start_date')).toBe('1991-01-01');
        const fetchJSON = vi.fn().mockResolvedValue(archiveResponse());
        await load(fetchJSON);
        vi.advanceTimersByTime(NORMALS_CONFIG.ttlMs - 1000);
        // A new cache instance is a new tab; a point across town is the same climate.
        expect((await load(fetchJSON, 40.73, -73.99)).isFallback).toBe(false);
        expect(fetchJSON).toHaveBeenCalledTimes(1);
    });

    it('refetches after the TTL, and serves the old copy if that fails', async () => {
        const fetchJSON = vi.fn().mockResolvedValue(archiveResponse());
        await load(fetchJSON);
        vi.advanceTimersByTime(NORMALS_CONFIG.ttlMs + 1000);
        fetchJSON.mockRejectedValue(new Error('down'));
        expect(await load(fetchJSON)).not.toBeNull();
        expect(fetchJSON).toHaveBeenCalledTimes(2);
    });

    it('keeps places apart', async () => {
        const fetchJSON = vi.fn().mockResolvedValue(archiveResponse());
        await load(fetchJSON);
        await load(fetchJSON, 51.5, -0.13);
        expect(fetchJSON).toHaveBeenCalledTimes(2);
    });
});

describe('timeline baselines', () => {
    const forecast = {
        daily: {
            time: ['2026-12-31', '2027-01-01'],
            temperature_2m_mean: [14, 8],
            temperature_2m_max: [18, 11],
            temperature_2m_min: [10, 4]
        }
    };

    it('scores days against the normals through the anomaly calculator', () => {
        const [a, b] = new TimelineData().mergeTimelineData({}, forecast, processNormals(archiveResponse()));
        expect(a.tempAnomaly).toBeCloseTo(4, 1);
        expect(a.zScore).toBeCloseTo(4, 0);
        expect(b.tempAnomaly).toBeCloseTo(-2, 1);
        expect(a.normal.max).toBeCloseTo(15, 5);
    });

    it('draws no normal range from the latitude estimate', () => {
        const data = new TimelineData();
        const [day] = data.mergeTimelineData({}, forecast, data.generateFallbackClimatology(40, -74));
        expect(day.normal).toBeNull();
    });

    it('puts every column on one temperature scale', () => {
        const scale = temperatureScale([
            { tempMin: 10, tempMax: 18, normal: { min: 5, max: 15 } },
            { tempMin: 4, tempMax: 25, normal: null }
        ]);
        expect(scale).toEqual({ min: 4, max: 25 });
        expect(temperatureToY(4, scale, 5)).toBeCloseTo(-2.1, 5);
        expect(temperatureToY(25, scale, 5)).toBeCloseTo(2.1, 5);
        expect(temperatureScale([{ tempMin: null, tempMax: null }])).toBeNull();
    });
});
