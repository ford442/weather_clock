/**
 * Meteor showers: which are active, where their radiants sit, and how many
 * meteors an observer can actually expect per hour. Pure math, no Three.js.
 *
 * Data: `data/meteor-showers.json`, the IMO working list's major and moderate
 * showers (radiant RA/Dec at peak, peak solar longitude λ☉, ZHR, activity
 * window, and the population index r). Activity follows the usual
 * exponential profile ZHR(λ) = ZHRmax · 10^(−b·|λ − λmax|).
 *
 * The observed hourly rate is the classic reduction run backwards:
 *     HR = ZHR · sin(h_radiant) · r^(LM − 6.5) · (1 − cloud)
 * with the limiting magnitude LM pulled down by skyglow, the Moon (its
 * illuminated fraction × how high it is), and twilight. Daylight, a radiant
 * below the horizon, or a full overcast make it exactly zero.
 */

import showerData from './data/meteor-showers.json';
import { DEG, RAD_TO_DEG, julianCenturies, localSiderealTime, precessFromJ2000 } from './celestialCoordinates.js';
import { getSunMoonGeocentric } from './eclipses.js';
import { getSunEclipticLongitudeDeg } from './zodiac.js';

/**
 * @typedef {object} MeteorShower
 * @property {string} id - IMO three-letter code.
 * @property {string} name
 * @property {number} raDeg - Radiant RA at peak, J2000.
 * @property {number} decDeg
 * @property {number} peakSolarLongitude - λ☉ of maximum, degrees (J2000).
 * @property {number} zhr - Zenithal hourly rate at maximum.
 * @property {number} b - Profile slope, per degree of λ☉.
 * @property {number} start - λ☉ at which activity begins.
 * @property {number} end - λ☉ at which it ends.
 * @property {number} velocityKms
 * @property {number} r - Population index.
 */

/**
 * @typedef {object} MeteorObserver
 * @property {Date|number} date
 * @property {number} latitude
 * @property {number} longitude
 * @property {number} [cloudCover] - 0…100
 * @property {number} [lightPollution] - 0…1
 */

/**
 * @typedef {object} ActiveShower
 * @property {string} id
 * @property {string} name
 * @property {number} zhr - ZHR at this solar longitude.
 * @property {number} rate - Expected visible meteors per hour for the observer.
 * @property {number} radiantAltitudeDeg
 * @property {number} raRad - Radiant, equinox of date.
 * @property {number} decRad
 * @property {number} velocityKms
 */

export const METEOR_CONFIG = {
    /** Naked-eye limit under a perfect sky. */
    darkSkyLimitingMagnitude: 6.5,
    /** Magnitudes lost to full skyglow (lightPollution = 1). */
    skyglowMagnitudes: 3.2,
    /** Magnitudes a high full moon costs. */
    moonMagnitudes: 1.8,
    /** Sun altitude (deg) above which no meteor is seen at all. */
    daylightSunAltitudeDeg: -6,
    /** Sun altitude where twilight stops costing magnitudes. */
    darkSunAltitudeDeg: -18,
    /** Cloud cover (%) at and above which the rate is zero. */
    overcastPercent: 95
};

/** @type {readonly MeteorShower[]} */
export const METEOR_SHOWERS = Object.freeze(/** @type {MeteorShower[]} */ (showerData.showers));

/**
 * Signed shortest angular difference a − b in degrees, in [−180, 180).
 * @param {number} a
 * @param {number} b
 */
function deltaDeg(a, b) {
    return ((((a - b) % 360) + 540) % 360) - 180;
}

/**
 * Is λ inside [start, end] (the window may wrap past 360°)?
 * @param {number} lambda
 * @param {number} start
 * @param {number} end
 */
function inWindow(lambda, start, end) {
    return start <= end ? lambda >= start && lambda <= end : lambda >= start || lambda <= end;
}

/**
 * ZHR of one shower at a solar longitude.
 * @param {MeteorShower} shower
 * @param {number} solarLongitudeDeg
 * @returns {number}
 */
export function showerZhrAt(shower, solarLongitudeDeg) {
    if (!inWindow(solarLongitudeDeg, shower.start, shower.end)) return 0;
    const offset = Math.abs(deltaDeg(solarLongitudeDeg, shower.peakSolarLongitude));
    return shower.zhr * Math.pow(10, -shower.b * offset);
}

/**
 * The instant the Sun reaches a shower's peak solar longitude in a given year.
 * The table's λ☉ is J2000; the Sun's longitude here is of date, so the
 * precession since 2000 (~50″/yr) is added first.
 * @param {MeteorShower} shower
 * @param {number} year
 * @returns {Date}
 */
export function getShowerPeakDate(shower, year) {
    const precessionDeg = (50.29 / 3600) * (year - 2000);
    const target = (shower.peakSolarLongitude + precessionDeg) % 360;
    // The Sun moves ~0.9856°/day from λ = 0 near March 20.
    const equinox = Date.UTC(year, 2, 20);
    let ms = equinox + ((((target % 360) + 360) % 360) / 0.9856) * 86400000;
    // λ ≥ ~285° falls in January–March of the same calendar year.
    if (ms >= Date.UTC(year + 1, 0, 1)) ms -= 365.2422 * 86400000;
    for (let i = 0; i < 6; i++) {
        const error = deltaDeg(getSunEclipticLongitudeDeg(ms), target);
        ms -= (error / 0.9856) * 86400000;
    }
    return new Date(ms);
}

/**
 * The limiting magnitude implied by skyglow, the Moon, and twilight.
 * @param {{lightPollution?: number, moonIllumination?: number, moonAltitudeDeg?: number, sunAltitudeDeg?: number}} sky
 * @returns {number}
 */
export function limitingMagnitude({
    lightPollution = 0,
    moonIllumination = 0,
    moonAltitudeDeg = -90,
    sunAltitudeDeg = -90
}) {
    const cfg = METEOR_CONFIG;
    let lm = cfg.darkSkyLimitingMagnitude - cfg.skyglowMagnitudes * Math.max(0, Math.min(1, lightPollution));
    if (moonAltitudeDeg > 0) {
        lm -=
            cfg.moonMagnitudes *
            Math.max(0, Math.min(1, moonIllumination)) *
            Math.sqrt(Math.sin(moonAltitudeDeg * DEG));
    }
    if (sunAltitudeDeg > cfg.darkSunAltitudeDeg) {
        const t = (sunAltitudeDeg - cfg.darkSunAltitudeDeg) / (cfg.daylightSunAltitudeDeg - cfg.darkSunAltitudeDeg);
        lm -= 3.5 * Math.max(0, Math.min(1, t));
    }
    return lm;
}

/**
 * Altitude (deg) of an equatorial direction for an observer.
 * @param {number} ra
 * @param {number} dec
 * @param {number} lst
 * @param {number} latitudeDeg
 */
function altitudeDeg(ra, dec, lst, latitudeDeg) {
    const phi = latitudeDeg * DEG;
    const s = Math.sin(phi) * Math.sin(dec) + Math.cos(phi) * Math.cos(dec) * Math.cos(lst - ra);
    return Math.asin(Math.max(-1, Math.min(1, s))) * RAD_TO_DEG;
}

/**
 * Sun and Moon altitude and the Moon's illuminated fraction, from the same
 * ephemeris the eclipses use.
 * @param {Date|number} date
 * @param {number} latitudeDeg
 * @param {number} longitudeDeg
 */
function sunMoonSky(date, latitudeDeg, longitudeDeg) {
    const { sun, moon } = getSunMoonGeocentric(date);
    const lst = localSiderealTime(date, longitudeDeg);
    const toRaDec = (/** @type {{x:number,y:number,z:number}} */ v) => {
        const r = Math.hypot(v.x, v.y, v.z);
        return { ra: Math.atan2(v.y, v.x), dec: Math.asin(v.z / r), r };
    };
    const s = toRaDec(sun);
    const m = toRaDec(moon);
    const cosElong = (sun.x * moon.x + sun.y * moon.y + sun.z * moon.z) / (s.r * m.r);
    return {
        sunAltitudeDeg: altitudeDeg(s.ra, s.dec, lst, latitudeDeg),
        moonAltitudeDeg: altitudeDeg(m.ra, m.dec, lst, latitudeDeg) - 0.95,
        moonIllumination: (1 - cosElong) / 2,
        lst
    };
}

/**
 * Every shower active at this instant, with the observer's expected rate.
 * @param {MeteorObserver} observer
 * @returns {{solarLongitudeDeg: number, limitingMagnitude: number, sunAltitudeDeg: number, showers: ActiveShower[], totalRate: number}}
 */
export function getMeteorActivity(observer) {
    const date = observer.date instanceof Date ? observer.date.getTime() : Number(observer.date);
    const latitude = Number(observer.latitude) || 0;
    const longitude = Number(observer.longitude) || 0;
    const cloud = Math.max(0, Math.min(100, Number(observer.cloudCover) || 0));
    // The table is J2000; compare in J2000 by removing precession of date.
    const precessionDeg = (50.29 / 3600) * (new Date(date).getUTCFullYear() - 2000);
    const solarLongitudeDeg = (getSunEclipticLongitudeDeg(date) - precessionDeg + 360) % 360;
    const sky = sunMoonSky(date, latitude, longitude);
    const lm = limitingMagnitude({ lightPollution: observer.lightPollution ?? 0, ...sky });
    const dark = sky.sunAltitudeDeg < METEOR_CONFIG.daylightSunAltitudeDeg && cloud < METEOR_CONFIG.overcastPercent;
    const clearFraction = 1 - cloud / 100;
    const centuries = julianCenturies(date);

    /** @type {ActiveShower[]} */
    const showers = [];
    let totalRate = 0;
    for (const shower of METEOR_SHOWERS) {
        const zhr = showerZhrAt(shower, solarLongitudeDeg);
        if (zhr < 0.5) continue;
        const { ra, dec } = precessFromJ2000(shower.raDeg * DEG, shower.decDeg * DEG, centuries);
        const radiantAltitudeDeg = altitudeDeg(ra, dec, sky.lst, latitude);
        const rate =
            dark && radiantAltitudeDeg > 0
                ? zhr * Math.sin(radiantAltitudeDeg * DEG) * Math.pow(shower.r, lm - 6.5) * clearFraction
                : 0;
        totalRate += rate;
        showers.push({
            id: shower.id,
            name: shower.name,
            zhr,
            rate,
            radiantAltitudeDeg,
            raRad: ra,
            decRad: dec,
            velocityKms: shower.velocityKms
        });
    }
    return { solarLongitudeDeg, limitingMagnitude: lm, sunAltitudeDeg: sky.sunAltitudeDeg, showers, totalRate };
}
