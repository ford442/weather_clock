/**
 * Same-origin relay for the sky's third-party feeds (see `proxy/`).
 *
 * Celestrak GP and NOAA SWPC Kp are fetched proxy-first, then directly, and
 * the callers keep their own last resort (the committed TLE snapshot, or no
 * curtain). The proxy is told only which feed it relays — never a location.
 *
 * The base comes from `VITE_DATA_PROXY_URL` at build time (`deploy.py` sets it
 * from `data_proxy_url`). Empty means "no proxy": the chain is the direct
 * endpoint alone, which is what dev, tests and forks without a Worker get.
 */

/** @typedef {'celestrak-visual'|'swpc-kp'} DataFeed */

export const DATA_FEEDS = Object.freeze({
    'celestrak-visual': {
        path: 'celestrak/visual',
        direct: 'https://celestrak.org/NORAD/elements/gp.php?GROUP=visual&FORMAT=json'
    },
    'swpc-kp': {
        path: 'swpc/kp',
        direct: 'https://services.swpc.noaa.gov/json/planetary_k_index_1m.json'
    }
});

/** @returns {string} */
export function getDataProxyBase() {
    try {
        return String(import.meta.env?.VITE_DATA_PROXY_URL ?? '').trim();
    } catch {
        return '';
    }
}

/**
 * The URLs to try for a feed, in order.
 * @param {DataFeed} feed
 * @param {string} [base]
 * @returns {string[]}
 */
export function dataFeedUrls(feed, base = getDataProxyBase()) {
    const entry = DATA_FEEDS[feed];
    if (!base) return [entry.direct];
    return [`${base.replace(/\/+$/, '')}/${entry.path}`, entry.direct];
}
