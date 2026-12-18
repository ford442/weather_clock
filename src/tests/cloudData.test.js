import { describe, it, expect } from 'vitest';
import {
    CLOUD_LAYER_VARIABLES,
    UPPER_AIR_VARIABLES,
    fetchWeatherSnapshot,
    parseCloudFields,
    parseHourlyPoint
} from '../weather/fetch.js';
import { getWeatherAtTime, interpolateCloudFields, lerpAngle } from '../weather-simulation.js';

/** Hourly block with the surface columns plus the #194 layer / upper-air columns. */
function hourlyBlock(times) {
    const n = times.length;
    const fill = (v) => Array.from({ length: n }, (_, i) => (typeof v === 'function' ? v(i) : v));
    return {
        time: times,
        temperature_2m: fill(20),
        weather_code: fill(3),
        cloud_cover: fill(80),
        wind_speed_10m: fill(10),
        cloud_cover_low: fill((i) => 10 * i),
        cloud_cover_mid: fill(40),
        cloud_cover_high: fill((i) => (i === 1 ? null : 5)),
        dew_point_2m: fill(12),
        freezing_level_height: fill(2800),
        wind_speed_850hPa: fill(30),
        wind_direction_850hPa: fill(270),
        wind_speed_500hPa: fill(55),
        wind_direction_500hPa: fill(250),
        wind_speed_250hPa: fill(140),
        wind_direction_250hPa: fill(240)
    };
}

describe('cloud-layer request variables', () => {
    it('asks the forecast for the layer split, dew point, freezing level and three winds aloft', () => {
        for (const name of ['cloud_cover_low', 'cloud_cover_mid', 'cloud_cover_high', 'dew_point_2m']) {
            expect(CLOUD_LAYER_VARIABLES.split(',')).toContain(name);
        }
        for (const level of ['850hPa', '500hPa', '250hPa']) {
            expect(UPPER_AIR_VARIABLES).toContain(`wind_speed_${level}`);
            expect(UPPER_AIR_VARIABLES).toContain(`wind_direction_${level}`);
        }
        expect(UPPER_AIR_VARIABLES).toContain('freezing_level_height');
    });
});

describe('parseCloudFields', () => {
    const hourly = hourlyBlock(['2026-12-18T00:00', '2026-12-18T01:00', '2026-12-18T02:00']);

    it('maps every column onto its snapshot field', () => {
        expect(parseCloudFields(hourly, 2)).toEqual({
            cloudCoverLow: 20,
            cloudCoverMid: 40,
            cloudCoverHigh: 5,
            dewPoint: 12,
            freezingLevel: 2800,
            windSpeed850: 30,
            windDirection850: 270,
            windSpeed500: 55,
            windDirection500: 250,
            windSpeed250: 140,
            windDirection250: 240
        });
    });

    it('leaves out null hours and absent columns instead of writing 0', () => {
        const fields = parseCloudFields(hourly, 1);
        expect(fields).not.toHaveProperty('cloudCoverHigh');
        expect(parseCloudFields({ time: ['x'], cloud_cover: [50] }, 0)).toEqual({});
        expect(parseCloudFields(null, 0)).toEqual({});
    });

    it('rides along on every parsed hourly point', () => {
        const point = parseHourlyPoint(hourly, 0);
        expect(point.cloudCoverLow).toBe(0);
        expect(point.windSpeed250).toBe(140);
    });
});

describe('fetchWeatherSnapshot cloud layers', () => {
    it('fills current, past, forecast and timeline from the layer columns', async () => {
        const now = new Date('2026-12-18T12:00:00Z');
        const times = Array.from({ length: 24 }, (_, i) => new Date(Date.UTC(2026, 11, 18, i)).toISOString());
        const forecast = {
            current: { temperature_2m: 20, weather_code: 3, cloud_cover: 80, wind_speed_10m: 10 },
            hourly: hourlyBlock(times)
        };
        const archive = {
            hourly: {
                time: times,
                temperature_2m: Array(24).fill(18),
                weather_code: Array(24).fill(2),
                cloud_cover: Array(24).fill(40),
                wind_speed_10m: Array(24).fill(8),
                cloud_cover_low: Array(24).fill(15),
                cloud_cover_mid: Array(24).fill(25),
                cloud_cover_high: Array(24).fill(60),
                dew_point_2m: Array(24).fill(9)
            }
        };
        /** @type {string[]} */
        const urls = [];
        const fetchJSON = async (/** @type {string|URL} */ url) => {
            urls.push(String(url));
            return String(url).includes('archive') ? archive : forecast;
        };

        const snap = await fetchWeatherSnapshot(fetchJSON, 40.7, -74, now);

        expect(urls[0]).toContain('cloud_cover_low');
        expect(urls[0]).toContain('wind_speed_250hPa');
        // ERA5 on Open-Meteo has the layer split but no pressure levels.
        expect(urls[1]).toContain('cloud_cover_high');
        expect(urls[1]).not.toContain('hPa');

        expect(snap.timeline[5].cloudCoverLow).toBe(50);
        expect(snap.current.cloudCoverLow).toBe(120); // hour 12 → 10 × 12
        expect(snap.current.windDirection500).toBe(250);
        expect(snap.forecast.cloudCoverLow).toBe(150); // +3 h
        expect(snap.past.cloudCoverHigh).toBe(60);
        expect(snap.past.dewPoint).toBe(9);
        expect(snap.past).not.toHaveProperty('windSpeed850');
    });
});

describe('cloud-field interpolation', () => {
    it('lerps scalars, goes the short way round for bearings, and holds one-sided fields', () => {
        const out = interpolateCloudFields(
            { cloudCoverLow: 0, windDirection250: 350, dewPoint: 10 },
            { cloudCoverLow: 100, windDirection250: 10, freezingLevel: 3000 },
            0.25
        );
        expect(out.cloudCoverLow).toBe(25);
        expect(out.windDirection250).toBeCloseTo(355, 6);
        expect(out.dewPoint).toBe(10);
        expect(out.freezingLevel).toBe(3000);
        expect(out).not.toHaveProperty('cloudCoverHigh');
    });

    it('lerpAngle wraps into [0, 360)', () => {
        expect(lerpAngle(350, 10, 0.75)).toBeCloseTo(5, 6);
        expect(lerpAngle(10, 350, 0.75)).toBeCloseTo(355, 6);
        expect(lerpAngle(90, 90, 0.5)).toBe(90);
    });

    it('getWeatherAtTime carries the layer split through the timeline', () => {
        const t0 = new Date('2026-12-18T10:00:00Z');
        const t1 = new Date('2026-12-18T11:00:00Z');
        const timeline = [
            { time: t0, weatherCode: 3, cloudCover: 100, cloudCoverLow: 100, cloudCoverMid: 0 },
            { time: t1, weatherCode: 1, cloudCover: 30, cloudCoverLow: 0, cloudCoverMid: 60 }
        ];
        const mid = getWeatherAtTime(new Date('2026-12-18T10:30:00Z'), timeline);
        expect(mid?.cloudCoverLow).toBe(50);
        expect(mid?.cloudCoverMid).toBe(30);
        // A timeline without the columns stays without them (no fake 0 %).
        const bare = getWeatherAtTime(t0, [
            { time: t0, weatherCode: 1, cloudCover: 20 },
            { time: t1, weatherCode: 1, cloudCover: 20 }
        ]);
        expect(bare).not.toHaveProperty('cloudCoverLow');
    });
});
