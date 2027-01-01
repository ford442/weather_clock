/**
 * replay-rail.js - The picture behind the replay sliders.
 *
 * Two weeks on one line: temperature as the curve's height and the app's
 * blue-to-red ramp, precipitation as bars from the floor (snow is dotted),
 * hatching where readings are missing. Right of the boundary line the curve
 * turns dashed and dim: that part is forecast, and the cursor cannot go there.
 */

import { ensureIntensities } from '../weather-simulation.js';
import { temperatureTint } from '../temporal-narrative.js';
import { formatDate, t } from '../i18n/strings.js';
import { displayTimeZone, zonedDate, zonedMidnights } from './zoned-days.js';

const HOUR_MS = 60 * 60 * 1000;

export const RAIL_CONFIG = Object.freeze({
    /** Forecast drawn past the boundary. */
    forecastHours: 12,
    labelBand: 13,
    curvePad: 5,
    /** Smallest temperature span the height stands for, so a calm fortnight stays flat. */
    minSpanC: 8,
    /** Day labels need this many pixels; below it only the day of the month is written. */
    longLabelPx: 46,
    shortLabelPx: 15
});

/**
 * The stretch of time the rail shows.
 * @param {ReplayHistory} history
 * @returns {{startMs: number, endMs: number}}
 */
export function railSpan(history) {
    const lastMs = history.segments[history.segments.length - 1].endMs;
    const shoulder = Math.min(lastMs, history.boundaryMs + RAIL_CONFIG.forecastHours * HOUR_MS);
    return { startMs: history.startMs, endMs: Math.max(shoulder, history.boundaryMs) };
}

/**
 * @param {HTMLCanvasElement} canvas
 * @param {ReplayHistory} history
 * @param {{width: number, height: number, pixelRatio?: number, isCurrent?: boolean}} options size in CSS
 *   pixels; isCurrent: the boundary is the present, not the time of an old copy
 */
export function drawReplayRail(canvas, history, { width, height, pixelRatio = 1, isCurrent = true }) {
    canvas.width = Math.round(width * pixelRatio);
    canvas.height = Math.round(height * pixelRatio);
    const ctx = canvas.getContext('2d');
    if (!ctx || width <= 0) return;
    ctx.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);

    const span = railSpan(history);
    const x = (/** @type {number} */ ms) => ((ms - span.startMs) / (span.endMs - span.startMs)) * width;
    const boundaryX = x(history.boundaryMs);
    const top = RAIL_CONFIG.labelBand;

    const shown = history.segments.flatMap((segment) =>
        segment.points
            .map((point) => ({ ms: /** @type {Date} */ (point.time).getTime(), point }))
            .filter(({ ms }) => ms <= span.endMs)
    );
    const temps = shown.map(({ point }) => point.temp ?? 0);
    const middle = (Math.min(...temps) + Math.max(...temps)) / 2;
    const half = Math.max(RAIL_CONFIG.minSpanC, Math.max(...temps) - Math.min(...temps)) / 2;
    const y = (/** @type {number} */ temp) =>
        top +
        RAIL_CONFIG.curvePad +
        (1 - (temp - middle + half) / (2 * half)) * (height - top - 2 * RAIL_CONFIG.curvePad);

    // Days
    const midnights = zonedMidnights(span.startMs, history.boundaryMs, history);
    ctx.font = '10px Inter, system-ui, sans-serif';
    ctx.textBaseline = 'top';
    midnights.forEach((ms, i) => {
        const left = x(ms);
        ctx.fillStyle = 'rgba(255, 255, 255, 0.16)';
        ctx.fillRect(Math.round(left), top, 1, height - top);
        const room = (i + 1 < midnights.length ? x(midnights[i + 1]) : boundaryX) - left;
        const label =
            room >= RAIL_CONFIG.longLabelPx
                ? formatDate(new Date(ms), { timeZone: displayTimeZone(history), month: undefined })
                : room >= RAIL_CONFIG.shortLabelPx
                  ? String(Number(zonedDate(ms, history).slice(8)))
                  : '';
        ctx.fillStyle = 'rgba(255, 255, 255, 0.72)';
        if (ctx.measureText(label).width + 3 <= room) ctx.fillText(label, left + 3, 0);
    });

    // Missing readings
    for (let i = 1; i < history.segments.length; i++) {
        const from = x(history.segments[i - 1].endMs);
        const to = x(Math.min(history.segments[i].startMs, span.endMs));
        if (to > from) hatch(ctx, from, top, to - from, height - top);
    }

    const hourWidth = x(span.startMs + HOUR_MS);
    for (const { ms, point } of shown) {
        const { rainIntensity = 0, snowIntensity = 0 } = ensureIntensities(point) ?? {};
        const amount = Math.max(rainIntensity, snowIntensity);
        if (amount <= 0) continue;
        const barHeight = Math.max(2, amount * (height - top) * 0.6);
        const snowing = snowIntensity > rainIntensity;
        ctx.globalAlpha = ms > history.boundaryMs ? 0.4 : 1;
        ctx.fillStyle = snowing ? 'rgba(255, 255, 255, 0.8)' : 'rgba(96, 196, 214, 0.6)';
        const left = x(ms) - hourWidth / 2;
        if (snowing) {
            for (let up = 2; up <= barHeight; up += 4) ctx.fillRect(left, height - up, hourWidth, 2);
        } else {
            ctx.fillRect(left, height - barHeight, hourWidth + 0.3, barHeight);
        }
    }
    ctx.globalAlpha = 1;

    // Temperature
    ctx.lineWidth = 2;
    ctx.lineCap = 'butt';
    for (const segment of history.segments) {
        for (let i = 1; i < segment.points.length; i++) {
            const a = segment.points[i - 1];
            const b = segment.points[i];
            const fromMs = /** @type {Date} */ (a.time).getTime();
            const toMs = /** @type {Date} */ (b.time).getTime();
            if (toMs > span.endMs) break;
            const ahead = toMs > history.boundaryMs;
            const [r, g, bl] = temperatureTint(((a.temp ?? 0) + (b.temp ?? 0)) / 2, 1);
            ctx.strokeStyle = `rgba(${Math.round(r * 255)}, ${Math.round(g * 255)}, ${Math.round(bl * 255)}, ${ahead ? 0.5 : 1})`;
            ctx.setLineDash(ahead ? [2, 2] : []);
            ctx.beginPath();
            ctx.moveTo(x(fromMs), y(a.temp ?? 0));
            ctx.lineTo(x(toMs), y(b.temp ?? 0));
            ctx.stroke();
        }
    }
    ctx.setLineDash([]);

    // What follows the boundary has not been observed
    ctx.fillStyle = 'rgba(8, 10, 14, 0.35)';
    ctx.fillRect(boundaryX, top, width - boundaryX, height - top);
    ctx.fillStyle = 'rgba(255, 255, 255, 0.9)';
    ctx.fillRect(Math.min(width - 1, Math.round(boundaryX)), 0, 1.5, height);
    const now = t('replayNow');
    if (isCurrent && boundaryX + 4 + ctx.measureText(now).width <= width) ctx.fillText(now, boundaryX + 4, 0);
}

/**
 * @param {CanvasRenderingContext2D} ctx
 * @param {number} left
 * @param {number} top
 * @param {number} width
 * @param {number} height
 */
function hatch(ctx, left, top, width, height) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(left, top, width, height);
    ctx.clip();
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.28)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let at = left - height; at < left + width; at += 5) {
        ctx.moveTo(at, top + height);
        ctx.lineTo(at + height, top);
    }
    ctx.stroke();
    ctx.restore();
}
