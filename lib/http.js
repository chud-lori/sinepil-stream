const axios = require('axios');
const cheerio = require('cheerio');
const dns = require('dns');
const http = require('http');
const https = require('https');
const net = require('net');
const { flareConfigured, flareGet } = require('./flare');
const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const DEFAULT_HEADERS = {
  'User-Agent': USER_AGENT,
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9,id;q=0.8',
};

// --- DoH-aware DNS lookup -----------------------------------------------
//
// Some client networks (notably Telkomsel's "Internet Baik" filter in
// Indonesia) hijack DNS for the source sites: *.lk21official.cc,
// lk21.party and nontondrama.* resolve to the ISP block page
// (internetbaik.telkomsel.com), which answers with TLS cert mismatches
// (ERR_TLS_CERT_ALTNAME_INVALID) or EPROTO instead of the site.
//
// Fix: resolve hostnames via DNS-over-HTTPS (Cloudflare, then Google) and
// pin the connection to the real IP. TLS SNI/Host still use the hostname,
// so certificates validate and vhosts route correctly. Falls back to the
// system resolver when DoH is unavailable.
//
// The DoH endpoints themselves are excluded from the override (they must
// resolve via the system resolver, otherwise we'd recurse forever).

const DOH_HOSTS = new Set(['cloudflare-dns.com', 'dns.google']);
const DOH_ENDPOINTS = [
  (h) => `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(h)}&type=A`,
  (h) => `https://dns.google/resolve?name=${encodeURIComponent(h)}&type=A`,
];
const DOH_TIMEOUT_MS = 5000;
const DOH_CACHE_TTL_MS = 5 * 60 * 1000; // A records are short-lived; 5 min is safe

const dnsLookup = dns.lookup.bind(dns);
const WORKER_URL = (process.env.SCRAPER_WORKER_URL || '').replace(/\/+$/, '');

// Optional egress proxy for source fetches (SCRAPER_PROXY_URL — http(s) or
// socks5). Consumer-grade IPs (residential, Cloudflare WARP) pass the CF
// challenge that datacenter ASNs get; the proxy also resolves DNS itself,
// so the DoH lookup isn't needed on this path.
const { HttpsProxyAgent } = require('https-proxy-agent');
const { SocksProxyAgent } = require('socks-proxy-agent');
const SCRAPER_PROXY_URL = process.env.SCRAPER_PROXY_URL || '';
const proxyAgent = SCRAPER_PROXY_URL
  ? (SCRAPER_PROXY_URL.startsWith('socks')
      ? new SocksProxyAgent(SCRAPER_PROXY_URL)
      : new HttpsProxyAgent(SCRAPER_PROXY_URL))
  : null;

// Plain axios instance without the custom agent — used for the DoH queries
// themselves.
const dohAxios = axios.create({ timeout: DOH_TIMEOUT_MS });

const dohCache = new Map(); // hostname -> { ips: string[], expires: number }

async function dohResolveIps(hostname) {
  const hit = dohCache.get(hostname);
  if (hit && hit.expires > Date.now()) return hit.ips;

  for (const build of DOH_ENDPOINTS) {
    try {
      const res = await dohAxios.get(build(hostname), {
        headers: { accept: 'application/dns-json' },
      });
      const ips = (Array.isArray(res.data?.Answer) ? res.data.Answer : [])
        .filter((a) => a.type === 1 && net.isIPv4(a.data))
        .map((a) => a.data);
      if (ips.length) {
        dohCache.set(hostname, { ips, expires: Date.now() + DOH_CACHE_TTL_MS });
        return ips;
      }
    } catch { /* try next endpoint, then system DNS */ }
  }
  return null;
}

// lookup function compatible with Node's http/https Agent: honors
// options.all (array form) and options.family; falls back to system DNS.
function dohLookup(hostname, options, callback) {
  if (DOH_HOSTS.has(hostname) || net.isIP(hostname)) {
    return dnsLookup(hostname, options, callback);
  }
  dohResolveIps(hostname).then((ips) => {
    if (!ips || !ips.length) return dnsLookup(hostname, options, callback);
    if (options && options.all) {
      callback(null, ips.map((ip) => ({ address: ip, family: 4 })));
    } else if (options && options.family === 6) {
      // We only query A records — let the system resolver handle v6.
      dnsLookup(hostname, options, callback);
    } else {
      callback(null, ips[0], 4);
    }
  }).catch(() => dnsLookup(hostname, options, callback));
}

const httpAgent = new http.Agent({ lookup: dohLookup, keepAlive: true });
const httpsAgent = new https.Agent({ lookup: dohLookup, keepAlive: true });

// Apply to every axios instance the app uses (lib code + server.js proxies).
axios.defaults.httpAgent = httpAgent;
axios.defaults.httpsAgent = httpsAgent;

// Hosts whose pages come behind the Cloudflare challenge — these route through
// FlareSolverr when configured. Player hosts / CDNs are not challenged.
const SOURCE_HOST_RE = /(?:^|\.)(?:lk21[a-z0-9.]*|nontondrama\.[a-z.]+|layanfilem\.my)$/i;

// Free public-proxy rotation (SCRAPER_FREE_PROXIES=1).
const { enabled: poolEnabled, viaPool, warm } = require('./proxy-pool');

async function fetchHtml(url, extraHeaders = {}) {
  // Source sites sit behind Cloudflare managed challenges that block
  // datacenter IPs (verified on Tencent Cloud, Dec 2026). Egress options, in
  // order of preference:
  //
  //   1. SCRAPER_WORKER_URL — a Cloudflare Worker that fetches the source from
  //      inside Cloudflare's own network (challenge never applies there).
  //      Free tier is plenty; see scripts/scraper-egress-worker.js.
  //   2. FLARESOLVERR_URL — self-hosted headless solver. Only works for
  //      challenge types FlareSolverr can actually beat; current managed
  //      challenges time it out (verified Dec 2026), kept as an option.
  //   3. SCRAPER_PROXY_URL — http(s)/socks5 proxy on a consumer-grade IP
  //      (residential service or local Cloudflare WARP in proxy mode).
  //   4. SCRAPER_FREE_PROXIES=1 — rotate through free public proxy lists,
  //      validated lazily (low pass rate; caching makes it workable).
  //   5. None set — direct fetch (residential / non-challenged IPs).
  //
  // Player hosts and poster CDNs are not challenged and always go direct.
  const urlHost = (() => { try { return new URL(url).hostname; } catch { return ''; } })();
  if (SOURCE_HOST_RE.test(urlHost)) {
    if (proxyAgent) {
      try {
        const res = await axios.get(url, {
          headers: { ...DEFAULT_HEADERS, ...extraHeaders },
          timeout: 30000,
          maxRedirects: 5,
          httpAgent: proxyAgent,
          httpsAgent: proxyAgent,
        });
        const html = typeof res.data === 'string' ? res.data : '';
        if (html.length < 2000 && /No server is available/i.test(html)) {
          const err = new Error('Upstream load balancer returned 503');
          err.status = 503;
          throw err;
        }
        return { $: cheerio.load(html), finalUrl: res.request?.res?.responseUrl || url, raw: res };
      } catch (e) {
        // Tunnel down / proxy dead — fall through to the next egress layer
        // so the site degrades instead of dying. Real upstream statuses
        // (404 etc.) propagate normally; ECONNREFUSED-style failures don't
        // carry a response.
        if (e.response) throw e;
        console.warn('[http] proxy egress failed, falling to next layer:', e.message);
      }
    }

    if (poolEnabled()) {
      // Warm the trusted set in the background — never wait for it here.
      warm().catch(() => {});
      const res = await viaPool((opts) => axios.get(url, {
        headers: { ...DEFAULT_HEADERS, ...extraHeaders },
        maxRedirects: 5,
        validateStatus: null,
        ...opts,
      }), { log: (m) => console.log('[proxy-pool]', m) });
      const html = typeof res.data === 'string' ? res.data : '';
      if (res.status >= 400) {
        const err = new Error(`Source returned ${res.status} via proxy`);
        err.status = res.status === 404 ? 404 : 502;
        throw err;
      }
      if (html.length < 2000 && /No server is available/i.test(html)) {
        const err = new Error('Upstream load balancer returned 503');
        err.status = 503;
        throw err;
      }
      return { $: cheerio.load(html), finalUrl: res.request?.res?.responseUrl || url, raw: null };
    }

    if (WORKER_URL) {
      const res = await axios.get(`${WORKER_URL}/?u=${encodeURIComponent(url)}`, {
        headers: { ...DEFAULT_HEADERS, ...extraHeaders },
        timeout: 30000,
        // The worker follows redirects itself and reports the final URL in
        // a response header.
        maxRedirects: 0,
      });
      const html = typeof res.data === 'string' ? res.data : '';
      // The upstream LB sometimes serves its own "503 Service Unavailable"
      // inside a 200 — surface it so caller failover rotates hosts.
      if (html.length < 2000 && /No server is available/i.test(html)) {
        const err = new Error('Upstream load balancer returned 503');
        err.status = 503;
        throw err;
      }
      return { $: cheerio.load(html), finalUrl: res.headers['x-final-url'] || url, raw: null };
    }

    if (flareConfigured()) {
      let html, finalUrl;
      try {
        ({ html, finalUrl } = await flareGet(url));
      } catch (e) {
        // FlareSolverr itself unreachable — direct fetch may still work.
        console.warn('[http] flare transport error, falling back to direct:', e.message);
      }
      if (html !== undefined) {
        if (html.length < 2000 && /No server is available/i.test(html)) {
          const err = new Error('Upstream load balancer returned 503');
          err.status = 503;
          throw err;
        }
        return { $: cheerio.load(html), finalUrl, raw: null };
      }
    }
  }
  const res = await axios.get(url, {
    headers: { ...DEFAULT_HEADERS, ...extraHeaders },
    timeout: 20000,
    maxRedirects: 5,
  });
  return { $: cheerio.load(res.data), finalUrl: res.request?.res?.responseUrl || url, raw: res };
}

// Promise.all with concurrency cap
async function pMap(items, mapper, limit = 8) {
  const out = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const idx = i++;
      if (idx >= items.length) return;
      try { out[idx] = await mapper(items[idx], idx); }
      catch { out[idx] = null; }
    }
  });
  await Promise.all(workers);
  return out;
}

module.exports = {
  axios, cheerio, USER_AGENT, DEFAULT_HEADERS, fetchHtml, pMap,
  httpAgent, httpsAgent, dohResolveIps, SOURCE_HOST_RE,
};
