/**
 * The sky's own events in one report: the next eclipses (with what this
 * observer sees of each) and the meteor showers active now. Backs
 * `aetherDebug.getSkyEvents()`; nothing here is ever printed on screen.
 */

import {
    getLocalLunarVisibility,
    getLocalSolarCircumstances,
    getLunarShadow,
    getNextEclipses,
    getSolarObscuration
} from './eclipses.js';
import { getMeteorActivity } from './meteorShowers.js';

/**
 * @param {{date: Date|number, latitude: number, longitude: number, cloudCover?: number, lightPollution?: number, count?: number}} observer
 */
export function getSkyEvents({ date, latitude, longitude, cloudCover = 0, lightPollution = 0, count = 4 }) {
    const when = date instanceof Date ? date : new Date(date);
    const eclipses = getNextEclipses(when, count).map((eclipse) => {
        const local =
            eclipse.type === 'solar'
                ? getLocalSolarCircumstances(eclipse, latitude, longitude)
                : getLocalLunarVisibility(eclipse, latitude, longitude);
        return {
            type: eclipse.type,
            kind: eclipse.kind,
            date: eclipse.date.toISOString(),
            gamma: eclipse.gamma,
            magnitude: eclipse.magnitude,
            local
        };
    });
    const solar = getSolarObscuration(when, latitude, longitude);
    const lunar = getLunarShadow(when);
    const meteors = getMeteorActivity({ date: when, latitude, longitude, cloudCover, lightPollution });
    return {
        date: when.toISOString(),
        eclipses,
        now: { solarObscuration: solar.obscuration, lunarUmbralFraction: lunar.umbralFraction },
        meteors: {
            solarLongitudeDeg: meteors.solarLongitudeDeg,
            limitingMagnitude: meteors.limitingMagnitude,
            totalRate: meteors.totalRate,
            active: meteors.showers
        }
    };
}
