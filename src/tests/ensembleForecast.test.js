import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    ENSEMBLE_CONFIG,
    applyEnsembleRanges,
    createEnsembleCache,
    loadEnsembleRanges,
    processEnsemble,
    quantile,
    summarizeMembers
} from '../net/ensembleForecast.js';
import { resetRateLimit } from '../net/openMeteoClient.js';
import { TimelineData } from '../timeline/TimelineData.js';
import {
    UNCERTAINTY_CONFIG,
    UncertaintyBand,
    temperatureScale,
    temperatureToY,
    uncertaintySpan
} from '../timeline/day-column-visuals.js';
import * as THREE from 'three';

const DATES = ['2026-06-19', '2026-06-20', '2026-06-21'];

/** @param {number} m */
const memberKey = (m) => (m === 0 ? 'temperature_2m' : `temperature_2m_member${String(m).padStart(2, '0')}`);

/**
 * 51 members. On day d, member m is 10 °C all day but for a high of
 * 20 + d + spread * (m - 25) / 25, at an hour that differs between members.
 */
function payload({ dates = DATES, members = 51, spread = 5, offset = -14400 } = {}) {
    const time = dates.flatMap((d) => Array.from({ length: 24 }, (_, h) => `${d}T${String(h).padStart(2, '0')}:00`));
    /** @type {any} */
    const hourly = { time };
    for (let m = 0; m < members; m++) {
        hourly[memberKey(m)] = time.map((_, i) => {
            const day = Math.floor(i / 24);
            return i % 24 === 12 + (m % 6) ? 20 + day + (spread * (m - 25)) / 25 : 10;
        });
    }
    return { utc_offset_seconds: offset, hourly_units: { temperature_2m: '°C' }, hourly };
}

/** @returns {any} */
const forecastDay = (date, tempMax, tempMin) => ({
    date,
    type: 'forecast',
    tempMax,
    tempMin,
    hourly: [{ time: `${date}T00:00` }, { time: `${date}T12:00` }]
});

beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    resetRateLimit();
});

describe('ensemble normalization', () => {
    it('interpolates quantiles and orders them whatever order the members come in', () => {
        expect(quantile([0, 10], 0.25)).toBe(2.5);
        expect(quantile([7], 0.9)).toBe(7);
        const values = Array.from({ length: 51 }, (_, i) => i);
        const range = summarizeMembers([...values].reverse());
        expect(range).toEqual({ low: 5, median: 25, high: 45, members: 51 });
        expect(summarizeMembers(values.slice(0, ENSEMBLE_CONFIG.minMembers - 1))).toBeNull();
    });

    it('ranges a day over each member’s own high, not over the hours', () => {
        const ranges = processEnsemble(payload());
        expect(Object.keys(ranges.daily)).toEqual(DATES);
        DATES.forEach((date, d) => {
            const { max, min } = ranges.daily[date];
            expect(max.low).toBeCloseTo(16 + d, 9);
            expect(max.median).toBeCloseTo(20 + d, 9);
            expect(max.high).toBeCloseTo(24 + d, 9);
            expect(min).toEqual({ low: 10, median: 10, high: 10, members: 51 });
        });
        // Members peak at different hours, so no single hour shows the day's range.
        expect(ranges.hourly[`${DATES[0]}T12:00`].median).toBe(10);
    });

    it('keeps every hourly range ordered', () => {
        const ranges = Object.values(processEnsemble(payload()).hourly);
        expect(ranges).toHaveLength(72);
        for (const r of ranges) expect(r.low <= r.median && r.median <= r.high).toBe(true);
    });

    it('leaves out days and members it only has part of', () => {
        const data = payload();
        // The model's horizon: every member goes null part-way through the last day.
        for (let m = 0; m < 51; m++) data.hourly[memberKey(m)].fill(null, 60);
        // One member with a hole, and one broken value.
        data.hourly[memberKey(3)][13] = null;
        data.hourly[memberKey(4)][14] = 9999;
        const ranges = processEnsemble(data);
        expect(Object.keys(ranges.daily)).toEqual(DATES.slice(0, 2));
        expect(ranges.daily[DATES[0]].max.members).toBe(49);
        expect(ranges.daily[DATES[1]].max.members).toBe(51);
        expect(ranges.hourly[`${DATES[2]}T13:00`]).toBeUndefined();
    });

    it.each([
        ['nothing', () => null],
        ['an empty object', () => ({})],
        ['an API error', () => ({ error: true, reason: 'no' })],
        ['no times', (p) => ({ ...p, hourly: { ...p.hourly, time: [] } })],
        ['no offset', (p) => ({ ...p, utc_offset_seconds: undefined })],
        ['another unit', (p) => ({ ...p, hourly_units: { temperature_2m: '°F' } })],
        ['unreadable times', (p) => ({ ...p, hourly: { ...p.hourly, time: p.hourly.time.map((_, i) => i) } })],
        ['times out of order', (p) => ({ ...p, hourly: { ...p.hourly, time: [...p.hourly.time].reverse() } })],
        ['too few members', () => payload({ members: 5 })],
        [
            'members shorter than the time axis',
            (p) => {
                for (let m = 0; m < 51; m++) p.hourly[memberKey(m)].pop();
                return p;
            }
        ],
        ['one run copied into every member', () => payload({ spread: 0 })]
    ])('rejects %s', (name, mutate) => {
        const data = mutate(payload());
        if (name === 'one run copied into every member') {
            for (let m = 1; m < 51; m++) data.hourly[memberKey(m)] = [...data.hourly.temperature_2m];
        }
        expect(processEnsemble(data)).toBeNull();
    });
});

describe('ranges in forecast terms', () => {
    it('removes the usual offset between the models and keeps the spread', () => {
        const days = DATES.map((d, i) => forecastDay(d, 23 + i, 12));
        applyEnsembleRanges(days, processEnsemble(payload()));
        days.forEach((day, i) => {
            expect(day.uncertainty.max.low).toBeCloseTo(19 + i, 9);
            expect(day.uncertainty.max.high).toBeCloseTo(27 + i, 9);
            expect(day.uncertainty.min.low).toBe(12);
        });
        // The hourly ranges stay as the ensemble has them.
        expect(days[0].hourly[0].tempRange.median).toBe(10);
    });

    it('widens to the forecast where the models really disagree', () => {
        const days = [forecastDay(DATES[0], 20, 10), forecastDay(DATES[1], 21, 10), forecastDay(DATES[2], 32, 10)];
        applyEnsembleRanges(days, processEnsemble(payload()));
        expect(days[2].uncertainty.max.high).toBe(32);
        expect(days[2].uncertainty.max.low).toBeCloseTo(18, 9);
        for (const day of days) {
            expect(day.uncertainty.max.low).toBeLessThanOrEqual(day.tempMax);
            expect(day.uncertainty.max.high).toBeGreaterThanOrEqual(day.tempMax);
        }
    });

    it('touches neither observed days, nor days without a forecast, nor days it has no range for', () => {
        const days = [
            { ...forecastDay(DATES[0], 20, 10), type: 'historical' },
            forecastDay(DATES[1], null, 10),
            forecastDay('2026-07-01', 20, 10)
        ];
        applyEnsembleRanges(days, processEnsemble(payload()));
        for (const day of days) expect(day.uncertainty).toBeUndefined();
        expect(days[0].hourly[0].tempRange).toBeUndefined();
    });
});

describe('ensemble cache', () => {
    const dates = { start: DATES[0], end: DATES[2] };

    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-06-19T12:00:00Z'));
    });

    it('asks once per location and date range, for exactly those dates', async () => {
        const fetchJSON = vi.fn(async () => payload());
        const cache = createEnsembleCache();
        const first = await loadEnsembleRanges(fetchJSON, 40.71, -74.01, dates, cache);
        expect(await loadEnsembleRanges(fetchJSON, 40.7101, -74.0099, dates, cache)).toBe(first);
        expect(fetchJSON).toHaveBeenCalledTimes(1);
        const { searchParams } = new URL(fetchJSON.mock.calls[0][0]);
        expect(searchParams.get('start_date')).toBe(dates.start);
        expect(searchParams.get('end_date')).toBe(dates.end);
        expect(searchParams.get('timezone')).toBe('auto');

        await loadEnsembleRanges(fetchJSON, 51.5, -0.13, dates, cache);
        await loadEnsembleRanges(fetchJSON, 40.71, -74.01, { start: DATES[1], end: DATES[2] }, cache);
        expect(fetchJSON).toHaveBeenCalledTimes(3);
    });

    it('refreshes after the TTL, and drops a copy too old to trust', async () => {
        const fetchJSON = vi.fn(async () => payload());
        const cache = createEnsembleCache();
        const load = () => loadEnsembleRanges(fetchJSON, 40.71, -74.01, dates, cache);
        await load();
        fetchJSON.mockRejectedValue(new Error('down'));

        vi.advanceTimersByTime(ENSEMBLE_CONFIG.ttlMs + 1000);
        expect(await load()).not.toBeNull();
        expect(fetchJSON).toHaveBeenCalledTimes(2);

        vi.advanceTimersByTime(ENSEMBLE_CONFIG.maxStaleMs);
        expect(await load()).toBeNull();
    });

    it('does not cache a payload it rejected', async () => {
        const fetchJSON = vi.fn().mockResolvedValueOnce({}).mockResolvedValueOnce(payload());
        const cache = createEnsembleCache();
        expect(await loadEnsembleRanges(fetchJSON, 1, 2, dates, cache)).toBeNull();
        expect(await loadEnsembleRanges(fetchJSON, 1, 2, dates, cache)).not.toBeNull();
    });
});

describe('the timeline with an ensemble', () => {
    const TZ = process.env.TZ;
    afterEach(() => {
        if (TZ === undefined) delete process.env.TZ;
        else process.env.TZ = TZ;
    });

    /** @param {(url: string) => any} ensemble */
    function stubNetwork(ensemble, offset = -14400) {
        const daily = (time) => ({
            time,
            temperature_2m_max: time.map(() => 22),
            temperature_2m_min: time.map(() => 11),
            temperature_2m_mean: time.map(() => 16)
        });
        const respond = (url) => {
            if (url.includes('ensemble-api')) return ensemble(url);
            if (url.includes('previous-runs') || url.includes('1991-01-01')) return {};
            if (url.includes('archive-api'))
                return { daily: daily(['2026-06-17', '2026-06-18']), hourly: { time: [] } };
            return {
                utc_offset_seconds: offset,
                daily: daily(['2026-06-18', ...DATES]),
                hourly: { time: payload().hourly.time, temperature_2m: payload().hourly.temperature_2m }
            };
        };
        vi.stubGlobal(
            'fetch',
            vi.fn(async (url) => ({ ok: true, json: async () => respond(String(url)) }))
        );
    }

    /** The plain forecast, without the fields the ensemble adds. */
    const plain = (days) =>
        days.map(({ uncertainty: _u, ...day }) => ({
            ...day,
            hourly: day.hourly.map(({ tempRange: _r, ...hour }) => hour)
        }));

    it.each([
        ['America/New_York', -14400],
        ['Pacific/Auckland', 43200],
        ['Asia/Kathmandu', 20700]
    ])('lands on the same local dates for a place in %s, whatever the browser’s zone', async (_zone, offset) => {
        const results = [];
        for (const browserZone of ['UTC', 'Pacific/Kiritimati', 'Pacific/Pago_Pago']) {
            process.env.TZ = browserZone;
            stubNetwork(() => payload({ offset }), offset);
            results.push(await new TimelineData().fetchTimelineData(40.71, -74.01));
        }
        const [days] = results;
        expect(results[1]).toEqual(days);
        expect(results[2]).toEqual(days);
        expect(days.map((d) => d.date)).toEqual(['2026-06-17', '2026-06-18', ...DATES]);
        expect(days.map((d) => !!d.uncertainty)).toEqual([false, false, true, true, true]);
        // Ensemble highs rise a degree a day against a flat 22: the middle day sits on the offset.
        expect(days[3].uncertainty.max.median).toBeCloseTo(22, 9);
        expect(days[2].uncertainty.max.median).toBeCloseTo(21, 9);
        for (const hour of days[3].hourly) {
            expect(hour.tempRange).toEqual(processEnsemble(payload()).hourly[hour.time]);
        }
    });

    it.each([
        ['malformed', () => ({ hourly: { time: 'soon' } })],
        ['in another UTC offset', () => payload({ offset: -18000 })],
        ['for other dates', () => payload({ dates: ['2026-05-01', '2026-05-02'] })],
        [
            'down',
            () => {
                throw new Error('down');
            }
        ]
    ])('keeps the plain forecast when the ensemble is %s', async (_name, ensemble) => {
        stubNetwork(() => payload());
        const withBands = await new TimelineData().fetchTimelineData(40.71, -74.01);
        stubNetwork(ensemble);
        const days = await new TimelineData().fetchTimelineData(40.71, -74.01);
        expect(days.some((d) => d.uncertainty || d.hourly.some((h) => h.tempRange))).toBe(false);
        expect(plain(days)).toEqual(plain(withBands));
    });
});

describe('uncertainty ribbons', () => {
    const scale = { min: 0, max: 30 };
    const H = 5;

    it('spans the range on the column’s own temperature scale', () => {
        const span = uncertaintySpan({ low: 16, high: 26 }, 20, scale, H);
        expect(span.bottom).toBeCloseTo(temperatureToY(16, scale, H), 9);
        expect(span.peak).toBeCloseTo(temperatureToY(20, scale, H), 9);
        expect(span.top).toBeCloseTo(temperatureToY(26, scale, H), 9);
    });

    it('draws a sure forecast thin and crisp, a doubtful one tall and faint', () => {
        const sure = uncertaintySpan({ low: 20, high: 20 }, 20, scale, H);
        const doubtful = uncertaintySpan({ low: 12, high: 28 }, 20, scale, H);
        expect(sure.top - sure.bottom).toBeCloseTo(UNCERTAINTY_CONFIG.minHeight, 9);
        expect(doubtful.top - doubtful.bottom).toBeGreaterThan(sure.top - sure.bottom);
        expect(doubtful.opacity).toBeLessThan(sure.opacity);
    });

    it('refuses a range that is inverted, broken, or misses the forecast', () => {
        expect(uncertaintySpan({ low: 22, high: 18 }, 20, scale, H)).toBeNull();
        expect(uncertaintySpan({ low: NaN, high: 25 }, 20, scale, H)).toBeNull();
        expect(uncertaintySpan({ low: 21, high: 25 }, 20, scale, H)).toBeNull();
    });

    it('stretches the shared scale to fit, and leaves it alone without an ensemble', () => {
        const day = { tempMin: 10, tempMax: 20 };
        const range = (low, high) => ({ low, high, median: (low + high) / 2, members: 51 });
        expect(temperatureScale([day])).toEqual({ min: 10, max: 20 });
        expect(temperatureScale([{ ...day, uncertainty: { max: range(17, 26), min: range(6, 12) } }])).toEqual({
            min: 6,
            max: 26
        });
    });

    it('builds one ribbon per end of the day, brightest at the forecast, and cleans up', () => {
        const parent = new THREE.Object3D();
        const uncertainty = {
            max: { low: 16, median: 21, high: 26, members: 51 },
            min: { low: 8, median: 10, high: 11, members: 51 }
        };
        const band = new UncertaintyBand({ tempMin: 10, tempMax: 20, uncertainty }, scale, parent, 1, H);
        expect(band.ribbons.map((m) => m.name)).toEqual(['UncertaintyBand.high', 'UncertaintyBand.low']);

        const { position, color } = band.ribbons[0].geometry.attributes;
        const alphaAt = new Map();
        for (let i = 0; i < position.count; i++) alphaAt.set(position.getY(i).toFixed(3), color.getW(i));
        expect(alphaAt.size).toBe(3);
        expect(alphaAt.get(temperatureToY(20, scale, H).toFixed(3))).toBe(1);
        expect(alphaAt.get(temperatureToY(26, scale, H).toFixed(3))).toBeCloseTo(UNCERTAINTY_CONFIG.edgeFade, 6);
        expect(alphaAt.get(temperatureToY(16, scale, H).toFixed(3))).toBeCloseTo(UNCERTAINTY_CONFIG.edgeFade, 6);

        const disposed = vi.fn();
        for (const mesh of band.ribbons) mesh.geometry.addEventListener('dispose', disposed);
        band.dispose();
        expect(disposed).toHaveBeenCalledTimes(2);
        expect(parent.children).toHaveLength(0);
    });
});
