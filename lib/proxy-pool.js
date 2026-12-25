// Free-proxy pool — zero-cost egress for CF-challenged source sites.
//
// Pulls fresh proxies from public hourly-updated lists, validates each proxy
// lazily (a proxy is only trusted after it has served a real source page),
// and rotates with health tracking. Free proxies are mostly datacenter IPs
// that CF also challenges — expect a low pass rate; the pool exists to find
// the few that get through. The app's response caching (10–30 min TTLs) is
// what makes this viable: only cache misses touch the pool.
//
// Enable with SCRAPER_FREE_PROXIES=1.

const net = require('net');

// Hosts that serve plain "host:port" proxy lists. http and socks5 lists are
// mixed — socks proxies are flagged less often by CF and roughly double the
// pool. Entry type is detected lazily (first byte of the CONNECT response).
const LIST_SOURCES = [
  'https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt',
  'https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/socks5.txt',
  'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt',
  'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/socks5.txt',
  'https://api.proxyscrape.com/v2/?request=displayproxies&protocol=http&timeout=8000&ssl=yes&anonymity=all',
  'https://api.proxyscrape.com/v2/?request=displayproxies&protocol=socks5&timeout=8000&anonymity=all',
];

const REFRESH_INTERVAL_MS = 30 * 60 * 1000;
const MAX_STRIKES = 2;          // consecutive failures before a proxy is dropped
const CANDIDATES_PER_REQUEST = 3; // how many proxies to try before giving up

// Own axios instance — deliberately NOT the app default (the DoH agent):
// proxy connections resolve DNS through the proxy itself.
const axios = require('axios');
const poolAxios = axios.create({ timeout: 12000 });

let raw = [];                  // untested "host:port" strings, insertion-ordered
let rawCursor = 0;
const good = new Set();        // proven proxies
const strikes = new Map();     // proxy -> consecutive failures
const cooling = new Map();     // proxy -> ts until which we won't retry it
let lastRefresh = 0;
let refreshing = null;

function enabled() {
  return process.env.SCRAPER_FREE_PROXIES === '1';
}

// Pull fresh lists. Never throws — pool just stays empty on failure.
async function refresh() {
  if (refreshing) return refreshing;
  refreshing = (async () => {
    for (const src of LIST_SOURCES) {
      const isSocks = /socks5/.test(src);
      try {
        const res = await poolAxios.get(src, { timeout: 15000 });
        const text = typeof res.data === 'string' ? res.data : '';
        for (const line of text.split('\n')) {
          const p = line.trim();
          if (p && net.isIPv4(p.split(':')[0]) && /^\d{2,5}$/.test(p.split(':')[1] || '')) {
            const entry = isSocks ? `socks:${p}` : p;
            if (!good.has(entry) && !raw.includes(entry)) raw.push(entry);
          }
        }
      } catch { /* source down — others may still work */ }
    }
    lastRefresh = Date.now();
    // Cap memory: keep the freshest 10k candidates.
    if (raw.length > 10000) raw = raw.slice(-10000);
  })().finally(() => { refreshing = null; });
  return refreshing;
}

function pick() {
  // Prefer proven-good proxies first (sticky until they fail).
  if (good.size > 0) {
    return { proxy: good.values().next().value, proven: true };
  }
  if (rawCursor >= raw.length) {
    if (Date.now() - lastRefresh > REFRESH_INTERVAL_MS) refresh();
    if (rawCursor >= raw.length) return null;
  }
  const proxy = raw[rawCursor++];
  return { proxy, proven: false };
}

function markGood(proxy) {
  good.add(proxy);
  strikes.delete(proxy);
  cooling.delete(proxy);
}

function markBad(proxy) {
  if (good.has(proxy)) {
    // A proven proxy gets one more chance later, not immediate exile.
    good.delete(proxy);
    strikes.set(proxy, 1);
    cooling.set(proxy, Date.now() + 60 * 1000);
  } else {
    const n = (strikes.get(proxy) || 0) + 1;
    strikes.set(proxy, n);
    if (n >= MAX_STRIKES) strikes.delete(proxy); // forget; cooling prevents hammering
    cooling.set(proxy, Date.now() + 10 * 60 * 1000);
  }
}

// Next candidate that isn't cooling down, or null.
function candidate() {
  for (;;) {
    const c = pick();
    if (!c) return null;
    const until = cooling.get(c.proxy);
    if (until && until > Date.now()) continue;
    return c;
  }
}

// Background warm-up: validate raw candidates in parallel batches until the
// trusted set reaches the target size. With a ~1–5 % pass rate through CF,
// filling 8 slots takes a few hundred tests — minutes of background work, so
// never make a request wait for it. Kicked on module load (when enabled) and
// re-run whenever the trusted pool shrinks.
const WARM_TARGET = 24;
const WARM_BATCH = 24;
let warming = null;

// Entry type is tagged at list-pull time: "socks:host:port" vs "host:port".
function makeAgent(proxy) {
  const HttpsProxyAgent = require('https-proxy-agent').HttpsProxyAgent;
  const SocksProxyAgent = require('socks-proxy-agent').SocksProxyAgent;
  return proxy.startsWith('socks:')
    ? new SocksProxyAgent(`socks5://${proxy.slice(6)}`)
    : new HttpsProxyAgent(`http://${proxy}`);
}

async function warm() {
  if (warming) return warming;
  warming = (async () => {
    while (good.size < WARM_TARGET && rawCursor < raw.length) {
      const batch = [];
      while (batch.length < WARM_BATCH && rawCursor < raw.length) batch.push(raw[rawCursor++]);
      await Promise.all(batch.map(async (p) => {
        try {
          const agent = makeAgent(p);
          const res = await poolAxios.get('https://tv1.lk21official.dev/', {
            httpsAgent: agent,
            httpAgent: agent,
            maxRedirects: 5,
            validateStatus: null,
          });
          if (res.status === 200 && typeof res.data === 'string' && res.data.includes('<article')) markGood(p);
          else markBad(p);
        } catch { markBad(p); }
      }));
    }
  })().finally(() => { warming = null; });
  return warming;
}

// The home view bursts 8 rails through the pool at once; a request only
// re-kicks warm-up when the trusted set can't cover that burst.
if (enabled()) {
  const kick = () => { if (good.size < WARM_TARGET && rawCursor < raw.length) refresh().then(() => warm()); };
  kick();
  setInterval(kick, 3 * 60 * 1000).unref();
}

// Run `fn(axiosOpts)` through up to CANDIDATES_PER_REQUEST proxies.
// Returns the first successful response; throws the last error otherwise.
async function viaPool(mkRequest, { log } = {}) {
  // First request in a fresh process: wait for the initial list pull rather
  // than failing on an empty pool.
  if (raw.length === 0 && lastRefresh === 0) await refresh();
  let lastErr = null;
  for (let i = 0; i < CANDIDATES_PER_REQUEST; i++) {
    const c = candidate();
    if (!c) {
      if (lastErr) throw lastErr;
      const err = new Error('proxy pool exhausted');
      err.status = 502;
      throw err;
    }
    const agent = makeAgent(c.proxy);
    try {
      const res = await mkRequest({ httpAgent: agent, httpsAgent: agent, timeout: 10000 });
      markGood(c.proxy);
      if (log && !c.proven) log(`proxy OK: ${c.proxy} (trusted pool: ${good.size})`);
      return res;
    } catch (e) {
      markBad(c.proxy);
      lastErr = e;
    }
  }
  throw lastErr || new Error('proxy pool failed');
}

function stats() {
  return { trusted: good.size, untested: Math.max(0, raw.length - rawCursor), lastRefresh };
}

module.exports = { enabled, viaPool, warm, refresh, stats };