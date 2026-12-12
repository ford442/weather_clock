# Sky data proxy

A ~70-line Cloudflare Worker that relays the two sky feeds the browser cannot
always read directly (Celestrak has never confirmed CORS for our Pages origin):

| Route               | Upstream                                | Cache  |
| ------------------- | --------------------------------------- | ------ |
| `/celestrak/visual` | Celestrak GP `GROUP=visual&FORMAT=json` | 6 h    |
| `/swpc/kp`          | NOAA SWPC `planetary_k_index_1m.json`   | 10 min |

Upstream URLs are fixed per route; no query string, header, or body is passed
through, so the proxy never sees a location or any user data. No keys.

The client (`src/net/dataProxy.js`) tries the proxy, then the direct endpoint,
then its own fallback (the committed TLE snapshot, or no aurora curtain).

## Deploy

1. `cd proxy && npx wrangler deploy`
2. Add a route on the site's zone, e.g. `clock.example.com/sky-proxy/*`.
3. Set `data_proxy_url` (or `DATA_PROXY_URL`) to `/sky-proxy` in `deploy.config.json`;
   `deploy.py` builds with `VITE_DATA_PROXY_URL` set to it.
