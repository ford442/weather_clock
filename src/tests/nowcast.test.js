import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fetchNowcast, getArrival, parseNowcast, sampleRates, NOWCAST_CONFIG } from '../net/nowcast.js';
import { fetchJSON, resetRateLimit } from '../net/openMeteoClient.js';
import { getActiveWeatherData } from '../weather-simulation.js';

global.fetch = vi.fn();

/** Local wall-clock time on the test day, the way `timezone=auto` strings parse. */
const at = (hhmm) => new Date(`2026-06-19T${hhmm}`);
const stamp = (hhmm) => `2026-06-19T${hhmm}`;

/** 13:45 … 18:00 in quarter hours. */
const TIMES = Array.from({ length: 18 }, (_, i) => {
    const m = 13 * 60 + 45 + i * 15;
    return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
});

/** A `minutely_15` response; `mm` maps "HH:MM" (end of the quarter hour) to rain. */
function response(mm = {}, extra = {}) {
    const rain = TIMES.map((t) => mm[t] ?? 0);
    return {
        minutely_15: {
            time: TIMES.map(stamp),
            precipitation: rain,
            rain,
            showers: TIMES.map(() => 0),
            snowfall: TIMES.map(() => 0),
            ...extra
        }
    };
}

/** 8 of the 15 minutes before 14:45 at the next quarter's rate: onset at 14:37. */
const ONSET_1437 = { '14:45': 0.8, '15:00': 1.5, '15:15': 1.5 };

/** An hourly timeline that says it stays dry all day. */
const dryTimeline = Array.from({ length: 16 }, (_, i) => ({
    time: at(`${String(8 + i).padStart(2, '0')}:00`),
    temp: 18,
    weatherCode: 2,
    cloudCover: 40,
    windSpeed: 8,
    windDirection: 200,
    visibility: 20000,
    rain: 0,
    showers: 0,
    snowfall: 0
}));

const zones = (nowcast, hhmm) => getActiveWeatherData(at(hhmm), { timeline: dryTimeline, nowcast });

describe('nowcast onset timing', () => {
    const nowcast = parseNowcast(response(ONSET_1437), 40.71, -74.01);

    it('puts the onset on the minute, not the quarter hour', () => {
        expect(sampleRates(nowcast, at('14:36').getTime()).rain).toBe(0);
        expect(sampleRates(nowcast, at('14:37').getTime()).rain).toBeGreaterThan(0);
    });

    it('conserves the amount of the split quarter hour', () => {
        const wet = nowcast.pieces.find((p) => p.start === at('14:37').getTime());
        expect((wet.rain * (wet.end - wet.start)) / 3_600_000).toBeCloseTo(0.8, 6);
    });

    it('puts a stop on the minute too', () => {
        const stopping = parseNowcast(response({ '14:30': 1.5, '14:45': 1.5, '15:00': 0.6 }), 0, 0);
        expect(sampleRates(stopping, at('14:50').getTime()).rain).toBeGreaterThan(0);
        expect(sampleRates(stopping, at('14:51').getTime()).rain).toBe(0);
    });

    it('starts the rain in the future zone when the zone reaches 14:37', () => {
        // The future zone samples three hours ahead. 11:36 is too early for the
        // arrival cue, so this is the zone's own sample alone.
        expect(zones(nowcast, '11:36').forecast.rainIntensity).toBe(0);
        expect(zones(nowcast, '11:37').forecast.rainIntensity).toBeGreaterThan(0);
    });

    it('shows the 14:37 onset in the future zone and the present at 14:37 sim time', () => {
        const before = zones(nowcast, '14:36');
        expect(before.current.rainIntensity).toBe(0);
        expect(before.forecast.rainIntensity).toBeGreaterThan(0);

        const onset = zones(nowcast, '14:37');
        expect(onset.forecast.rainIntensity).toBeGreaterThan(0.2);
        expect(onset.forecast.arrival).toEqual({ strength: 1, kind: 'rain' });
        expect(onset.current.rainIntensity).toBeGreaterThan(0);
        expect(onset.current.weatherCode).toBe(63);
    });

    it('lets the nowcast overrule an hourly code that says rain', () => {
        const rainy = dryTimeline.map((p) => ({ ...p, weatherCode: 63, rain: 3 }));
        const dry = parseNowcast(response(), 0, 0);
        const { current } = getActiveWeatherData(at('14:00'), { timeline: rainy, nowcast: dry });
        expect(current.rainIntensity).toBe(0);
        expect(current.weatherCode).toBe(3);
    });

    it('leaves the hourly values alone outside its span', () => {
        const rainy = dryTimeline.map((p) => ({ ...p, weatherCode: 63, rain: 3 }));
        const { current } = getActiveWeatherData(at('09:00'), { timeline: rainy, nowcast });
        expect(current.rain).toBe(3);
    });
});

describe('arrival cue', () => {
    const nowcast = parseNowcast(response(ONSET_1437), 0, 0);
    const strength = (hhmm) => getArrival(nowcast, at(hhmm).getTime())?.strength ?? 0;

    it('builds over two hours, peaks at the onset and lets go after', () => {
        expect(strength('12:30')).toBe(0);
        expect(strength('13:00')).toBeGreaterThan(0);
        expect(strength('14:00')).toBeGreaterThan(strength('13:00'));
        expect(strength('14:37')).toBe(1);
        expect(strength('14:45')).toBeLessThan(1);
        expect(strength('14:53')).toBe(0);
    });

    it('is silent when nothing is coming', () => {
        expect(getArrival(parseNowcast(response(), 0, 0), at('14:00').getTime())).toBeNull();
    });
});

describe('nowcast request', () => {
    beforeEach(() => {
        fetch.mockReset();
        resetRateLimit();
    });

    it('asks minutely_15 for enough steps to reach the future zone', async () => {
        fetch.mockResolvedValue({ ok: true, json: async () => response(ONSET_1437) });
        const nowcast = await fetchNowcast(fetchJSON, 40.71, -74.01);
        const url = new URL(fetch.mock.calls[0][0]);
        expect(url.searchParams.get('minutely_15')).toContain('lightning_potential');
        expect(Number(url.searchParams.get('forecast_minutely_15')) / 4).toBeGreaterThan(3);
        expect(Number(url.searchParams.get('past_minutely_15'))).toBe(NOWCAST_CONFIG.pastSteps);
        expect(nowcast.latitude).toBe(40.71);
    });

    it('returns null for a response without the block, or with only nulls', () => {
        expect(parseNowcast({}, 0, 0)).toBeNull();
        const nulls = TIMES.map(() => null);
        expect(
            parseNowcast(response({}, { rain: nulls, showers: nulls, snowfall: nulls, precipitation: nulls }), 0, 0)
        ).toBeNull();
    });
});
