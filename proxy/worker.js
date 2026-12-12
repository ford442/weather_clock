/**
 * Cloudflare Worker: same-origin relay for the weather clock's sky feeds.
 *
 * Routes (relative to wherever the Worker is mounted, e.g. /sky-proxy/*):
 *   GET …/celestrak/visual  → Celestrak GP, GROUP=visual, OMM JSON
 *   GET …/swpc/kp           → NOAA SWPC 1-minute planetary Kp
 *
 * No keys, no cookies, no query passthrough: the upstream URL is fixed per
 * route, so the client can tell the proxy nothing but which feed it wants.
 * Responses are cached at the edge and carry a long `Cache-Control`, which
 * also keeps us well inside Celestrak's polite-use limits.
 */

const ROUTES = {
    'celestrak/visual': {
        upstream: 'https://celestrak.org/NORAD/elements/gp.php?GROUP=visual&FORMAT=json',
        maxAge: 6 * 60 * 60
    },
    'swpc/kp': {
        upstream: 'https://services.swpc.noaa.gov/json/planetary_k_index_1m.json',
        maxAge: 10 * 60
    }
};

/**
 * @param {string} pathname
 * @returns {string|null}
 */
export function matchRoute(pathname) {
    for (const key of Object.keys(ROUTES)) {
        if (pathname === `/${key}` || pathname.endsWith(`/${key}`)) return key;
    }
    return null;
}

function corsHeaders(origin, allowed) {
    const allow = allowed.length === 0 || allowed.includes(origin) ? origin || '*' : allowed[0];
    return { 'Access-Control-Allow-Origin': allow, Vary: 'Origin' };
}

export default {
    /**
     * @param {Request} request
     * @param {{ALLOWED_ORIGINS?: string}} env
     * @param {{waitUntil(p: Promise<unknown>): void}} ctx
     */
    async fetch(request, env, ctx) {
        const allowed = (env.ALLOWED_ORIGINS || '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
        const cors = corsHeaders(request.headers.get('Origin') || '', allowed);
        if (request.method === 'OPTIONS')
            return new Response(null, { status: 204, headers: { ...cors, 'Access-Control-Allow-Methods': 'GET' } });
        if (request.method !== 'GET') return new Response('Method not allowed', { status: 405, headers: cors });

        const key = matchRoute(new URL(request.url).pathname);
        if (!key) return new Response('Not found', { status: 404, headers: cors });
        const route = ROUTES[key];

        // Cache on the fixed upstream URL, so every client shares one entry.
        const cache = /** @type {any} */ (globalThis).caches?.default;
        const cacheKey = new Request(route.upstream);
        let response = cache ? await cache.match(cacheKey) : undefined;
        if (!response) {
            const upstream = await fetch(route.upstream, { headers: { Accept: 'application/json' } });
            if (!upstream.ok) return new Response(`Upstream ${upstream.status}`, { status: 502, headers: cors });
            response = new Response(upstream.body, {
                status: 200,
                headers: {
                    'Content-Type': 'application/json',
                    'Cache-Control': `public, max-age=${route.maxAge}, stale-while-revalidate=${route.maxAge}`
                }
            });
            if (cache) ctx.waitUntil(cache.put(cacheKey, response.clone()));
        }
        const out = new Response(response.body, response);
        for (const [name, value] of Object.entries(cors)) out.headers.set(name, value);
        return out;
    }
};
