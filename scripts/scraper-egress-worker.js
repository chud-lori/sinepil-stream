// Cloudflare Worker — scraper egress for SinepilStream.
//
// WHY: the source sites enable Cloudflare managed challenges against
// datacenter IPs, so the VPS gets 403 + "Just a moment..." on every source
// fetch. A Worker's subrequests originate inside Cloudflare's own network,
// where those challenges don't apply — no browser, no cookies, no solving.
//
// DEPLOY (dashboard, ~2 min):
//   1. dash.cloudflare.com → Workers & Pages → Create → Worker → Deploy
//   2. Edit code → paste this file → Deploy
//   3. Copy the worker URL (https://<name>.<account>.workers.dev)
//   4. On the VPS: add SCRAPER_WORKER_URL=https://<name>.<account>.workers.dev
//      to docker-compose.override.yml under sinepilstream.environment, then redeploy
//
// FREE TIER: 100k requests/day. The app caches aggressively (10–30 min TTLs),
// so typical usage is a few thousand requests/day.
//
// SECURITY: GET-only, and the target hostname must match the source-site
// allowlist below — the worker can't be used as an open proxy.

const ALLOWED_HOST_RE = /(?:^|\.)(?:lk21[a-z0-9.]*|nontondrama\.[a-z.]+|layanfilem\.my)$/i;

const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

export default {
  async fetch(request) {
    const reqUrl = new URL(request.url);
    if (request.method !== 'GET') {
      return new Response('GET only', { status: 405 });
    }

    const target = reqUrl.searchParams.get('u');
    if (!target) return new Response('missing ?u', { status: 400 });

    let parsed;
    try { parsed = new URL(target); } catch { return new Response('bad ?u', { status: 400 }); }
    if (parsed.protocol !== 'https:' || !ALLOWED_HOST_RE.test(parsed.hostname)) {
      return new Response('host not allowed', { status: 403 });
    }

    let upstream;
    try {
      upstream = await fetch(parsed.href, {
        headers: {
          'User-Agent': UA,
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9,id;q=0.8',
        },
        redirect: 'follow',
      });
    } catch (e) {
      return new Response('upstream error: ' + e.message, { status: 502 });
    }

    const html = await upstream.text();
    // Surface the post-redirect URL so the app's host-rotation logic can
    // adopt redirect targets.
    return new Response(html, {
      status: upstream.status,
      headers: {
        'Content-Type': upstream.headers.get('Content-Type') || 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Final-Url': upstream.url,
        'Access-Control-Allow-Origin': '*',
      },
    });
  },
};
