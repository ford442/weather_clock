/**
 * Whether this page load asked for, and can run, the offscreen renderer
 * (`?offscreen=1`, #193 prototype). Kept apart from `offscreen-app.js` so the
 * boot graph only pays for this check; the prototype itself is a lazy chunk.
 * `&inline=1` runs the same render scene on the main thread instead.
 * @returns {boolean}
 */
export function wantsOffscreenRenderer() {
    if (typeof window === 'undefined') return false;
    const params = new URLSearchParams(window.location.search);
    if (params.get('offscreen') !== '1') return false;
    if (params.get('inline') === '1') return true;
    return typeof Worker !== 'undefined' && 'transferControlToOffscreen' in HTMLCanvasElement.prototype;
}
