# How SinepilStream Scraping Works

SinepilStream scrapes two upstream sources:

| Kind    | Primary host              | Notes                                                        |
|---------|---------------------------|--------------------------------------------------------------|
| Movies  | `tv.lk21official.dev`     | WordPress-based movie catalogue (rotates — see failover below) |
| Series  | `tv.nontondrama.vip`      | Same operator as the movie site; shared slug/schema conventions |

Both expose schema.org-microdata listings and JSON-LD detail pages, and both now ship players as `videonode.de/iframe3/<vendor>/<id>` URLs. That let us build one shared player resolver and one shared card extractor — see [ARCHITECTURE.md](ARCHITECTURE.md) for how the modules are wired.

> **DNS hijack note (Dec 2026):** on some Indonesian ISPs (Telkomsel "Internet
> Baik") every source domain resolves to the ISP block page, which surfaces as
> `ERR_TLS_CERT_ALTNAME_INVALID` / `EPROTO`. `lib/http.js` ships a DoH-aware
> HTTP(S) agent (Cloudflare → Google → system resolver fallback) so all
> outbound scraping resolves real A records via DNS-over-HTTPS.

---

## Request flow (high level)

```
User browser
    │ GET /api/home?kind=movie|series
    ▼
SinepilStream server (Node.js / Express)
    │
    ├─ lib/cache.js   : SQLite response cache (SWR + in-flight coalescing)
    ├─ lib/sources/*  : upstream HTML / JSON-LD scraping
    ├─ lib/resolver.js: opaque token / playeriframe.sbs wrapper → inner player URL
    └─ lib/decrypt.js : XOR-decoder — turns opaque tokens into playeriframe.sbs wrapper URLs

Browser renders rails of cards. Clicking a card →
    GET /api/movie/:slug  or  /api/series/:slug
        ↓ (cached on server, parsed from JSON-LD)
    Returns metadata + pre-resolved player list
        ↓
    Browser embeds <iframe src="…emturbovid.com/…">  (direct when possible)
```

All scraping runs server-side. The browser never talks to the source sites directly — only to our server, which fetches and transforms on the fly.

---

## 1. Browse & listing

Cards on each source share the same schema.org markup:

```html
<article itemscope itemtype="https://schema.org/Movie">
  <a itemprop="url" href="/slug-year" title="Nonton movie/series …">…</a>
  <h3 class="poster-title" itemprop="name">Title</h3>
  <img itemprop="image" src="https://static-jpg.lk21.party/…">
  <span itemprop="ratingValue">8.2</span>
  <span class="year" itemprop="datePublished">2026</span>
  <span class="episode">EPS <strong>4</strong></span>   <!-- series only -->
  <span class="duration">S.1</span>                       <!-- series only -->
  <meta itemprop="genre" content="Comedy, Drama, Romance">
</article>
```

`extractCards($)` (each in `lib/sources/movies.js` and `lib/sources/series.js`) walks these and returns flat card objects. Series cards carry `total_seasons` and `total_episodes` derived from the `.duration` and `.episode` badges.

Both sources support:

```
GET /                      — latest
GET /year/YYYY/            — by release year
GET /genre/<slug>/         — by genre (limited set confirmed on series)
```

Each supported path becomes a rail on the home view (`lib/index.js` → `MOVIE_HOME_RAILS` / `SERIES_HOME_RAILS`).

---

## 2. Search

The movie site's autocomplete API at `gudangvape.com/search.php` is **shared** between the movie and series sites — it returns both kinds with a `type` field:

```json
GET https://gudangvape.com/search.php?s=young+sheldon
{ "data": [
  { "slug": "young-sheldon-2017", "title": "Young Sheldon (2017) - Series",
    "type": "series", "season": 7, "episode": 14, "rating": 7.6 }
]}
```

`lib/sources/movies.js` splits the response:
- `search(q)` → keeps `type === 'movie'`, returns movie-shaped cards.
- `searchSeries(q)` → keeps `type === 'series'`, returns series-shaped cards (also upserted into the local `series` table so future offline searches work).

The facade's `search()` (`lib/index.js`) combines `movieSource.search` + `movieSource.searchSeries` + `seriesSource.search` (local-DB fallback) and dedupes by slug.

---

## 3. Detail scraping

### Movies

```
GET http://<active-host>/<slug>/
```

Metadata comes from the JSON-LD `Movie` block. Three fallback checks detect pages that are actually series:

1. HTTP redirect to a different host → the source redirected to nontondrama.
2. JS countdown markup (`#openNow` or `main.card`) → series interstitial.
3. `@type: TVSeries` in JSON-LD.

Any hit → the slug is removed from the movies table and the API returns `{ isSeries: true }` so the frontend hands off to `openSeries`.

### Series

```
GET https://tv.nontondrama.vip/<slug>
```

Series detail pages inline two JSON blocks we read directly:

```html
<script id="watch-history-data" type="application/json">
  {"id":…, "title":…, "rating":…, "total_eps":…, "total_season":…, "poster":…, "year":…}
</script>

<script id="season-data" type="application/json">
  {"1":[{"s":1,"episode_no":1,"title":"…","slug":"…-season-1-episode-1-2023"},…], "2":[…]}
</script>
```

Plus JSON-LD `TVSeries` for description / director / cast / genre.

**HTML-entity quirk**: the inline JSON sometimes contains `&#039;` (HTML-encoded apostrophe) inside string values — valid JSON, but when `textContent` on the frontend prints it back the entity displays literally. `series.js` runs `decodeEntities()` on every scraped text field after `JSON.parse()` to fix this.

---

## 4. Player resolution — the videonode api.php POST

Player URLs aren't on the source page directly, but resolving them needs exactly one small request: each player tab is a `videonode.de/iframe3/<vendor>/<id>` URL whose wrapper page resolves itself client-side by POSTing the vendor + id to `https://videonode.de/api.php`, which answers with the real embed URL. We mirror that POST in Node.

### What the source page actually contains

Player tabs are `<a data-url>` rows (mirrored into a `<select>` for the mobile dropdown):

```html
<ul id="player-list">
  <li><a data-url="https://videonode.de/iframe3/p2p/jpxkz7hVWmO8txhPJW5nBw" data-server="p2p">P2P</a></li>
  <li><a data-url="https://videonode.de/iframe3/cast/_BjoiGiJH8HnRorkYL9plA" data-server="cast">CAST</a></li>
  <li><a data-url="https://videonode.de/iframe3/hydrax/PwN4j_Y2dLXnp6-cZXu-Ng" data-server="hydrax">HYDRAX</a></li>
</ul>
```

### The resolution

Upstream's wrapper page (`view-source:` on any `iframe3` URL) does this on DOMContentLoaded:

```js
xhr.open("POST", "/api.php", true);
xhr.setRequestHeader("Content-Type", "application/x-www-form-urlencoded");
xhr.send("host=" + host + "&id=" + id);   // response: {"embedUrl": "https://…"}
// …then sets <iframe id="video-iframe">.src = response.embedUrl
```

### Implementation

`lib/resolver.js` mirrors the POST server-side (`resolveVideonode`):

1. Parse the `data-url` with `VIDEONODE_IFRAME_RE` → `{ vendor, id }`.
2. `POST https://videonode.de/api.php` (`host=<vendor>&id=<id>`, form-encoded, `Referer`/`Origin: videonode.de`).
3. Read `embedUrl` from the JSON response; sanity-check it's an http(s) URL.

Per-vendor embed hosts observed (Dec 2026) and whether they play inside our iframe:

| Vendor | Embed host | Plays from our domain? |
|---|---|---|
| `hydrax` | `abyssplayer.com` | **Yes** — no CSP/XFO, inline encrypted blob, verified in headless Chromium (206 video/mp4, readyState 4). Default playback path. |
| `cast` | `ntwwju5fb.org` ("Byse" player) | No — video owner's `embed_domain_allowed` = `videonode.de` only; its API 403s every other origin ("Embedding blocked on this site"). Dropped at vendor level. |
| `p2p` | `playcdn.de` | No — `CSP: frame-ancestors` locked to the source's own domains; proxying breaks its player JS. Dropped. |

**Caching:** `player:<data-url>` (TTL 12 h) caches the resolved `embedUrl`. A warm detail page therefore costs zero upstream hits end to end.

**Legacy paths still supported** (older pages / rotations): plain `playeriframe.sbs` wrapper URLs (HTTP fetch + `<iframe src>` dig) and opaque XOR tokens (`Lk21SuksesSelaluJayaJayaJaya!` key, see `lib/decrypt.js`). Both fed through the same cache and resolve chain.

### Performance

| Stage | Time |
|---|---|
| api.php POST per token (cold) | ~150–300 ms |
| Warm cache hit | 0 ms |
| Cold detail scrape end-to-end (all tokens in parallel) | ~400–800 ms |

### When this breaks (and what we do about it)

| Failure mode | Effect | Recovery |
|---|---|---|
| Upstream rotates the embed host behind api.php (`ntwwju5fb.org` is a rotating-name host) | Resolution still works (we return whatever `embedUrl` says); only the `/api/proxy` allowlist in `lib/security.js` needs the new domain | Add the new host to `EMBED_HOST_ALLOWLIST` |
| Upstream changes/requires headers on `/api.php` | `resolveVideonode` returns null → players dropped | Replay the wrapper page's XHR in a browser and mirror any new headers |
| Upstream switches vendor paths (`/iframe3/…`) | `videonodeParts` stops matching; URLs fall to the legacy resolver and fail | Update `VIDEONODE_IFRAME_RE` in `lib/resolver.js` |
| Upstream changes container element selectors (`#player-list`, `#player-select`) | `rawPlayers` ends up empty in `lib/sources/movies.js` before resolution even runs | Update the cheerio selectors in `getMovie`/`getEpisode` |
| Upstream returns a wrapper URL that's neither videonode nor `playeriframe.sbs` | Legacy resolver passes it through / proxies it | Usually still embeddable |

### Common post-resolution

- Drop the `cast` vendor (Byse player) — origin-locked to `videonode.de`, never plays from our domain.
- Drop `playcdn.de` (the p2p vendor's embed host) — it sets `CSP: frame-ancestors` limited to the source's own domains and its player JS calls its own origin's api.php, which breaks under our proxy rewrite.
- HYDRAX (`abyssplayer.com`) is the default (and usually only) playable tab. Its media streams from a rotating `trycloudflare.com` tunnel URL that the player decrypts client-side per view — do not cache media URLs.
- The frontend ends up with pre-resolved `finalUrl` values, so clicking a player tab is instant — no round-trip.

---

## 5. Bypassing anti-scraping

### UA + Referer

Source servers reject bot-like UAs. We send a realistic Chrome UA everywhere (`lib/http.js::DEFAULT_HEADERS`), plus site-appropriate `Referer`/`Origin` on player-wrapper requests.

### CSP `frame-ancestors` on inner players

Some inner players (e.g. `emturbovid.com`) set `Content-Security-Policy: frame-ancestors` that blocks embedding. Our resolver HEADs the final URL first; if CSP is present, the URL is routed through `/api/proxy` which fetches the HTML server-side, strips the CSP header, and injects a referrer-spoof + ad-blocker script before sending it back.

### Cloudflare JS challenge on player backends

Backends like `short.icu` (HYDRAX), `abysscdn.com`, and `cloud.hownetwork.xyz` (P2P) are protected by Cloudflare's JS challenge. We don't try to solve it; we embed the CAST/HYDRAX/TURBOVIP URLs directly in an `<iframe>` in the user's real browser, which can solve the challenge natively. Only the wrapper-resolution step happens server-side.

### `document.referrer` checks

Some players read `document.referrer` at runtime. Our proxy injects a property override so `document.referrer` returns the source-site origin:

```js
Object.defineProperty(document, 'referrer', {
  get: () => 'https://<active-host>/',
  configurable: true,
});
```

### Opaque player tokens (legacy)

Older pages ship player tabs as opaque IDs that XOR-decode (with a hardcoded key lifted from upstream's `player.js`) to `playeriframe.sbs` wrapper URLs. `lib/decrypt.js` still mirrors that decode; the current pages use the videonode protocol instead (Section 4).

### Source host rotation

The movie site rotates subdomains and TLDs (`tv10.lk21official.cc` → `tv.lk21official.dev`), and the series site moves root domains entirely (`nontondrama.my` → `nontondrama.vip`). `lib/sources/*-host.js` keeps candidate lists, probes them on startup, caches the active host, adopts redirect targets, and silently rotates on network failure (ECONNREFUSED / ENOTFOUND / timeout / ECONNRESET / TLS errors).

---

## 6. What we can't bypass

| Barrier                                       | Reason                                                      |
|-----------------------------------------------|-------------------------------------------------------------|
| CSP `frame-ancestors` on `playcdn.de` (p2p embed host) | Limits framing to the source's own domains; its player JS also calls api.php on its own origin, which breaks under proxy rewrite |
| Hostname verification inside player JS        | `window.location` is only accurate when the player is embedded directly, not proxied through our domain |
| Video-playback progress                       | Cross-origin iframes hide all media events — "Recently Watched" shows opens, not completions |
