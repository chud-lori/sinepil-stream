const { axios, DEFAULT_HEADERS, fetchHtml, pMap } = require('../http');
const { movieStmts, indexMovies, indexSeries } = require('../db');
const { resolvePlayers } = require('../resolver');
const { scrubSourceNames } = require('./scrub');
const host = require('./movies-host');

// POSTER_BASE is the CDN the shared autocomplete API returns relative poster
// paths against. Verified 25 Dec 2026: poster.assetsy.de (static-jpg.lk21.party
// is gone; old paths still work on the new host).
const POSTER_BASE = 'https://poster.assetsy.de/wp-content/uploads/';

// Series detection signals — exclude from movie results
const SERIES_SLUG_RE = /\b(season|episode|eps|ep-?\d+|s\d{1,2}e\d{1,2})\b/i;
const SERIES_HOST_RE = /nontondrama|drakor|myasian|dramaqu/i;

function parseJsonLd($) {
  let result = {};
  let hasTvSeries = false;
  $('script[type="application/ld+json"]').each((_, el) => {
    try {
      const d = JSON.parse($(el).html().trim());
      const nodes = Array.isArray(d['@graph']) ? d['@graph'] : [d];
      for (const n of nodes) {
        if (!n || typeof n !== 'object') continue;
        const types = Array.isArray(n['@type']) ? n['@type'] : [n['@type']];
        if (types.includes('TVSeries')) hasTvSeries = true;
        if (types.some(t => ['Movie', 'TVSeries', 'VideoObject'].includes(t))) {
          result = { ...result, ...n };
        }
      }
    } catch (_) {}
  });
  result._hasTvSeries = hasTvSeries;
  return result;
}

function extractCards($) {
  const movies = [];
  const seen = new Set();

  $('article').each((_, el) => {
    const $el = $(el);
    const linkEl = $el.find('a[itemprop="url"]').first();
    const href = linkEl.attr('href') || '';
    const titleAttr = (linkEl.attr('title') || '').toLowerCase();
    if (!href) return;

    if (titleAttr.includes('nonton series')) return;
    if ($el.find('span.episode').length > 0) return;
    if (SERIES_HOST_RE.test(href)) return;

    const slug = href.replace(/^\//, '').replace(/\/$/, '');
    if (!slug || seen.has(slug)) return;
    seen.add(slug);
    if (SERIES_SLUG_RE.test(slug)) return;

    const imgEl = $el.find('img[itemprop="image"], img').first();
    let title = imgEl.attr('alt') || imgEl.attr('title') || '';
    title = title.replace(/\s*\(\d{4}\)\s*$/, '').trim();
    if (!title) return;

    const poster = imgEl.attr('src') ||
                   $el.find('source[type="image/jpeg"]').first().attr('srcset') || '';
    const rating = $el.find('span[itemprop="ratingValue"]').first().text().trim();
    const year   = $el.find('span.year, span[itemprop="datePublished"]').first().text().trim();
    const genre  = $el.find('meta[itemprop="genre"]').attr('content') || '';

    movies.push({ title, slug, poster, rating, year, genre });
  });

  return movies;
}

function isNetworkError(e) {
  return !e.response || e.code === 'ECONNREFUSED' || e.code === 'ENOTFOUND'
      || e.code === 'ETIMEDOUT' || e.code === 'ECONNRESET';
}

// Wrap a source fetch with a single retry against the next candidate host
// when the current host is unreachable. 404 / 4xx pass through unchanged —
// those are real "not found" signals, not host outages. Goes through
// fetchHtml so FlareSolverr/DoH handling applies uniformly.
async function fetchWithFailover(pathFromBase, extraHeaders = {}) {
  const attempt = async () => {
    const { $, finalUrl, raw } = await fetchHtml(`${host.getBase()}${pathFromBase}`, extraHeaders);
    return { $, finalUrl, status: raw?.status ?? 200 };
  };
  let out;
  try {
    out = await attempt();
  } catch (e) {
    if (!isNetworkError(e) && e.response?.status !== 403) throw e;
    // 403 = Cloudflare challenge on a dead/rotated mirror — rotate too.
    host.rotateAfterFailure();
    out = await attempt();
  }
  return out;
}

// Does this look like a page served by the source site at all? A real listing
// page keeps its nav/footer chrome even when the genre has no results; a dead
// mirror's redirect interstitial has neither. Without this check, an
// interstitial (HTTP 200, zero cards) is indistinguishable from an empty genre
// and gets cached as an empty rail.
function looksLikeSourcePage($) {
  return $('nav').length > 0 || $('footer, .footer').length > 0;
}

async function getMovie(slug) {
  // Upstream changed routing in 2026-05: /slug/ now 404s, /slug returns 200
  // (and internally rewrites to ?page=slug). Keep the no-slash form.
  const pathFromBase = `/${slug}`;

  let res;
  try {
    res = await fetchWithFailover(pathFromBase, DEFAULT_HEADERS);
  } catch (e) {
    if (e.response?.status === 404 || e.status === 404) {
      movieStmts.delete.run(slug);
      const err = new Error('Movie not found on source site');
      err.status = 404;
      throw err;
    }
    throw e;
  }

  const $ = res.$;
  const finalUrl = res.finalUrl || `${host.getBase()}${pathFromBase}`;
  const finalHost = (() => { try { return new URL(finalUrl).hostname; } catch { return ''; } })();
  const baseHost  = host.currentHost();
  if (finalHost && finalHost !== baseHost && host.isKnownMovieHost(finalHost)) {
    host.adoptHost(finalHost);
  }
  if (finalHost && baseHost && finalHost !== baseHost && SERIES_HOST_RE.test(finalHost)) {
    movieStmts.delete.run(slug);
    return { isSeries: true, slug };
  }

  if ($('#openNow').length > 0 || $('main.card').length > 0) {
    movieStmts.delete.run(slug);
    return { isSeries: true, slug };
  }

  const ld = parseJsonLd($);
  if (ld._hasTvSeries || ld['@type'] === 'TVSeries') {
    movieStmts.delete.run(slug);
    return { isSeries: true, slug, title: ld.name || slug };
  }

  let title = ld.name ||
    $('meta[property="og:title"]').attr('content') ||
    $('h1').first().text().trim() || slug;
  title = scrubSourceNames(title
    .replace(/^Lk21\s+Nonton\s+/i, '')
    .replace(/\s+Sub Indo.*$/i, '')
    .replace(/\s*\|\s*Streaming.*$/i, '')
    .replace(/\s*\(\d{4}\)\s*$/, '')
    .trim());

  const poster      = ld.image?.url || ld.image || $('meta[property="og:image"]').attr('content') || '';
  const description = scrubSourceNames(ld.description || $('meta[property="og:description"]').attr('content') || $('meta[name="description"]').attr('content') || '');
  const genre       = Array.isArray(ld.genre) ? ld.genre.join(', ') : (ld.genre || '');
  const year        = String(ld.datePublished || '').slice(0, 4) || '';
  const rating      = String(ld.aggregateRating?.ratingValue || '');
  const duration    = ld.duration || '';
  const director    = Array.isArray(ld.director) ? ld.director.map(d => d.name).join(', ') : (ld.director?.name || '');
  const cast        = (ld.actor || []).slice(0, 8).map(a => a.name).join(', ');

  // data-url is either a plain playeriframe.sbs URL or an opaque XOR token;
  // the resolver routes each to the right path (HTTP fetch vs XOR decode).
  const rawPlayers = [];
  $('#player-list li a, .player-options #player-list li a, a[data-url][data-server]').each((_, el) => {
    const src = $(el).attr('data-url') || '';
    const server = $(el).attr('data-server') || '';
    if (src && server) rawPlayers.push({ label: server.toUpperCase(), src });
  });

  if (rawPlayers.length === 0) {
    $('#player-select option, .player-options select option').each((_, el) => {
      const src = $(el).attr('value') || '';
      const server = $(el).attr('data-server') || $(el).text().replace(/GANTI PLAYER\s*/i, '').trim();
      if (src && server) rawPlayers.push({ label: server.toUpperCase(), src });
    });
  }

  if (rawPlayers.length === 0) {
    const src = $('#main-player').attr('src') || $('#main-player iframe, .main-player iframe').first().attr('src') || '';
    if (src) rawPlayers.push({ label: 'Player', src });
  }

  // Dedup by src (the same token appears in both the <ul> and the <select>)
  {
    const seen = new Set();
    for (let i = rawPlayers.length - 1; i >= 0; i--) {
      if (seen.has(rawPlayers[i].src)) rawPlayers.splice(i, 1);
      else seen.add(rawPlayers[i].src);
    }
  }

  const players = await resolvePlayers(rawPlayers, {
    referer: host.getReferer(),
    origin:  host.getOrigin(),
  });

  return {
    kind: 'movie',
    slug, title, poster, description, genre, year, rating, duration,
    director, cast, players,
    url: `${host.getBase()}${pathFromBase}`,
  };
}

// --- Search ---
// The upstream autocomplete API is shared across the movie site and the
// series site — both are operated by the same team and use identical slugs.
// We split the results so movies and series each surface through the right
// source.

async function searchSource(query) {
  try {
    const res = await axios.get('https://gudangvape.com/search.php', {
      params: { s: query },
      headers: {
        'User-Agent': DEFAULT_HEADERS['User-Agent'],
        Referer: host.getReferer(),
        Accept: 'application/json',
      },
      timeout: 8000,
    });
    const items = Array.isArray(res.data?.data) ? res.data.data : [];
    return items.filter(m => m?.slug);
  } catch {
    return [];
  }
}

function cleanTitle(s) {
  return String(s || '')
    .replace(/\s*-\s*Series\s*$/i, '')
    .replace(/\s*\(\d{4}\)\s*$/, '')
    .trim();
}

function toMovieCard(m) {
  return {
    slug: m.slug,
    title: cleanTitle(m.title),
    poster: m.poster ? POSTER_BASE + m.poster : '',
    year: String(m.year || ''),
    rating: String(m.rating || ''),
    genre: '',
  };
}

function toSeriesCard(m) {
  return {
    slug: m.slug,
    title: cleanTitle(m.title),
    poster: m.poster ? POSTER_BASE + m.poster : '',
    year: String(m.year || ''),
    rating: String(m.rating || ''),
    genre: '',
    total_seasons:  parseInt(m.season, 10)  || 0,
    total_episodes: parseInt(m.episode, 10) || 0,
  };
}

async function search(query) {
  const q = query.trim();
  if (!q) return [];

  const fromSource = (await searchSource(q))
    .filter(m => m.type === 'movie')
    .map(toMovieCard);

  if (fromSource.length > 0) {
    indexMovies(fromSource);
    return fromSource.map(m => ({ ...m, kind: 'movie' }));
  }

  const titlePart = q.replace(/\b(19|20)\d{2}\b/, '').trim();
  const searchKey = (titlePart || q).toLowerCase();
  const like = `%${searchKey.replace(/%/g, '\\%').replace(/_/g, '\\_')}%`;
  const cached = movieStmts.searchLike.all(like, like);
  return cached.map(m => ({ ...m, kind: 'movie' }));
}

// Server-side series search via the shared autocomplete. Slugs are identical
// to the ones nontondrama uses, so results plug straight into /api/series/:slug.
async function searchSeries(query) {
  const q = query.trim();
  if (!q) return [];

  const items = (await searchSource(q))
    .filter(m => m.type === 'series')
    .map(toSeriesCard);

  if (items.length > 0) indexSeries(items);
  return items.map(m => ({ ...m, kind: 'series' }));
}

// --- Browse ---

async function getRating(slug) {
  try {
    const { $ } = await fetchHtml(`${host.getBase()}/${slug}`);
    const ld = parseJsonLd($);
    const v = ld.aggregateRating?.ratingValue;
    return v != null ? String(v) : '';
  } catch {
    return '';
  }
}

// Bumped from 14d → 60d. Ratings rarely appear retroactively, and enrichment
// is an N+1 burst on every cold browse — longer TTL = fewer upstream hits.
const RATING_TTL_DAYS = 60;

async function enrichMissingRatings(movies) {
  // Rating enrichment is an N+1 burst (one detail fetch per unrated movie).
  // Through the free-proxy pool each of those is a multi-second pooled
  // request — skip it there; ratings fill in from the DB cache instead.
  if (require('./proxy-pool').enabled()) return;
  const missing = movies.filter(m => !m.rating);
  if (missing.length === 0) return;

  const slugsJson = JSON.stringify(missing.map(m => m.slug));
  const cached = movieStmts.getCachedRatings.all(slugsJson);
  const cacheBySlug = new Map(cached.map(r => [r.slug, r]));
  const ttlCutoff = Math.floor(Date.now() / 1000) - RATING_TTL_DAYS * 86400;

  const stillMissing = [];
  for (const m of missing) {
    const c = cacheBySlug.get(m.slug);
    if (c?.rating) m.rating = c.rating;
    else if (c && c.rating_fetched_at > ttlCutoff) { /* skip */ }
    else stillMissing.push(m);
  }
  if (stillMissing.length === 0) return;

  await pMap(stillMissing, async (m) => {
    const rating = await getRating(m.slug);
    m.rating = rating;
    movieStmts.setRating.run({ slug: m.slug, rating });
  }, 8);
}

// Fetch a listing page (homepage / genre / year) with host failover, adopting
// whatever host the site redirects us to. `browse()` used to call fetchHtml
// directly, so a stuck-on-a-dead-mirror activeHost produced empty rails
// forever instead of rotating away.
async function fetchListing(path) {
  const attempt = async () => {
    const base = host.getBase();
    const url = path ? `${base}/${path}` : base;
    const { $, finalUrl } = await fetchHtml(url);
    const finalHost = (() => { try { return new URL(finalUrl).hostname; } catch { return ''; } })();
    if (finalHost && finalHost !== host.currentHost() && host.isKnownMovieHost(finalHost)) {
      host.adoptHost(finalHost);
    }
    return $;
  };

  let $;
  try {
    $ = await attempt();
  } catch (e) {
    if (!isNetworkError(e) && e.response?.status !== 403) throw e;
    host.rotateAfterFailure();
    $ = await attempt();
  }

  // 200 but not actually the source site — rotate and retry once before
  // believing it.
  if (!looksLikeSourcePage($)) {
    host.rotateAfterFailure();
    $ = await attempt();
    if (!looksLikeSourcePage($)) {
      const err = new Error('Movie source returned an unrecognised page');
      err.status = 502;
      throw err;
    }
  }
  return $;
}

async function browse(path = '') {
  const $ = await fetchListing(path);
  const movies = extractCards($);
  indexMovies(movies);
  await enrichMissingRatings(movies);
  return movies.map(m => ({ ...m, kind: 'movie' }));
}

async function seedIndex() {
  // Probe active host first so all subsequent requests hit a live mirror.
  await host.selectActiveHost().catch(() => {});

  const thisYear = new Date().getFullYear();
  const seedPages = ['', `year/${thisYear}`, `year/${thisYear - 1}`, `year/${thisYear - 2}`, `year/${thisYear - 3}`];
  for (const p of seedPages) {
    try {
      indexMovies(extractCards(await fetchListing(p)));
      await new Promise(r => setTimeout(r, 300));
    } catch {}
  }
}

function slugFromSourceUrl(url) {
  try {
    const { hostname, pathname } = new URL(url);
    if (!host.isKnownMovieHost(hostname)) return null;
    const slug = pathname.replace(/^\/|\/$/g, '');
    return slug || null;
  } catch {
    return null;
  }
}

module.exports = {
  getBase: host.getBase,
  getReferer: host.getReferer,
  getOrigin: host.getOrigin,
  getMovie, search, searchSeries, browse, seedIndex, slugFromSourceUrl,
};
