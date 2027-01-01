import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ui = vi.hoisted(() => ({ showToast: vi.fn(), updateWeatherDisplay: vi.fn(), drawSparkline: vi.fn() }));
vi.mock('../ui.js', () => ui);
// The bar is DOM and canvas; e2e/replay.e2e.js drives the real one.
vi.mock('../replay/ReplayBar.js', () => ({
    ReplayBar: class {
        setSession() {}
        setRetrying() {}
        setCursor() {}
        refresh() {}
        dispose() {}
    }
}));

const { ReplayController } = await import('../replay/ReplayController.js');
const { getActiveWeatherData, getShownWeather } = await import('../weather-simulation.js');

const HOUR = 3600_000;
const NOW = Date.parse('2026-11-04T15:00Z');

/** New York, 14 days around the end of daylight saving time; 30 October is missing. */
function reply(url) {
    const archive = String(url).includes('archive-api');
    const from = archive ? Date.parse('2026-10-22T04:00Z') : Date.parse('2026-11-02T05:00Z');
    const to = archive ? Date.parse('2026-11-05T04:00Z') : Date.parse('2026-11-06T04:00Z');
    const missing = (t) => t >= Date.parse('2026-10-30T04:00Z') && t < Date.parse('2026-10-31T04:00Z');
    const time = [];
    for (let t = from; t <= to; t += HOUR) time.push(t / 1000);
    const column = (value) => time.map((t) => (missing(t * 1000) ? null : value));
    return {
        timezone: 'America/New_York',
        utc_offset_seconds: -18000,
        hourly: {
            time,
            temperature_2m: column(3),
            weather_code: column(71),
            cloud_cover: column(90),
            wind_speed_10m: column(9)
        }
    };
}

function setup() {
    const liveWeather = { location: 'New York', current: { temp: 20 }, timeline: [], dailyForecast: [{ date: 'x' }] };
    const state = /** @type {any} */ ({
        weatherData: liveWeather,
        simulationTime: new Date(NOW - 2 * HOUR),
        isTimeWarping: false,
        isTimeFrozen: false,
        reducedMotion: false
    });
    const weatherService = /** @type {any} */ ({
        latitude: 40.71,
        longitude: -74.01,
        location: 'New York',
        fetchJSON: vi.fn(async (url) => reply(url))
    });
    const modeController = /** @type {any} */ ({ getMode: () => 'clock', isTransitioning: false, locked: false });
    const groundEffects = { accumulator: { lastSimTimeMs: 1, snowDepth: 0.4, wetnessRemaining: 7 } };
    const controller = new ReplayController({ state, weatherService, groundEffects, modeController });
    /** What AnimationController.update() does to the replay each frame. */
    const frame = (seconds = 1 / 60) => {
        const { replay } = state;
        state.simulationTime = new Date(replay.step(state.simulationTime.getTime(), seconds));
        replay.onFrame(getActiveWeatherData(state.simulationTime, getShownWeather(state)));
    };
    return { controller, state, weatherService, modeController, groundEffects, liveWeather, frame };
}

beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const classList = { add() {}, remove() {}, toggle() {} };
    vi.stubGlobal('window', new EventTarget());
    vi.stubGlobal('document', Object.assign(new EventTarget(), { body: { classList } }));
    Object.values(ui).forEach((fn) => fn.mockClear());
});

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('the live clock', () => {
    it('comes back where it would have been, with its weather, forecast and ground untouched', async () => {
        const { controller, state, groundEffects, liveWeather, frame } = setup();
        const snapshot = JSON.stringify(liveWeather);
        expect(await controller.open()).toBe(true);
        controller.move('cursor', NOW - 100 * HOUR);
        frame();
        groundEffects.accumulator.snowDepth = 1;
        vi.setSystemTime(NOW + 60_000);
        controller.close();

        expect(state.replay).toBeNull();
        expect(state.simulationTime.getTime()).toBe(NOW - 2 * HOUR + 60_000);
        expect(state.weatherData).toBe(liveWeather);
        expect(JSON.stringify(liveWeather)).toBe(snapshot);
        expect(groundEffects.accumulator).toEqual({ lastSimTimeMs: 1, snowDepth: 0.4, wetnessRemaining: 7 });
        expect(ui.updateWeatherDisplay).toHaveBeenLastCalledWith(liveWeather, expect.anything());
    });

    it('keeps a held or warped clock as it was; reduced motion ends a warp', async () => {
        for (const [key, reducedMotion, restored] of /** @type {const} */ ([
            ['isTimeFrozen', false, true],
            ['isTimeWarping', false, true],
            ['isTimeWarping', true, false]
        ])) {
            const { controller, state } = setup();
            state[key] = true;
            await controller.open();
            expect(state.isTimeWarping).toBe(false);
            state.reducedMotion = reducedMotion;
            vi.setSystemTime(NOW + 60_000);
            controller.close();
            vi.setSystemTime(NOW);
            expect(state[key]).toBe(restored);
            expect(state.simulationTime.getTime()).toBe(NOW - 2 * HOUR);
        }
    });

    it('goes to the present after a shared moment; one older than the history does not open', async () => {
        const { controller, state } = setup();
        state.isTimeFrozen = true;
        expect(await controller.open({ at: NOW - 400 * 24 * HOUR, toPresent: true })).toBe(false);
        const at = NOW - 200 * HOUR;
        expect(await controller.open({ at, toPresent: true })).toBe(true);
        expect(state.simulationTime.getTime()).toBe(at);
        controller.close();
        expect(state.simulationTime.getTime()).toBe(NOW);
        expect(state.isTimeFrozen).toBe(false);
    });
});

describe('requests', () => {
    it('two cover any amount of scrubbing, playing and reopening', async () => {
        const { controller, weatherService, frame } = setup();
        await Promise.all([controller.open(), controller.open()]);
        for (let i = 0; i < 300; i++) {
            controller.move('cursor', NOW - i * HOUR);
            frame();
        }
        controller.togglePlay();
        for (let i = 0; i < 300; i++) frame(0.1);
        controller.close();
        await controller.open({ date: '2026-11-01' });
        expect(weatherService.fetchJSON).toHaveBeenCalledTimes(2);
    });

    it('a failure says so and leaves the clock alone', async () => {
        const { controller, state, weatherService } = setup();
        weatherService.fetchJSON.mockRejectedValue(new Error('down'));
        expect(await controller.open()).toBe(false);
        expect(state.replay).toBeUndefined();
        expect(ui.showToast).toHaveBeenCalledTimes(1);
    });
});

describe('a day', () => {
    it('is the location’s own, 25 hours long when the clocks go back', async () => {
        const { controller } = setup();
        await controller.open({ date: '2026-11-01' });
        const { from, to, cursor } = /** @type {any} */ (controller.getState());
        expect(from.toISOString()).toBe('2026-11-01T04:00:00.000Z');
        expect(to.getTime() - from.getTime()).toBe(25 * HOUR);
        expect(cursor).toEqual(from);
    });

    it('without readings, or outside the window, is refused', async () => {
        const { controller, state } = setup();
        for (const date of ['2026-10-30', '2026-10-01', '2026-11-05']) {
            expect(await controller.open({ date })).toBe(false);
        }
        expect(state.replay).toBeUndefined();
        expect(ui.showToast).toHaveBeenCalledTimes(3);
    });
});

describe('closing by itself', () => {
    it('happens when the place changes or another mode opens', async () => {
        const first = setup();
        await first.controller.open();
        first.weatherService.latitude = 51.5;
        first.frame();
        expect(first.state.replay).toBeNull();

        const second = setup();
        await second.controller.open();
        window.dispatchEvent(Object.assign(new Event('modechange'), { detail: { mode: 'forecast' } }));
        expect(second.state.replay).toBeNull();
    });

    it('waits while a time-lapse records', async () => {
        const { controller, state, modeController, weatherService, frame } = setup();
        await controller.open();
        modeController.locked = true;
        weatherService.latitude = 51.5;
        frame();
        controller.close();
        expect(state.replay).toBeTruthy();
    });

    it('is not needed if the user moved on before the history arrived', async () => {
        const { controller, state, weatherService } = setup();
        const opening = controller.open();
        weatherService.latitude = 51.5;
        expect(await opening).toBe(false);
        expect(state.replay).toBeUndefined();
    });
});

it('does not play under reduced motion, but can be scrubbed', async () => {
    const { controller, state, frame } = setup();
    await controller.open();
    controller.togglePlay();
    state.reducedMotion = true;
    frame();
    expect(controller.getState()?.playing).toBe(false);
    controller.togglePlay();
    expect(controller.getState()?.playing).toBe(false);
    controller.move('cursor', NOW - 10 * HOUR);
    expect(state.simulationTime.getTime()).toBe(NOW - 10 * HOUR);
});

it('an end of the range pushes the other rather than crossing it', async () => {
    const { controller } = setup();
    await controller.open();
    controller.move('to', NOW - 100 * HOUR);
    const { from, to } = /** @type {any} */ (controller.getState());
    expect([from.getTime(), to.getTime()]).toEqual([NOW - 100 * HOUR, NOW - 100 * HOUR]);
});
