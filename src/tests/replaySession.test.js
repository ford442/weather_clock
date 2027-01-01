import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildReplayHistory } from '../net/replayHistory.js';
import { ReplaySession, advanceThroughHistory, snapToHistory } from '../replay/ReplaySession.js';
import { getActiveWeatherData, getShownWeather } from '../weather-simulation.js';
import { AstronomyService } from '../astronomy.js';

const HOUR = 3600_000;
const START = Date.parse('2026-06-06T00:00Z');
const BOUNDARY = Date.parse('2026-06-12T12:30Z');
const GAP_FROM = Date.parse('2026-06-09T00:00Z');
const GAP_TO = Date.parse('2026-06-09T23:00Z');

/** A fixed saved payload: temperature equals hours since the start; 9 June is missing. */
function payload() {
    const time = [];
    for (let t = START; t <= BOUNDARY + 12 * HOUR; t += HOUR) {
        if (t < GAP_FROM || t > GAP_TO) time.push(t / 1000);
    }
    const hour = (/** @type {number} */ t) => (t * 1000 - START) / HOUR;
    return {
        fetchedAt: BOUNDARY,
        timezone: 'Europe/Berlin',
        utcOffsetSeconds: 7200,
        hourly: {
            time,
            temperature_2m: time.map(hour),
            weather_code: time.map((t) => (hour(t) % 7 === 0 ? 63 : 2)),
            cloud_cover: time.map((t) => hour(t) % 100),
            wind_speed_10m: time.map(() => 10),
            rain: time.map((t) => (hour(t) % 7 === 0 ? 3 : 0))
        }
    };
}

const history = () => /** @type {ReplayHistory} */ (buildReplayHistory(payload()));
const at = (/** @type {string} */ iso) => Date.parse(iso);

/** Play from..to in frames of the given lengths, recording the weather at each whole hour passed. */
function play(frames) {
    const session = new ReplaySession(history());
    session.setRange(at('2026-06-08T12:00Z'), at('2026-06-10T18:00Z'));
    let cursor = session.play(START);
    const trail = [];
    for (let i = 0; session.playing && i < 100_000; i++) {
        cursor = session.step(cursor, frames[i % frames.length]);
        trail.push([cursor, getActiveWeatherData(new Date(cursor), session.weatherAt(cursor))]);
    }
    return trail;
}

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('replaying a fixed payload', () => {
    it('gives the same instants and weather every time, without the network or the system clock', () => {
        vi.stubGlobal('fetch', () => {
            throw new Error('no network');
        });
        vi.useFakeTimers();
        vi.setSystemTime(at('2026-06-12T13:00Z'));
        const first = play([0.25, 0.5]);
        vi.setSystemTime(at('2031-01-01T00:00Z'));
        const second = play([0.25, 0.5]);
        expect(first.length).toBeGreaterThan(20);
        expect(second).toEqual(first);
    });

    it('runs from the chosen start to the chosen end and stops there', () => {
        const trail = play([1]);
        expect(trail[0][0]).toBe(at('2026-06-08T13:00Z'));
        expect(trail.at(-1)[0]).toBe(at('2026-06-10T18:00Z'));
    });

    it('does not depend on the frame rate, even across a gap', () => {
        const from = at('2026-06-08T20:00Z');
        const whole = advanceThroughHistory(history(), from, 9 * HOUR);
        let cursor = from;
        for (let i = 0; i < 9 * 60; i++) cursor = advanceThroughHistory(history(), cursor, HOUR / 60);
        expect(whole).toBe(at('2026-06-10T06:00Z'));
        expect(cursor).toBe(whole);
    });

    it('reads the recorded hour itself', () => {
        const session = new ReplaySession(history());
        const time = at('2026-06-07T07:00Z');
        const active = getActiveWeatherData(new Date(time), session.weatherAt(time));
        expect(active?.current.temp).toBe(31);
        expect(active?.past?.temp).toBe(28);
        expect(active?.forecast?.temp).toBe(34);
    });
});

describe('the cursor', () => {
    it('stays between the first reading and the boundary', () => {
        const h = history();
        expect(snapToHistory(h, 0)).toBe(START);
        expect(snapToHistory(h, BOUNDARY + HOUR)).toBe(BOUNDARY);
        expect(advanceThroughHistory(h, BOUNDARY - HOUR, 50 * HOUR)).toBe(BOUNDARY);
    });

    it('lands on the nearer edge of a missing day, and the scene never blends across it', () => {
        const h = history();
        const before = GAP_FROM - HOUR;
        const after = GAP_TO + HOUR;
        expect(snapToHistory(h, GAP_FROM + 3 * HOUR)).toBe(before);
        expect(snapToHistory(h, GAP_TO - 3 * HOUR)).toBe(after);
        const session = new ReplaySession(h);
        // Three hours ahead of the last reading is missing: the future zone holds that reading.
        expect(getActiveWeatherData(new Date(before), session.weatherAt(before))?.forecast?.temp).toBe(71);
        expect(getActiveWeatherData(new Date(after), session.weatherAt(after))?.past?.temp).toBe(96);
    });

    it('may be parked anywhere, and playing from outside the range starts at its beginning', () => {
        const session = new ReplaySession(history());
        session.setRange(at('2026-06-11T00:00Z'), at('2026-06-10T00:00Z')); // either way round
        const outside = at('2026-06-07T00:00Z');
        expect(session.step(outside, 5)).toBe(outside);
        expect(session.play(outside)).toBe(at('2026-06-10T00:00Z'));
        expect(session.play(at('2026-06-10T05:00Z'))).toBe(at('2026-06-10T05:00Z'));
        expect(session.play(at('2026-06-11T00:00Z'))).toBe(at('2026-06-10T00:00Z'));
    });

    it('asks for a redraw when it stops at the end, however small the last step', () => {
        const session = new ReplaySession(history());
        session.setRange(BOUNDARY - 60_000, BOUNDARY);
        session.play(BOUNDARY - 60_000);
        session.needsDisplay = false;
        expect(session.step(BOUNDARY - 60_000, 1)).toBe(BOUNDARY);
        expect([session.playing, session.needsDisplay]).toEqual([false, true]);
    });

    it('can be driven by the time-lapse recorder without playing', () => {
        const session = new ReplaySession(history());
        expect(session.step(START, 1 / 60, 7200)).toBe(START + 120_000);
        expect(session.playing).toBe(false);
    });
});

describe('the scene', () => {
    it('takes weather and sky from the one cursor, and the live payload is left alone', () => {
        const live = /** @type {any} */ (Object.freeze({ timeline: [], current: { temp: 99 }, dailyForecast: [] }));
        const session = new ReplaySession(history());
        const astronomy = new AstronomyService();
        const look = (/** @type {string} */ iso) => {
            const state = /** @type {any} */ ({ weatherData: live, simulationTime: new Date(iso), replay: session });
            return {
                temp: getActiveWeatherData(state.simulationTime, getShownWeather(state))?.current.temp,
                sunY: astronomy.update(state.simulationTime, 52.5, 13.4, 20).sunPosition.y
            };
        };
        const noon = look('2026-06-07T11:00Z');
        const midnight = look('2026-06-07T23:00Z');
        expect([noon.temp, midnight.temp]).toEqual([35, 47]);
        expect(noon.sunY).toBeGreaterThan(10);
        expect(midnight.sunY).toBeLessThan(0);
        expect(
            getShownWeather(/** @type {any} */ ({ weatherData: live, simulationTime: new Date(), replay: null }))
        ).toBe(live);
    });

    it('shows nothing that describes now: no nowcast, air quality or alerts', () => {
        const weather = new ReplaySession(history()).weatherAt(START);
        expect(Object.keys(weather).sort()).toEqual(['current', 'location', 'timeline']);
    });
});
