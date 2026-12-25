# LESSONS — SinepilStream Outage & Bypass Record (Dec 2026)

Complete record of the December 2026 scraping outage: what broke, every bypass
attempt with its outcome, the final architecture, and a runbook for the next
breakage. Written so future-us doesn't re-run failed experiments.

---

## 1. Incident summary

The deployed app (VPS, Tencent Cloud) could no longer scrape either source.
Five independent layers were broken **at the same time**:

| # | Layer | Symptom | Root cause |
|---|-------|---------|------------|
| 1 | DNS | `ERR_TLS_CERT_ALTNAME_INVALID` / `EPROTO` on every source host | ISP DNS hijack (Telkomsel "Internet Baik") — domains resolved to the blockpage `internetbaik.telkomsel.com` |
| 2 | Domains | Dead hosts even with real IPs | Movie site: `lk21official.cc` → `tv.lk21official.dev`. Series: `nontondrama.my` → `tv.nontondrama.vip`. Poster CDN: → `poster.assetsy.de` |
| 3 | Player protocol | Players resolved but empty | Pages ship plain `videonode.de/iframe3/<vendor>/<id>` URLs now; wrapper page resolves itself via `POST /api.php {host, id} → {embedUrl}` (old XOR-token / playeriframe.sbs flow is gone) |
| 4 | Playback | Player tabs showed "Embedding blocked" | Vendor matrix changed: `hydrax` (abyssplayer.com) plays in iframes; `cast` (Byse player, ntwwju5fb.org) is origin-locked to `videonode.de`; `p2p` (playcdn.de) is CSP `frame-ancestors`-locked |
| 5 | Egress IP | Everything above fixed locally but still 403 on the VPS | Cloudflare serves a **managed JS challenge to datacenter ASNs**. Residential IPs pass; Tencent IP (and Workers subrequests, WARP, curl-impersonate…) get challenged |

## 2. Bypass attempts — what worked and what didn't

Evidence preserved so nobody retries these blindly:

| Attempt | Result | Evidence |
|---------|--------|----------|
| DNS-over-HTTPS resolution | ✅ adopted | DoH returned real Cloudflare/DigitalOcean IPs while system DNS returned the Telkomsel blockpage CNAME |
| New host lists | ✅ adopted | 302 chains + `<link rel=canonical>` revealed the new domains |
| Videonode `api.php` POST | ✅ adopted | Mirroring the wrapper page's XHR gives `{"embedUrl": …}` with no PoW |
| Drop cast/p2p vendors | ✅ adopted | Headless Chromium: cast 403 "Embedding blocked"; p2p CSP header; hydrax 206 `video/mp4` readyState 4 |
| **Cloudflare Worker egress** | ❌ | Worker subrequests get challenged too — the source's bot-fight config challenges *everything* except consumer IPs. Worker faithfully returned the 403 "Just a moment" page (5 KB challenge HTML) |
| **FlareSolverr 3.5.2 sidecar** | ❌ | `Error solving the challenge. Timeout after 60.0 seconds` on every request, queue depth 22. Also: container needs ~8 s Chromium boot → must healthcheck-gate the app (`depends_on: service_healthy`), otherwise the app races it and canary fails with ECONNREFUSED storms. Removed from compose (cost ~650 MB for zero solves) |
| **Cloudflare WARP (proxy mode) on VPS** | ❌ | `warp-cli mode proxy` + SOCKS5 → still 403 challenge. WARP's egress pool is consumer-ish but bot-heavy |
| **curl-impersonate (Chrome 116 fingerprint)** | ❌ | Perfect TLS/JA3 fingerprint from a datacenter IP → still 403. Fingerprint does not outweigh IP reputation |
| **r.jina.ai Reader (free)** | ❌ | Their fetcher gets challenged as well — returned the challenge page |
| **Free rotating proxy pool** | ✅ adopted | Pulls from TheSpeedX / monosans / proxyscrape lists (thousands of proxies, hourly-refreshed). Lazy validation + background warm-up finds the ~1–5 % that pass CF. Cold request: minutes; warm: ~13 s per cache miss — acceptable because of 10–30 min response caching |
| **Residential proxy (paid)** | ✅ trivially works | `SCRAPER_PROXY_URL` env (http/socks5) — same code path, for when free stops being enough |

## 3. Final egress architecture

`lib/http.js::fetchHtml` routes source-host requests (never player hosts or
poster CDNs — they aren't challenged) through the first configured layer:

```
1. SCRAPER_PROXY_URL        http(s)/socks5 proxy — consumer/residential IP
2. SCRAPER_FREE_PROXIES=1   free public-proxy pool with validation + warm-up
3. SCRAPER_WORKER_URL       Cloudflare Worker egress (works if the source
                            ever relaxes its bot-fight config)
4. FLARESOLVERR_URL         self-hosted solver (kept for future challenge types)
5. (none)                   direct fetch — residential IPs need nothing
```

Production currently runs **#2** (free pool). Debug pipeline per request:
DoH lookup (skip when proxied) → LB-503-in-200 detection → host failover →
response cache.

## 4. Playback pipeline (as of Dec 2026)

```
detail page <a data-url="https://videonode.de/iframe3/<vendor>/<id>">
  → POST videonode.de/api.php (host, id)  → {"embedUrl": "https://…"}
  → vendor hydrax → abyssplayer.com embed — plays directly in our iframe
    vendor cast   → Byse — origin-locked, DROPPED
    vendor p2p    → playcdn.de — CSP-locked, DROPPED
```

Media behind abyssplayer streams from a rotating `trycloudflare.com` tunnel
URL that the player decrypts client-side per view — never cache media URLs.

## 5. Runbook — when scraping breaks again

Work top-down; stop at the first green:

```bash
# 1. DNS hijack? (expect Cloudflare/DO IPs, not 202.3.218.139 / internetbaik CNAME)
dig +short tv1.lk21official.dev

# 2. Sites alive at all? (expect 200 + articles on both)
UA="Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
curl -sL -A "$UA" "https://tv1.lk21official.dev/" -o /tmp/a.html -w "%{http_code} "; grep -c "<article" /tmp/a.html
curl -sL -A "$UA" "https://tv.nontondrama.vip/" -o /tmp/b.html -w "%{http_code} "; grep -c "<article" /tmp/b.html

# 3. Domain rotated? Read the redirect/canonical
curl -s -A "$UA" -D - -o /dev/null "https://tv1.lk21official.dev/" | grep -i location
# (then DoH-lookup whatever host the Location header names, update CANDIDATES)

# 4. Player protocol rotated? Open a detail page and look at:
#    - data-url format (videonode? tokens? wrappers?)
#    - the wrapper page's own JS: what does it POST, to where?
#    Mirror that in lib/resolver.js; update BLOCKED_EMBED_HOST_RE /
#    VIDEONODE_DROP_VENDORS if vendors moved.

# 5. VPS still 403? Then it's egress. Check which layer is configured
#    (docker compose exec sinepilstream env | grep -E 'SCRAPER|FLARE') and
#    try the next layer in the ladder from section 3. The free pool logs
#    progress: docker compose logs sinepilstream | grep proxy-pool

# 6. Full smoke after any change:
node scripts/smoke-player-check.js
```

### Smoke / canary

- `scripts/smoke-player-check.js` — host classification, movie detail,
  episode players, both series↔movie handoffs. Asserts the **default player
  tab is never origin-locked** (cast/Byse regression guard).
- `deploy.sh` canary: `CANARY_SLUG=<live-slug> make deploy` — the default
  slug ages out; always pass a currently-live movie slug.

## 6. Process lessons

1. **Diagnose DNS hijacks with `curl --resolve host:443:IP`** — tests the real
   server with correct SNI while bypassing the hijacked resolver. Comparing
   `dig` (hijacked) vs a DoH query (real) identified layer #1 in minutes.
2. **Kill response caches before judging fixes.** A stale SQLite
   `response_cache` entry returned old-shaped success and hid a regression
   during testing (invalidate via `scraper.invalidateCache(key)` or let
   `deploy.sh` flush it).
3. **Deploy races are real**: short-form `depends_on` waits for *container
   start*, not readiness. FlareSolverr needed a healthcheck + `service_healthy`
   or the app's first fetches hit ECONNREFUSED and canary failed while the
   solver was still booting Chromium.
4. **Server-only config belongs in `docker-compose.override.yml`** (gitignored).
   A one-line uncommitted tweak in the tracked compose file broke `git pull`
   on the VPS twice before we moved it.
5. **The pipeline is only as healthy as its weakest layer, and layers fail
   independently** — always bisect: DNS → TCP/TLS → HTTP status → body shape
   → parse → player resolution → embed. Each hop has a different fix.
6. **Test fixes from the same network that fails.** Everything passed from a
   residential Mac and failed from the VPS — five hours of the incident were
   the egress layer, invisible from local testing.
7. **Free-tier bypass services share the same weakness**: anything Cloudflare
   can score as "not a residential browser" (Workers, WARP, FlareSolverr's
   headless Chromium, jina's fetcher) gets challenged. Consumer IPs are the
   only reliable free egress — hence the proxy pool.
8. **Check a PR's merge state before pushing follow-up work to its branch.**
   Commits pushed to a merged PR's branch vanish silently ("Everything
   up-to-date" push, PR can't be reopened, changes invisible to everyone).
   After any `gh pr merge`, start follow-up work from a fresh branch off
   `origin/main` — or the fix never lands (cost: a broken healthcheck sat
   invisible on a merged branch while deploys kept failing).
9. **Safety defaults (memory caps, timeouts, healthchecks) belong in the
   tracked repo, not per-server overrides.** An uncapped solver container
   starved co-hosted apps on a 2 GB box. Overrides are for values that
   genuinely differ per server (env URLs, feature flags) — not invariants.
10. **A healthcheck must use only what exists in the target image.** The
    byparr healthcheck failed forever because it assumed bash's `/dev/tcp`
    (image ships dash) and system `python3` (image ships only uv). Verify
    with `docker compose exec <svc> sh -c 'which python3 python bash curl'`
    before writing the probe.

## 7. Related PRs (the audit trail)

| PR | What |
|----|------|
| #11 | DoH DNS agent + new hosts + videonode player protocol + playback fixes |
| #12 | FlareSolverr sidecar (later removed) |
| #13 | FlareSolverr healthcheck/readiness race |
| #14 | Deploy cold-start budgets |
| #15 | Cloudflare Worker egress |
| #16 | `SCRAPER_PROXY_URL` http/socks5 egress |
| #17 | Free rotating proxy pool (`SCRAPER_FREE_PROXIES=1`) |
| #18 | Home-egress proxy (optional tunnel; pool burst hardening) |
| #19 | Serve-stale-on-error + SOCKS5 pool sources + background pre-warm |
| #20 | Byparr solver sidecar (patchright/camoufox) |
| #21 | Byparr healthcheck fix + memory caps in tracked compose |
