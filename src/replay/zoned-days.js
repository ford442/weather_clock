/**
 * zoned-days.js - Calendar days in the weather's own time zone.
 *
 * A day there can be 23 or 25 hours long, so day edges are looked up, never
 * stepped by 24 h.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** @type {Map<string, Intl.DateTimeFormat|null>} */
const formatters = new Map();

/**
 * @param {string} timeZone
 * @returns {Intl.DateTimeFormat|null} null when this browser does not know the zone
 */
function formatterFor(timeZone) {
    let formatter = formatters.get(timeZone);
    if (formatter === undefined) {
        try {
            formatter = new Intl.DateTimeFormat('en-US', {
                timeZone,
                hourCycle: 'h23',
                year: 'numeric',
                month: 'numeric',
                day: 'numeric',
                hour: 'numeric',
                minute: 'numeric',
                second: 'numeric'
            });
        } catch {
            formatter = null;
        }
        formatters.set(timeZone, formatter);
    }
    return formatter;
}

/** @typedef {{timezone: string, utcOffsetSeconds: number}} Zone the offset is used only if the zone name is unknown */

/**
 * The `timeZone` to hand to Intl; the browser's own when it does not know the zone.
 * @param {Zone} zone
 * @returns {string|undefined}
 */
export function displayTimeZone(zone) {
    return formatterFor(zone.timezone) ? zone.timezone : undefined;
}

/**
 * The zone's wall clock at an instant, as if it were UTC.
 * @param {number} ms
 * @param {Zone} zone
 */
function wallClock(ms, zone) {
    const formatter = formatterFor(zone.timezone);
    if (!formatter) return ms + zone.utcOffsetSeconds * 1000;
    /** @type {Record<string, number>} */
    const part = {};
    for (const { type, value } of formatter.formatToParts(ms)) part[type] = Number(value);
    return Date.UTC(part.year, part.month - 1, part.day, part.hour, part.minute, part.second);
}

/**
 * @param {number} ms
 * @param {Zone} zone
 * @returns {string} `YYYY-MM-DD`
 */
export function zonedDate(ms, zone) {
    return new Date(wallClock(ms, zone)).toISOString().slice(0, 10);
}

/**
 * The first instant of a calendar day. Where the clocks skip midnight, that is
 * the first instant after the jump; where they repeat it, the first of the two.
 * @param {string} date `YYYY-MM-DD`
 * @param {Zone} zone
 * @returns {number} epoch ms
 */
export function startOfZonedDay(date, zone) {
    const asUtc = Date.parse(`${date}T00:00:00Z`);
    // The offsets in force on either side of the midnight cover any transition at it.
    const candidates = [asUtc - DAY_MS, asUtc + DAY_MS].map((near) => asUtc - (wallClock(near, zone) - near));
    const inDay = candidates.filter((ms) => zonedDate(ms, zone) === date);
    return Math.min(...(inDay.length ? inDay : candidates));
}

/**
 * @param {string} date `YYYY-MM-DD`
 * @param {number} days
 * @returns {string}
 */
export function addDays(date, days) {
    return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

/**
 * Every midnight inside a span.
 * @param {number} fromMs
 * @param {number} toMs
 * @param {Zone} zone
 * @returns {number[]}
 */
export function zonedMidnights(fromMs, toMs, zone) {
    const out = [];
    for (let date = zonedDate(fromMs, zone); ; date = addDays(date, 1)) {
        const ms = startOfZonedDay(date, zone);
        if (ms > toMs) return out;
        if (ms >= fromMs) out.push(ms);
    }
}
