import { describe, it, expect } from 'vitest';
import { LIGHTNING_CONFIG, lightningRatePerSecond, strikeDistanceKm } from '../effects/lightning-activity.js';
import { thunderDelaySeconds, thunderToneForDistance } from '../audio/gain-curves.js';

const { maxRatePerSecond, stormFloorPerSecond } = LIGHTNING_CONFIG;

describe('lightning rate', () => {
    it('falls back to the weather code without data', () => {
        expect(lightningRatePerSecond({ weatherCode: 95 })).toBe(maxRatePerSecond);
        expect(lightningRatePerSecond({ weatherCode: 63 })).toBe(0);
    });

    it('follows lightning_potential over CAPE and code', () => {
        const half = lightningRatePerSecond({ weatherCode: 63, lightningPotential: 10, cape: 3000 });
        expect(half).toBeCloseTo(maxRatePerSecond / 2, 5);
        expect(lightningRatePerSecond({ weatherCode: 63, lightningPotential: 0, cape: 3000 })).toBe(0);
        expect(lightningRatePerSecond({ weatherCode: 95, lightningPotential: 0 })).toBe(stormFloorPerSecond);
    });

    it('needs rain or a storm before CAPE alone sparks', () => {
        expect(lightningRatePerSecond({ weatherCode: 0, cape: 2500, rainIntensity: 0 })).toBe(0);
        expect(lightningRatePerSecond({ weatherCode: 63, cape: 2500, rainIntensity: 0.5 })).toBe(maxRatePerSecond);
        expect(lightningRatePerSecond({ weatherCode: 63, cape: 200, rainIntensity: 0.5 })).toBe(0);
    });
});

describe('thunder distance', () => {
    it('delays, softens and dulls a farther strike', () => {
        const near = strikeDistanceKm(0);
        const far = strikeDistanceKm(1);
        expect(thunderDelaySeconds(far)).toBeGreaterThan(thunderDelaySeconds(near));
        expect(thunderDelaySeconds(1)).toBeCloseTo(2.94, 2);
        expect(thunderToneForDistance(far).gain).toBeLessThan(thunderToneForDistance(near).gain);
        expect(thunderToneForDistance(far).cutoffHz).toBeLessThan(thunderToneForDistance(near).cutoffHz);
    });
});
