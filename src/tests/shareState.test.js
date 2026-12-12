import { describe, expect, it } from 'vitest';
import { buildShareUrl, decodeSkyState, encodeSkyState, roundForSharing, sharedPlaceName } from '../app/share-state.js';

const MOMENT = {
    latitude: 40.712776,
    longitude: -74.005974,
    time: Date.UTC(2026, 7, 12, 17, 46),
    layers: { nightSky: 2, zodiac: 1, satellites: true },
    mode: /** @type {const} */ ('clock')
};

describe('shareable sky state', () => {
    it('round-trips a moment', () => {
        const decoded = decodeSkyState(encodeSkyState(MOMENT));
        expect(decoded).toEqual({ ...MOMENT, latitude: 40.71, longitude: -74.01 });
    });

    it('never encodes the location finer than ~1 km', () => {
        const hash = encodeSkyState(MOMENT);
        expect(hash).toContain('40.71,-74.01');
        expect(hash).not.toMatch(/40\.712|74\.005|74\.006/);
        // 0.01° of latitude is ~1.1 km.
        expect(Math.abs(roundForSharing(MOMENT.latitude) - MOMENT.latitude) * 111.2).toBeLessThan(1.2);
        expect(roundForSharing(-0.001)).toBe(0);
    });

    it('rejects malformed or out-of-range links instead of guessing', () => {
        for (const bad of [
            '',
            '#other=1',
            '#sky=2;40.71,-74.01;0;0.0.0;clock',
            '#sky=1;95,0;0;0.0.0;clock',
            '#sky=1;0,0;0;3.0.0;clock',
            '#sky=1;0,0;0;0.0.0;settings',
            '#sky=1;0,0;abc;0.0.0;clock'
        ]) {
            expect(decodeSkyState(bad)).toBeNull();
        }
    });

    it('builds a link on this page, dropping ?mode (the hash carries it)', () => {
        const url = buildShareUrl(
            { ...MOMENT, mode: 'timeline' },
            {
                origin: 'https://clock.example',
                pathname: '/app/',
                search: '?mode=forecast&test=1'
            }
        );
        expect(url).toBe(`https://clock.example/app/?test=1${encodeSkyState({ ...MOMENT, mode: 'timeline' })}`);
    });

    it('names a shared place by its rounded coordinates only', () => {
        expect(sharedPlaceName(-33.87, 151.21)).toBe('33.87°S, 151.21°E');
    });
});
