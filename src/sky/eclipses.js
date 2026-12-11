/**
 * Solar and lunar eclipses: when they happen, how deep they go, and what one
 * observer actually sees. Pure math on plain numbers, no Three.js, no DOM.
 *
 * Two halves:
 *  - **Global search** (Meeus, *Astronomical Algorithms* ch. 54): from the
 *    lunation number k, the instant of greatest eclipse (TD), γ (the shadow
 *    axis's least distance from Earth's centre, in Earth radii), u (the umbral
 *    cone's radius in the fundamental plane), and the eclipse magnitude. Good
 *    to well under a minute against NASA's Besselian-element canon for the
 *    21st century.
 *  - **Local circumstances**: the topocentric Sun and Moon at any instant
 *    (Moon from a truncated ELP-2000/82 in longitude, latitude, and distance,
 *    with the observer's parallax applied), so the obscured fraction of the
 *    solar disk, the four contacts, and whether the Sun is up are computed for
 *    the place on screen rather than read off a map. For lunar eclipses the
 *    geometry is geocentric (every observer with the Moon up sees the same
 *    shadow): the Earth's umbra/penumbra radii with Danjon's 1/85 enlargement.
 *
 * Times: the search works in Terrestrial Dynamical Time and converts to UT with
 * Espenak & Meeus' ΔT polynomial for 2005–2050 (outside that, a long-term
 * parabola); the error that adds is a few seconds.
 */

import {
    DEG,
    RAD_TO_DEG,
    eclipticToEquatorial,
    julianCenturies,
    localSiderealTime,
    meanObliquity,
    precessFromJ2000
} from './celestialCoordinates.js';
import { getSunEquatorial } from './planets.js';
import { getMoonEclipticLongitudeDeg } from './zodiac.js';

/** @typedef {'solar'|'lunar'} EclipseType */
/** @typedef {'total'|'annular'|'hybrid'|'partial'|'penumbral'} EclipseKind */

/**
 * One eclipse, as the global search finds it.
 * @typedef {object} EclipseEvent
 * @property {EclipseType} type
 * @property {EclipseKind} kind
 * @property {Date} date - Greatest eclipse, UT.
 * @property {number} jde - Greatest eclipse, Julian Ephemeris Day (TD).
 * @property {number} gamma - Least distance of the shadow axis from Earth's centre, Earth radii.
 * @property {number} u - Radius of the umbral cone in the fundamental plane, Earth radii.
 * @property {number} magnitude - Solar: fraction of the Sun's diameter covered at greatest eclipse (max over Earth). Lunar: umbral magnitude (penumbral for a penumbral eclipse).
 * @property {number} [penumbralMagnitude] - Lunar only.
 * @property {{partialMin: number, totalMin: number, penumbralMin: number}} [semiDurations] - Lunar only, minutes.
 */

/**
 * What one observer sees of a solar eclipse.
 * @typedef {object} LocalSolarEclipse
 * @property {boolean} visible - Some of the eclipse happens with the Sun above the horizon.
 * @property {Date|null} maxDate - Local maximum (UT).
 * @property {number} obscuration - Peak fraction of the solar disk's area covered, 0…1.
 * @property {number} magnitude - Peak fraction of the solar diameter covered.
 * @property {number} sunAltitudeDeg - Sun's altitude at the local maximum.
 * @property {{c1: Date|null, c2: Date|null, c3: Date|null, c4: Date|null}} contacts
 */

/** Tuning and physical constants. */
export const ECLIPSE_CONFIG = {
    earthRadiusKm: 6378.14,
    /** Moon radius / Earth equatorial radius (IAU k). */
    moonRadiusEarthRadii: 0.2725076,
    /** Solar radius in km. */
    sunRadiusKm: 696000,
    auKm: 149597870.7,
    /** Danjon's enlargement of the Earth's shadow by the atmosphere. */
    shadowEnlargement: 1.0 + 1 / 85,
    /** Geocentric Sun–Moon (or Moon–shadow) separation beyond which nothing is checked further, degrees. */
    quickRejectDeg: 2.0,
    /** Scan step for local contacts, minutes. */
    scanStepMin: 1,
    /** Half-window searched around greatest eclipse for local contacts, hours. */
    scanHalfWindowHours: 4
};

const SYNODIC_MONTH = 29.530588861;
const MS_PER_DAY = 86400000;

/**
 * ΔT = TT − UT in seconds (Espenak & Meeus 2006 polynomials).
 * @param {number} year - Decimal year.
 * @returns {number}
 */
export function deltaTSeconds(year) {
    if (year >= 2005 && year < 2050) {
        const t = year - 2000;
        return 62.92 + 0.32217 * t + 0.005589 * t * t;
    }
    if (year >= 1986 && year < 2005) {
        const t = year - 2000;
        return (
            63.86 + 0.3345 * t - 0.060374 * t * t + 0.0017275 * t ** 3 + 0.000651814 * t ** 4 + 0.00002373599 * t ** 5
        );
    }
    const u = (year - 1820) / 100;
    return -20 + 32 * u * u;
}

/**
 * @param {Date|number} date
 * @returns {number} Decimal year.
 */
function decimalYear(date) {
    const ms = date instanceof Date ? date.getTime() : Number(date);
    return 1970 + ms / (365.2425 * MS_PER_DAY);
}

/**
 * @param {number} jde
 * @returns {Date} UT
 */
function jdeToDate(jde) {
    const approxMs = (jde - 2440587.5) * MS_PER_DAY;
    return new Date(approxMs - deltaTSeconds(decimalYear(approxMs)) * 1000);
}

/**
 * @param {Date|number} date - UT
 * @returns {number} JDE (TD)
 */
export function dateToJde(date) {
    const ms = date instanceof Date ? date.getTime() : Number(date);
    return ms / MS_PER_DAY + 2440587.5 + deltaTSeconds(decimalYear(ms)) / 86400;
}

/** @param {number} deg */
const sinD = (deg) => Math.sin(deg * DEG);
/** @param {number} deg */
const cosD = (deg) => Math.cos(deg * DEG);

/**
 * Meeus ch. 54 for one lunation. k is an integer for a new moon (solar) and an
 * integer + 0.5 for a full moon (lunar).
 * @param {number} k
 * @returns {EclipseEvent|null} Null when the Moon is too far from a node.
 */
export function eclipseForLunation(k) {
    const isSolar = Math.abs(k - Math.round(k)) < 1e-6;
    const t = k / 1236.85;
    const t2 = t * t;
    const t3 = t2 * t;
    const t4 = t3 * t;

    const jdeMean = 2451550.09766 + SYNODIC_MONTH * k + 0.00015437 * t2 - 0.00000015 * t3 + 0.00000000073 * t4;
    const m = 2.5534 + 29.1053567 * k - 0.0000014 * t2 - 0.00000011 * t3;
    const mp = 201.5643 + 385.81693528 * k + 0.0107582 * t2 + 0.00001238 * t3 - 0.000000058 * t4;
    const f = 160.7108 + 390.67050284 * k - 0.0016118 * t2 - 0.00000227 * t3 + 0.000000011 * t4;
    const omega = 124.7746 - 1.56375588 * k + 0.0020672 * t2 + 0.00000215 * t3;
    const e = 1 - 0.002516 * t - 0.0000074 * t2;

    if (Math.abs(sinD(f)) > 0.36) return null;

    const f1 = f - 0.02665 * sinD(omega);
    const a1 = 299.77 + 0.107408 * k - 0.009173 * t2;

    let jde = jdeMean;
    jde += isSolar ? -0.4075 * sinD(mp) + 0.1721 * e * sinD(m) : -0.4065 * sinD(mp) + 0.1727 * e * sinD(m);
    jde +=
        0.0161 * sinD(2 * mp) -
        0.0097 * sinD(2 * f1) +
        0.0073 * e * sinD(mp - m) -
        0.005 * e * sinD(mp + m) -
        0.0023 * sinD(mp - 2 * f1) +
        0.0021 * e * sinD(2 * m) +
        0.0012 * sinD(mp + 2 * f1) +
        0.0006 * e * sinD(2 * mp + m) -
        0.0004 * sinD(3 * mp) -
        0.0003 * e * sinD(m + 2 * f1) +
        0.0003 * sinD(a1) -
        0.0002 * e * sinD(m - 2 * f1) -
        0.0002 * e * sinD(2 * mp - m) -
        0.0002 * sinD(omega);

    const p =
        0.207 * e * sinD(m) +
        0.0024 * e * sinD(2 * m) -
        0.0392 * sinD(mp) +
        0.0116 * sinD(2 * mp) -
        0.0073 * e * sinD(mp + m) +
        0.0067 * e * sinD(mp - m) +
        0.0118 * sinD(2 * f1);
    const q =
        5.2207 -
        0.0048 * e * cosD(m) +
        0.002 * e * cosD(2 * m) -
        0.3299 * cosD(mp) -
        0.006 * e * cosD(mp + m) +
        0.0041 * e * cosD(mp - m);
    const w = Math.abs(cosD(f1));
    const gamma = (p * cosD(f1) + q * sinD(f1)) * (1 - 0.0048 * w);
    const u = 0.0059 + 0.0046 * e * cosD(m) - 0.0182 * cosD(mp) + 0.0004 * cosD(2 * mp) - 0.0005 * cosD(m + mp);
    const absG = Math.abs(gamma);
    const date = jdeToDate(jde);

    if (isSolar) {
        if (absG > 1.5433 + u) return null;
        /** @type {EclipseKind} */
        let kind;
        let magnitude;
        if (absG < 0.9972) {
            kind = u < 0 ? 'total' : u > 0.0047 ? 'annular' : 'hybrid';
            if (kind === 'hybrid') {
                // Meeus' refinement: hybrid only if ω < u < 0.0047.
                const omegaLimit = 0.00464 * Math.sqrt(1 - gamma * gamma);
                if (u < omegaLimit) kind = 'hybrid';
                else kind = 'annular';
            }
            // Central: the ratio of the Moon's and Sun's apparent diameters at
            // greatest eclipse, from the penumbral (0.5461 + u) and umbral (u)
            // cone radii in the fundamental plane. Above 1 for a total eclipse.
            magnitude = 0.5461 / (0.5461 + 2 * u);
        } else {
            kind = 'partial';
            magnitude = (1.5433 + u - absG) / (0.5461 + 2 * u);
        }
        return { type: 'solar', kind, date, jde, gamma, u, magnitude };
    }

    const penumbralMagnitude = (1.5573 + u - absG) / 0.545;
    if (penumbralMagnitude <= 0) return null;
    const umbralMagnitude = (1.0128 - u - absG) / 0.545;
    const n = 0.5458 + 0.04 * cosD(mp);
    const semi = (/** @type {number} */ radius) =>
        radius > absG ? (Math.sqrt(radius * radius - gamma * gamma) / n) * 60 : 0;
    /** @type {EclipseKind} */
    const kind = umbralMagnitude >= 1 ? 'total' : umbralMagnitude > 0 ? 'partial' : 'penumbral';
    return {
        type: 'lunar',
        kind,
        date,
        jde,
        gamma,
        u,
        magnitude: umbralMagnitude > 0 ? umbralMagnitude : penumbralMagnitude,
        penumbralMagnitude,
        semiDurations: {
            penumbralMin: semi(1.5573 + u),
            partialMin: semi(1.0128 - u),
            totalMin: semi(0.4678 - u)
        }
    };
}

/**
 * Every eclipse (solar and lunar) with greatest eclipse in [start, end).
 * @param {Date|number} start
 * @param {Date|number} end
 * @param {{types?: EclipseType[]}} [options]
 * @returns {EclipseEvent[]} Sorted by date.
 */
export function findEclipses(start, end, { types = ['solar', 'lunar'] } = {}) {
    const startMs = start instanceof Date ? start.getTime() : Number(start);
    const endMs = end instanceof Date ? end.getTime() : Number(end);
    const kOf = (/** @type {number} */ ms) => (decimalYear(ms) - 2000) * 12.3685;
    const k0 = Math.floor(kOf(startMs)) - 1;
    const k1 = Math.ceil(kOf(endMs)) + 1;
    /** @type {EclipseEvent[]} */
    const events = [];
    for (let k = k0; k <= k1; k++) {
        for (const offset of [0, 0.5]) {
            const type = offset === 0 ? 'solar' : 'lunar';
            if (!types.includes(type)) continue;
            const event = eclipseForLunation(k + offset);
            if (!event) continue;
            const ms = event.date.getTime();
            if (ms >= startMs && ms < endMs) events.push(event);
        }
    }
    return events.sort((a, b) => a.date.getTime() - b.date.getTime());
}

/**
 * The next `count` eclipses at or after `from`.
 * @param {Date|number} from
 * @param {number} [count]
 * @returns {EclipseEvent[]}
 */
export function getNextEclipses(from, count = 4) {
    const fromMs = from instanceof Date ? from.getTime() : Number(from);
    // Two to seven eclipses a year; three years always covers four.
    const found = findEclipses(fromMs, fromMs + 3 * 366 * MS_PER_DAY);
    return found.slice(0, count);
}

// ─── Topocentric Sun & Moon ─────────────────────────────────────────────────

/** `[D, M, M', F, coefficient in 1e-6 degrees]`, Meeus table 47.B (largest terms). */
const MOON_LATITUDE_TERMS = Object.freeze([
    [0, 0, 0, 1, 5128122],
    [0, 0, 1, 1, 280602],
    [0, 0, 1, -1, 277693],
    [2, 0, 0, -1, 173237],
    [2, 0, -1, 1, 55413],
    [2, 0, -1, -1, 46271],
    [2, 0, 0, 1, 32573],
    [0, 0, 2, 1, 17198],
    [2, 0, 1, -1, 9266],
    [0, 0, 2, -1, 8822],
    [2, -1, 0, -1, 8216],
    [2, 0, -2, -1, 4324],
    [2, 0, 1, 1, 4200],
    [2, 1, 0, -1, -3359],
    [2, -1, -1, 1, 2463],
    [2, -1, 0, 1, 2211],
    [2, -1, -1, -1, 2065],
    [0, 1, -1, -1, -1870],
    [4, 0, -1, -1, 1828],
    [0, 1, 0, 1, -1794],
    [0, 0, 0, 3, -1749],
    [0, 1, -1, 1, -1565],
    [1, 0, 0, 1, -1491],
    [0, 1, 1, 1, -1475],
    [0, 1, 1, -1, -1410],
    [0, 1, 0, -1, -1344],
    [1, 0, 0, -1, -1335]
]);

/** `[D, M, M', F, coefficient in metres]`, Meeus table 47.A distance column (largest terms). */
const MOON_DISTANCE_TERMS = Object.freeze([
    [0, 0, 1, 0, -20905355],
    [2, 0, -1, 0, -3699111],
    [2, 0, 0, 0, -2955968],
    [0, 0, 2, 0, -569925],
    [0, 1, 0, 0, 48888],
    [0, 0, 0, 2, -3149],
    [2, 0, -2, 0, 246158],
    [2, -1, -1, 0, -152138],
    [2, 0, 1, 0, -170733],
    [2, -1, 0, 0, -204586],
    [0, 1, -1, 0, -129620],
    [1, 0, 0, 0, 108743],
    [0, 1, 1, 0, 104755],
    [2, 0, 0, -2, 10321],
    [0, 0, 1, -2, 79661],
    [4, 0, -1, 0, -34782],
    [0, 0, 3, 0, -23210],
    [4, 0, -2, 0, -21636],
    [2, 1, -1, 0, 24208],
    [2, 1, 0, 0, 30824],
    [1, 0, -1, 0, -8379],
    [1, 1, 0, 0, -16675],
    [2, -1, 1, 0, -12831],
    [2, 0, 2, 0, -10445],
    [4, 0, 0, 0, -11650],
    [2, 0, -3, 0, 14403],
    [0, 1, -2, 0, -7003]
]);

/**
 * The Moon's geocentric ecliptic latitude (degrees) and distance (km), equinox of date.
 * @param {number} t - Julian centuries (TD) since J2000.
 * @returns {{latitudeDeg: number, distanceKm: number}}
 */
function moonLatitudeDistance(t) {
    const t2 = t * t;
    const t3 = t2 * t;
    const t4 = t3 * t;
    const lp = 218.3164477 + 481267.88123421 * t - 0.0015786 * t2 + t3 / 538841 - t4 / 65194000;
    const d = 297.8501921 + 445267.1114034 * t - 0.0018819 * t2 + t3 / 545868 - t4 / 113065000;
    const m = 357.5291092 + 35999.0502909 * t - 0.0001536 * t2 + t3 / 24490000;
    const mp = 134.9633964 + 477198.8675055 * t + 0.0087414 * t2 + t3 / 69699 - t4 / 14712000;
    const f = 93.272095 + 483202.0175233 * t - 0.0036539 * t2 - t3 / 3526000 + t4 / 863310000;
    const e = 1 - 0.002516 * t - 0.0000074 * t2;
    const a1 = 119.75 + 131.849 * t;
    const a3 = 313.45 + 481266.484 * t;

    let b = 0;
    for (const [cd, cm, cmp, cf, coefficient] of MOON_LATITUDE_TERMS) {
        const ecc = cm === 0 ? 1 : Math.pow(e, Math.abs(cm));
        b += coefficient * ecc * sinD(cd * d + cm * m + cmp * mp + cf * f);
    }
    b +=
        -2235 * sinD(lp) +
        382 * sinD(a3) +
        175 * sinD(a1 - f) +
        175 * sinD(a1 + f) +
        127 * sinD(lp - mp) -
        115 * sinD(lp + mp);

    let r = 0;
    for (const [cd, cm, cmp, cf, coefficient] of MOON_DISTANCE_TERMS) {
        const ecc = cm === 0 ? 1 : Math.pow(e, Math.abs(cm));
        r += coefficient * ecc * cosD(cd * d + cm * m + cmp * mp + cf * f);
    }
    return { latitudeDeg: b / 1e6, distanceKm: 385000.56 + r / 1000 };
}

/**
 * @typedef {object} BodyVector
 * @property {number} x - Equatorial of date, km.
 * @property {number} y
 * @property {number} z
 */

/**
 * Geocentric equatorial (of date) vectors for the Sun and the Moon, in km.
 * @param {Date|number} date - UT
 * @returns {{sun: BodyVector, moon: BodyVector, sunDistanceKm: number, moonDistanceKm: number}}
 */
export function getSunMoonGeocentric(date) {
    const ms = date instanceof Date ? date.getTime() : Number(date);
    const ttMs = ms + deltaTSeconds(decimalYear(ms)) * 1000;
    const t = julianCenturies(ttMs);
    const obliquity = meanObliquity(t);

    const sunJ2000 = getSunEquatorial(ttMs);
    const sunEq = precessFromJ2000(sunJ2000.ra, sunJ2000.dec, t);
    // Annual aberration shifts the apparent Sun ~20″ back along the ecliptic;
    // the Moon's apparent place needs none (light time is 1.3 s).
    const sunDistanceKm = sunJ2000.distanceAu * ECLIPSE_CONFIG.auKm;
    const sun = toVector(sunEq.ra - (20.5 / 3600) * DEG * 0.92, sunEq.dec, sunDistanceKm);

    const { latitudeDeg, distanceKm } = moonLatitudeDistance(t);
    const lonDeg = getMoonEclipticLongitudeDeg(ttMs);
    const moonEq = eclipticToEquatorial(lonDeg * DEG, latitudeDeg * DEG, obliquity);
    const moon = toVector(moonEq.ra, moonEq.dec, distanceKm);
    return { sun, moon, sunDistanceKm, moonDistanceKm: distanceKm };
}

/**
 * @param {number} ra
 * @param {number} dec
 * @param {number} r
 * @returns {BodyVector}
 */
function toVector(ra, dec, r) {
    const c = Math.cos(dec);
    return { x: r * c * Math.cos(ra), y: r * c * Math.sin(ra), z: r * Math.sin(dec) };
}

/**
 * Observer's geocentric position (equatorial of date, km), on the IAU 1976 spheroid.
 * @param {Date|number} date
 * @param {number} latitudeDeg
 * @param {number} longitudeDeg
 * @returns {BodyVector}
 */
function observerVector(date, latitudeDeg, longitudeDeg) {
    const flattening = 1 / 298.257;
    const phi = latitudeDeg * DEG;
    const uAngle = Math.atan((1 - flattening) * Math.tan(phi));
    const rhoCos = Math.cos(uAngle);
    const rhoSin = (1 - flattening) * Math.sin(uAngle);
    const lst = localSiderealTime(date, longitudeDeg);
    const a = ECLIPSE_CONFIG.earthRadiusKm;
    return { x: a * rhoCos * Math.cos(lst), y: a * rhoCos * Math.sin(lst), z: a * rhoSin };
}

/**
 * @param {BodyVector} a
 * @param {BodyVector} b
 */
function angleBetween(a, b) {
    // atan2(|a×b|, a·b) keeps precision at the arcsecond separations near totality.
    const dot = a.x * b.x + a.y * b.y + a.z * b.z;
    const cx = a.y * b.z - a.z * b.y;
    const cy = a.z * b.x - a.x * b.z;
    const cz = a.x * b.y - a.y * b.x;
    return Math.atan2(Math.hypot(cx, cy, cz), dot);
}

/**
 * Fraction of the area of a disk of radius `r1` covered by a disk of radius
 * `r2` whose centre is `d` away (any consistent angular unit).
 * @param {number} r1 - Covered disk.
 * @param {number} r2 - Covering disk.
 * @param {number} d - Centre separation.
 * @returns {number} 0…1
 */
export function diskOverlapFraction(r1, r2, d) {
    if (r1 <= 0) return 0;
    if (d >= r1 + r2) return 0;
    if (d <= Math.abs(r2 - r1)) return r2 >= r1 ? 1 : (r2 * r2) / (r1 * r1);
    const a1 = r1 * r1 * Math.acos((d * d + r1 * r1 - r2 * r2) / (2 * d * r1));
    const a2 = r2 * r2 * Math.acos((d * d + r2 * r2 - r1 * r1) / (2 * d * r2));
    const k = 0.5 * Math.sqrt((-d + r1 + r2) * (d + r1 - r2) * (d - r1 + r2) * (d + r1 + r2));
    return Math.min(1, Math.max(0, (a1 + a2 - k) / (Math.PI * r1 * r1)));
}

/**
 * The instantaneous solar eclipse geometry for an observer.
 * @typedef {object} SolarObscuration
 * @property {number} obscuration - Fraction of the solar disk's area hidden, 0…1.
 * @property {number} magnitude - Fraction of the solar diameter hidden (≥ 1 at totality).
 * @property {number} separationDeg - Topocentric centre separation.
 * @property {number} sunRadiusDeg
 * @property {number} moonRadiusDeg
 * @property {number} sunAltitudeDeg
 */

/**
 * How much of the Sun the Moon hides for this observer at this instant. Cheap
 * enough per frame: a geocentric elongation check rejects all but a few hours
 * a year before any parallax is computed.
 * @param {Date|number} date
 * @param {number} latitudeDeg
 * @param {number} longitudeDeg
 * @returns {SolarObscuration}
 */
export function getSolarObscuration(date, latitudeDeg, longitudeDeg) {
    const { sun, moon, sunDistanceKm } = getSunMoonGeocentric(date);
    const sunRadiusDeg = Math.asin(ECLIPSE_CONFIG.sunRadiusKm / sunDistanceKm) * RAD_TO_DEG;
    const sunAltitudeDeg = altitudeOf(sun, date, latitudeDeg, longitudeDeg);
    const geoSep = angleBetween(sun, moon) * RAD_TO_DEG;
    if (geoSep > ECLIPSE_CONFIG.quickRejectDeg) {
        return {
            obscuration: 0,
            magnitude: 0,
            separationDeg: geoSep,
            sunRadiusDeg,
            moonRadiusDeg: 0.26,
            sunAltitudeDeg
        };
    }
    const obs = observerVector(date, latitudeDeg, longitudeDeg);
    const sunT = { x: sun.x - obs.x, y: sun.y - obs.y, z: sun.z - obs.z };
    const moonT = { x: moon.x - obs.x, y: moon.y - obs.y, z: moon.z - obs.z };
    const moonDist = Math.hypot(moonT.x, moonT.y, moonT.z);
    const moonRadiusDeg =
        Math.asin((ECLIPSE_CONFIG.moonRadiusEarthRadii * ECLIPSE_CONFIG.earthRadiusKm) / moonDist) * RAD_TO_DEG;
    const separationDeg = angleBetween(sunT, moonT) * RAD_TO_DEG;
    const obscuration = diskOverlapFraction(sunRadiusDeg, moonRadiusDeg, separationDeg);
    const magnitude =
        separationDeg >= sunRadiusDeg + moonRadiusDeg
            ? 0
            : (sunRadiusDeg + moonRadiusDeg - separationDeg) / (2 * sunRadiusDeg);
    return { obscuration, magnitude, separationDeg, sunRadiusDeg, moonRadiusDeg, sunAltitudeDeg };
}

/**
 * Geocentric altitude of a body (parallax ignored; used for the Sun and for
 * "is the Moon up" checks only).
 * @param {BodyVector} v
 * @param {Date|number} date
 * @param {number} latitudeDeg
 * @param {number} longitudeDeg
 * @returns {number} Degrees.
 */
function altitudeOf(v, date, latitudeDeg, longitudeDeg) {
    const r = Math.hypot(v.x, v.y, v.z);
    const dec = Math.asin(v.z / r);
    const ra = Math.atan2(v.y, v.x);
    const h = localSiderealTime(date, longitudeDeg) - ra;
    const phi = latitudeDeg * DEG;
    const s = Math.sin(phi) * Math.sin(dec) + Math.cos(phi) * Math.cos(dec) * Math.cos(h);
    return Math.asin(Math.max(-1, Math.min(1, s))) * RAD_TO_DEG;
}

/**
 * Local circumstances of a solar eclipse: contacts, peak obscuration, and
 * whether any of it happens with the Sun up.
 * @param {EclipseEvent} eclipse
 * @param {number} latitudeDeg
 * @param {number} longitudeDeg
 * @returns {LocalSolarEclipse}
 */
export function getLocalSolarCircumstances(eclipse, latitudeDeg, longitudeDeg) {
    const center = eclipse.date.getTime();
    const step = ECLIPSE_CONFIG.scanStepMin * 60000;
    const half = ECLIPSE_CONFIG.scanHalfWindowHours * 3600000;
    const covered = (/** @type {number} */ ms) => getSolarObscuration(ms, latitudeDeg, longitudeDeg).magnitude > 0;
    const total = (/** @type {number} */ ms) => {
        const s = getSolarObscuration(ms, latitudeDeg, longitudeDeg);
        return s.separationDeg <= Math.abs(s.moonRadiusDeg - s.sunRadiusDeg);
    };

    let best = { ms: 0, obscuration: 0, magnitude: 0, sunAltitudeDeg: -90 };
    let visible = false;
    /** @type {number|null} */ let c1 = null;
    /** @type {number|null} */ let c4 = null;
    /** @type {number|null} */ let c2 = null;
    /** @type {number|null} */ let c3 = null;
    let prevCovered = false;
    let prevTotal = false;
    for (let ms = center - half; ms <= center + half; ms += step) {
        const s = getSolarObscuration(ms, latitudeDeg, longitudeDeg);
        const isCovered = s.magnitude > 0;
        const isTotal = s.separationDeg <= Math.abs(s.moonRadiusDeg - s.sunRadiusDeg);
        if (isCovered && !prevCovered && c1 === null) c1 = refine(covered, ms - step, ms);
        if (!isCovered && prevCovered) c4 = refine((x) => !covered(x), ms - step, ms);
        if (isTotal && !prevTotal && c2 === null) c2 = refine(total, ms - step, ms);
        if (!isTotal && prevTotal) c3 = refine((x) => !total(x), ms - step, ms);
        if (isCovered && s.sunAltitudeDeg > -0.833) visible = true;
        if (s.obscuration > best.obscuration) {
            best = { ms, obscuration: s.obscuration, magnitude: s.magnitude, sunAltitudeDeg: s.sunAltitudeDeg };
        }
        prevCovered = isCovered;
        prevTotal = isTotal;
    }
    const toDate = (/** @type {number|null} */ ms) => (ms === null ? null : new Date(ms));
    return {
        visible,
        maxDate: best.obscuration > 0 ? new Date(best.ms) : null,
        obscuration: best.obscuration,
        magnitude: best.magnitude,
        sunAltitudeDeg: best.sunAltitudeDeg,
        contacts: { c1: toDate(c1), c2: toDate(c2), c3: toDate(c3), c4: toDate(c4) }
    };
}

/**
 * Bisect the first instant in (lo, hi] where `predicate` turns true (to 1 s).
 * @param {(ms: number) => boolean} predicate
 * @param {number} lo - predicate false
 * @param {number} hi - predicate true
 * @returns {number}
 */
function refine(predicate, lo, hi) {
    while (hi - lo > 1000) {
        const mid = (lo + hi) / 2;
        if (predicate(mid)) hi = mid;
        else lo = mid;
    }
    return hi;
}

/**
 * The Earth's shadow on the Moon at one instant (geocentric — the same for
 * every observer who has the Moon up).
 * @typedef {object} LunarShadowState
 * @property {number} umbralFraction - Fraction of the Moon's disk inside the umbra, 0…1.
 * @property {number} penumbralFraction - Fraction inside the penumbra (umbra included).
 * @property {number} offsetMoonRadii - Distance from the Moon's centre to the shadow's axis, in Moon radii.
 * @property {number} umbraRadiusMoonRadii
 * @property {number} penumbraRadiusMoonRadii
 * @property {number} moonRadiusDeg
 */

/**
 * @param {Date|number} date
 * @returns {LunarShadowState}
 */
export function getLunarShadow(date) {
    const { sun, moon, sunDistanceKm, moonDistanceKm } = getSunMoonGeocentric(date);
    const antiSun = { x: -sun.x, y: -sun.y, z: -sun.z };
    const offsetDeg = angleBetween(antiSun, moon) * RAD_TO_DEG;
    const moonRadiusDeg =
        Math.asin((ECLIPSE_CONFIG.moonRadiusEarthRadii * ECLIPSE_CONFIG.earthRadiusKm) / moonDistanceKm) * RAD_TO_DEG;
    const moonParallaxDeg = Math.asin(ECLIPSE_CONFIG.earthRadiusKm / moonDistanceKm) * RAD_TO_DEG;
    const sunParallaxDeg = Math.asin(ECLIPSE_CONFIG.earthRadiusKm / sunDistanceKm) * RAD_TO_DEG;
    const sunRadiusDeg = Math.asin(ECLIPSE_CONFIG.sunRadiusKm / sunDistanceKm) * RAD_TO_DEG;
    const k = ECLIPSE_CONFIG.shadowEnlargement;
    // Earth's mean radius (oblateness): 0.998340 of the equatorial one.
    const umbraDeg = k * (0.99834 * moonParallaxDeg - sunRadiusDeg + sunParallaxDeg);
    const penumbraDeg = k * (0.99834 * moonParallaxDeg + sunRadiusDeg + sunParallaxDeg);
    if (offsetDeg > penumbraDeg + moonRadiusDeg) {
        return {
            umbralFraction: 0,
            penumbralFraction: 0,
            offsetMoonRadii: offsetDeg / moonRadiusDeg,
            umbraRadiusMoonRadii: umbraDeg / moonRadiusDeg,
            penumbraRadiusMoonRadii: penumbraDeg / moonRadiusDeg,
            moonRadiusDeg
        };
    }
    return {
        umbralFraction: diskOverlapFraction(moonRadiusDeg, umbraDeg, offsetDeg),
        penumbralFraction: diskOverlapFraction(moonRadiusDeg, penumbraDeg, offsetDeg),
        offsetMoonRadii: offsetDeg / moonRadiusDeg,
        umbraRadiusMoonRadii: umbraDeg / moonRadiusDeg,
        penumbraRadiusMoonRadii: penumbraDeg / moonRadiusDeg,
        moonRadiusDeg
    };
}

/**
 * Whether a lunar eclipse can be seen from a place: the Moon above the horizon
 * at some point while it is in the umbra (or the penumbra, for a penumbral one).
 * @param {EclipseEvent} eclipse
 * @param {number} latitudeDeg
 * @param {number} longitudeDeg
 * @returns {{visible: boolean, moonAltitudeAtMaxDeg: number}}
 */
export function getLocalLunarVisibility(eclipse, latitudeDeg, longitudeDeg) {
    const semi =
        (eclipse.kind === 'penumbral' ? eclipse.semiDurations?.penumbralMin : eclipse.semiDurations?.partialMin) ?? 60;
    const center = eclipse.date.getTime();
    const moonAlt = (/** @type {number} */ ms) =>
        altitudeOf(getSunMoonGeocentric(ms).moon, ms, latitudeDeg, longitudeDeg) - 0.95; // parallax lowers it ~1°
    let visible = false;
    for (let offset = -semi; offset <= semi; offset += 5) {
        if (moonAlt(center + offset * 60000) > 0) {
            visible = true;
            break;
        }
    }
    return { visible, moonAltitudeAtMaxDeg: moonAlt(center) };
}

/**
 * Danjon brightness L (0 = invisible, 4 = bright copper-orange) estimated from
 * the column aerosol optical depth: a dusty or volcanic stratosphere darkens
 * the sunlight refracted into the umbra.
 * @param {number|null|undefined} aerosolOpticalDepth
 * @returns {number} 0…4
 */
export function estimateDanjonL(aerosolOpticalDepth) {
    const aod = Number.isFinite(aerosolOpticalDepth) ? Math.max(0, Number(aerosolOpticalDepth)) : 0.12;
    return Math.max(0, Math.min(4, 3.4 - 4 * aod));
}

/**
 * The eclipse (if any) whose greatest phase falls on a given local calendar
 * day — what the timeline columns and forecast cards mark with a glyph.
 * @param {Date|string|number} day - Any instant on the day (local time).
 * @param {{latitude?: number|null, longitude?: number|null}} [observer] - When
 *     given, only eclipses visible from there are returned.
 * @returns {EclipseEvent|null}
 */
export function getEclipseOnDay(day, observer = {}) {
    const key = `${dayKey(day)}|${observer.latitude?.toFixed?.(2) ?? '-'}|${observer.longitude?.toFixed?.(2) ?? '-'}`;
    if (ECLIPSE_DAY_CACHE.has(key)) return ECLIPSE_DAY_CACHE.get(key) ?? null;
    const result = computeEclipseOnDay(day, observer);
    if (ECLIPSE_DAY_CACHE.size > 256) ECLIPSE_DAY_CACHE.clear();
    ECLIPSE_DAY_CACHE.set(key, result);
    return result;
}

/** Forecast cards redraw every frame; the per-day answer never changes. @type {Map<string, EclipseEvent|null>} */
const ECLIPSE_DAY_CACHE = new Map();

/** @param {Date|string|number} day */
function dayKey(day) {
    const d =
        day instanceof Date ? day : new Date(typeof day === 'string' && day.length === 10 ? `${day}T00:00:00` : day);
    return Number.isFinite(d.getTime()) ? `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}` : String(day);
}

/**
 * @param {Date|string|number} day
 * @param {{latitude?: number|null, longitude?: number|null}} observer
 * @returns {EclipseEvent|null}
 */
function computeEclipseOnDay(day, observer) {
    const base =
        day instanceof Date
            ? new Date(day)
            : new Date(typeof day === 'string' && day.length === 10 ? `${day}T00:00:00` : day);
    if (!Number.isFinite(base.getTime())) return null;
    base.setHours(0, 0, 0, 0);
    const end = new Date(base);
    end.setDate(end.getDate() + 1);
    const found = findEclipses(base, end);
    const { latitude, longitude } = observer;
    for (const eclipse of found) {
        if (latitude == null || longitude == null) return eclipse;
        const visible =
            eclipse.type === 'solar'
                ? getLocalSolarCircumstances(eclipse, latitude, longitude).visible
                : getLocalLunarVisibility(eclipse, latitude, longitude).visible;
        if (visible) return eclipse;
    }
    return null;
}
