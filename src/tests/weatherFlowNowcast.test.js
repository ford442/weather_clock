import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { WeatherService } from '../weather.js';
import { getRateLimitRemainingMs, resetRateLimit } from '../net/openMeteoClient.js';

vi.mock('../ui.js', () => ({
    updateWeatherDisplay: vi.fn(),
    updateUnitButton: vi.fn(),
    showLocationNotice: vi.fn(),
    drawSparkline: vi.fn(),
    showToast: vi.fn(),
    updateAirQualityDisplay: vi.fn(),
    updateAlertBanner: vi.fn(),
    updateHealthPanel: vi.fn(),
    setWeatherStatus: vi.fn(),
    getAdvancedTabAvailability: vi.fn(),
    setAdvancedTabAvailability: vi.fn()
}));
vi.mock('../app/prefs.js', () => ({ loadPreferences: vi.fn(), savePreferences: vi.fn() }));

const { createWeatherFlow } = await import('../app/weather-flow.js');

const NOWCAST = {
    minutely_15: {
        time: ['2026-06-19T14:15', '2026-06-19T14:30'],
        precipitation: [0, 1],
        rain: [0, 1]
    }
};

beforeEach(() => {
    resetRateLimit();
    vi.stubGlobal('document', { getElementById: () => null });
    vi.stubGlobal('window', { addEventListener: vi.fn() });
    vi.stubGlobal('navigator', { onLine: true });
    global.fetch = vi.fn();
});

afterEach(() => {
    vi.unstubAllGlobals();
});

function setup() {
    const service = new WeatherService();
    service.setManualLocation(40.71, -74.01, 'New York');
    service.fetchWeather = vi.fn(async () => ({ location: 'New York', timeline: [], current: {} }));
    service.getDailyForecast = vi.fn(async () => []);
    service.fetchAirQuality = vi.fn(async () => null);
    service.fetchAlerts = vi.fn(async () => []);
    const state = { weatherData: null, isDebugMode: false, simulationTime: new Date() };
    const flow = createWeatherFlow({ state, weatherService: service, groundEffects: { setLatitude: vi.fn() } });
    return { service, state, flow };
}

const ok = (body) => ({ ok: true, json: async () => body });

describe('nowcast in the weather flow', () => {
    it('shares the one-fetch-at-a-time guard', async () => {
        const { service, state, flow } = setup();
        let release;
        fetch.mockReturnValueOnce(new Promise((resolve) => (release = resolve)));

        const first = flow.refreshWeather();
        await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
        await flow.refreshWeather(); // dropped: the nowcast is still in flight
        expect(service.fetchWeather).toHaveBeenCalledTimes(1);
        expect(fetch).toHaveBeenCalledTimes(1);

        release(ok(NOWCAST));
        await first;
        expect(state.weatherData.nowcast.pieces.length).toBeGreaterThan(0);
    });

    it('keeps the held nowcast when a refresh cannot get a new one', async () => {
        const { state, flow } = setup();
        fetch.mockResolvedValueOnce(ok(NOWCAST));
        await flow.refreshWeather();
        const held = state.weatherData.nowcast;

        fetch.mockRejectedValueOnce(new Error('down'));
        await flow.refreshWeather();
        expect(state.weatherData.nowcast).toBe(held);
    });

    it('drops the held nowcast on a move', async () => {
        const { service, state, flow } = setup();
        fetch.mockResolvedValueOnce(ok(NOWCAST));
        await flow.refreshWeather();

        service.setManualLocation(51.5, -0.13, 'London');
        fetch.mockRejectedValueOnce(new Error('down'));
        await flow.refreshWeather();
        expect(state.weatherData.nowcast).toBeUndefined();
    });

    it('shares the Open-Meteo rate limit: a 429 pauses every later request', async () => {
        const { service, state, flow } = setup();
        fetch.mockResolvedValueOnce({ ok: false, status: 429, headers: { get: () => '30' } });
        await flow.refreshWeather();
        expect(getRateLimitRemainingMs()).toBeGreaterThan(0);
        expect(state.weatherData.nowcast).toBeUndefined();

        expect(await service.fetchNowcast()).toBeNull();
        expect(fetch).toHaveBeenCalledTimes(1);
    });
});
