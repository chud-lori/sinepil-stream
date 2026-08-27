const { axios, cheerio, DEFAULT_HEADERS } = require('./http');
const { decryptTokens } = require('./decrypt');
const { readCache, writeCache } = require('./cache');

const PLAYER_HOST = 'https://playeriframe.sbs/';
const TOKEN_CACHE_TTL = 12 * 3600; // seconds

// Upstream ships two flavours of player srcs:
//   1. Plain URLs (https://playeriframe.sbs/...) — resolvable via HTTP.
//   2. Opaque tokens — XOR-decoded client-side (see lib/decrypt.js) to a
//      playeriframe.sbs wrapper URL, then resolved via HTTP just like #1.
function isEncryptedToken(src) {
  return typeof src === 'string' && src && !/^https?:\/\//i.test(src);
}

function isSupportedPlayerUrl(url) {
  return typeof url === 'string' && url.startsWith(PLAYER_HOST);
}

// Hosts we cannot deliver by EITHER route (all three verified 27 Aug 2026 on
// videonode.de):
//   1. Server-side fetch — Cloudflare WAF 403s every HTML path ("Sorry, you
//      have been blocked"), so resolveInnerUrl and /api/proxy both fail. Full
//      browser headers and every plausible Referer make no difference.
//   2. Top-level browser visit — 302s to the source site (referer hotlink guard).
//   3. Direct iframe — `X-Frame-Options: SAMEORIGIN`, so the browser refuses
//      the frame outright ("videonode.de refused to connect").
// Nothing we control changes any of those, so these players are demoted: kept
// only when they are the last option, never offered alongside a working one.
const BLOCKED_EMBED_HOST_RE = /(?:^|\.)videonode\.de$/i;

function isBlockedEmbedUrl(url) {
  try { return BLOCKED_EMBED_HOST_RE.test(new URL(url).hostname); }
  catch { return false; }
}

// --- Legacy HTTP resolver (kept for any direct playeriframe.sbs URLs) ---
async function resolveInnerUrl(playerUrl, { referer, origin } = {}) {
  try {
    const res = await axios.get(playerUrl, {
      headers: {
        ...DEFAULT_HEADERS,
        ...(referer ? { Referer: referer } : {}),
        ...(origin  ? { Origin:  origin  } : {}),
      },
      timeout: 8000,
      maxRedirects: 3,
    });
    const $ = cheerio.load(res.data);
    let innerUrl = '';
    $('iframe').each((_, el) => {
      const src = $(el).attr('src') || '';
      const h = parseInt($(el).attr('height') || '200', 10);
      const w = parseInt($(el).attr('width') || '200', 10);
      if (src && h > 1 && w > 1) { innerUrl = src; return false; }
    });
    if (!innerUrl) innerUrl = $('.embed-container iframe').first().attr('src') || '';
    return innerUrl || null;
  } catch {
    return null;
  }
}

// Resolve opaque tokens with per-token cache. Two-step: XOR-decode the token
// to a `playeriframe.sbs/iframe/...` wrapper URL (see ./decrypt.js), then
// HTTP-fetch that wrapper to extract the deeper embed iframe inside it.
async function resolveEncrypted(tokens, { referer, origin }) {
  const hits = tokens.map((t) => readCache(`player:${t.src}`));
  const misses = tokens.filter((_, i) => !hits[i]);

  let wrappers = [];
  if (misses.length) {
    try {
      wrappers = decryptTokens(misses.map((t) => t.src));
    } catch (e) {
      console.warn('[resolver] token decode failed:', e.message);
      wrappers = misses.map(() => null);
    }
  }

  // Step 2: resolve each wrapper URL to the deeper inner iframe.
  const innerResults = await Promise.all(misses.map(async (t, i) => {
    const wrapper = wrappers[i];
    if (!wrapper) return [t.src, null];
    const inner = isSupportedPlayerUrl(wrapper) && !isBlockedEmbedUrl(wrapper)
      ? await resolveInnerUrl(wrapper, { referer, origin })
      : wrapper; // Some tokens resolve to non-playeriframe URLs — pass through
    return [t.src, { finalUrl: inner, wrapperUrl: wrapper }];
  }));

  for (const [src, resolved] of innerResults) {
    if (resolved?.finalUrl) writeCache(`player:${src}`, resolved, TOKEN_CACHE_TTL);
  }
  const freshByToken = Object.fromEntries(innerResults);

  return tokens.map((t, i) => ({
    ...t,
    finalUrl: typeof hits[i]?.value === 'string'
      ? hits[i].value
      : (hits[i]?.value?.finalUrl || freshByToken[t.src]?.finalUrl || null),
    wrapperUrl: typeof hits[i]?.value === 'object'
      ? hits[i].value.wrapperUrl
      : (freshByToken[t.src]?.wrapperUrl || null),
  }));
}

// Given raw {label, src} players, resolve each to a finalUrl the frontend can
// embed. Routes opaque tokens through the XOR decoder, plain URLs through the
// HTTP wrapper resolver.
async function resolvePlayers(rawPlayers, { referer, origin } = {}) {
  const encrypted = rawPlayers.filter((p) => isEncryptedToken(p.src));
  const legacy    = rawPlayers.filter((p) => !isEncryptedToken(p.src));

  const [encResolved, legacyResults] = await Promise.all([
    encrypted.length ? resolveEncrypted(encrypted, { referer, origin }) : Promise.resolve([]),
    legacy.length
      ? Promise.allSettled(legacy.map((p) => (
          // Blocked hosts resolve to themselves — skip the HTTP dig, which
          // would only collect a WAF block page.
          isBlockedEmbedUrl(p.src)
            ? Promise.resolve(p.src)
            : resolveInnerUrl(p.src, { referer, origin })
        )))
      : Promise.resolve([]),
  ]);

  const legacyResolved = legacy.map((p, i) => ({
    ...p,
    finalUrl: legacyResults[i]?.status === 'fulfilled' ? legacyResults[i].value : null,
    wrapperUrl: p.src,
  }));

  // Preserve original order (encrypted/legacy can be interleaved in rawPlayers)
  const byKey = new Map();
  for (const r of [...encResolved, ...legacyResolved]) byKey.set(r.src, r);

  const resolved = rawPlayers.map((raw) => {
    const r = byKey.get(raw.src);
    if (!r) return null;
    // P2P (cloud.hownetwork.xyz) can't be embedded directly — drop silently
    if (/cloud\.hownetwork\.xyz/i.test(r.finalUrl || r.src)) return null;
    // Blocked host: proxying it fetches a WAF page and framing it is refused
    // by X-Frame-Options. Keep the direct URL so it still renders as a last
    // resort, but flag it so it loses to any player that actually works.
    if (isBlockedEmbedUrl(r.finalUrl || r.src)) {
      const url = isBlockedEmbedUrl(r.finalUrl) ? r.finalUrl : r.src;
      return { ...r, finalUrl: url, innerUrl: url, proxied: false, blocked: true };
    }
    if (!r.finalUrl) {
      // For legacy plain-URL srcs we can still proxy through the SSRF-guarded
      // /api/proxy. For opaque encrypted tokens there is nothing to proxy —
      // dropping the player is better than rendering an "Invalid URL" iframe.
      if (/^https?:\/\//i.test(r.src)) {
        return { ...r, finalUrl: `/api/proxy?url=${encodeURIComponent(r.src)}`, proxied: true };
      }
      return null;
    }
    return { ...r, proxied: false, innerUrl: r.finalUrl };
  }).filter(Boolean);

  // Drop the known-broken ones whenever something playable survives, so the
  // default tab is never a player that cannot load. If they're all we have,
  // keep them — a failing tab beats an episode with no players at all.
  const playable = resolved.filter((p) => !p.blocked);
  return playable.length ? playable : resolved;
}

module.exports = { PLAYER_HOST, isSupportedPlayerUrl, resolveInnerUrl, resolvePlayers };
