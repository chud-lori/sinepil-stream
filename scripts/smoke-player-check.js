const scraper = require('../lib');
const movieHost = require('../lib/sources/movies-host');
const seriesHost = require('../lib/sources/series-host');

const MOVIES = ['ramayana-rise-legend-2026'];
const SERIES = ['nine-six-2026'];

function playerSummary(players) {
  return (players || []).map(p => `${p.label}:${p.finalUrl || p.src || 'missing'}`).join(', ');
}

function assertPlayers(label, players) {
  if (!Array.isArray(players) || players.length === 0) {
    throw new Error(`${label} returned no players`);
  }
  if (!players.some(p => /^https?:\/\//i.test(p.finalUrl || '') || String(p.finalUrl || '').startsWith('/api/proxy?'))) {
    throw new Error(`${label} returned no embeddable/proxyable finalUrl`);
  }
  // The default tab (index 0) must be playable from our domain — origin-locked
  // embeds (cast/Byse: ntwwju5fb.org) are demoted server-side and must never
  // be the first tab unless they are the only option.
  const first = players[0];
  if (!first.blocked && /(?:^|\.)ntwwju5fb\.org$/i.test(new URL(first.finalUrl, 'https://x.invalid').hostname || '')) {
    throw new Error(`${label} default player is the origin-locked Byse embed`);
  }
}

(async () => {
  for (const h of ['tv.lk21official.dev', 'tv1.lk21official.dev', 'tv10.lk21official.cc', 'tv99.lk21official.cc', 'lk21.party']) {
    if (!movieHost.isKnownMovieHost(h)) throw new Error(`movie host was not recognized: ${h}`);
  }
  for (const h of ['tv4.nontondrama.my', 'tv.nontondrama.vip', 'drakor.example', 'playeriframe.sbs', 'videonode.de']) {
    if (movieHost.isKnownMovieHost(h)) throw new Error(`non-movie host was recognized as movie: ${h}`);
  }
  console.log('movie host classification OK');

  for (const h of ['tv.nontondrama.vip', 'tv99.nontondrama.vip', 'tv4.nontondrama.my', 'tv99.nontondrama.my', 'nontondrama.my']) {
    if (!seriesHost.isKnownSeriesHost(h)) throw new Error(`series host was not recognized: ${h}`);
  }
  for (const h of ['tv.lk21official.dev', 'tv10.lk21official.cc', 'lk21.party', 'playeriframe.sbs']) {
    if (seriesHost.isKnownSeriesHost(h)) throw new Error(`non-series host was recognized as series: ${h}`);
  }
  console.log('series host classification OK');

  for (const slug of MOVIES) {
    scraper.invalidateCache(`movie:${slug}`);
    const data = await scraper.getMovie(slug);
    if (data.isSeries) throw new Error(`movie:${slug} was misclassified as series`);
    assertPlayers(`movie:${slug}`, data.players);
    console.log(`movie:${slug} OK -> ${playerSummary(data.players)}`);
  }

  for (const slug of SERIES) {
    scraper.invalidateCache(`series:${slug}`);
    const data = await scraper.getSeries(slug);
    const first = data.seasons?.[0]?.episodes?.[0];
    if (!first) throw new Error(`series:${slug} returned no first episode`);
    scraper.invalidateCache(`episode:${slug}:${first.season}:${first.episode}`);
    const episode = await scraper.getEpisode(slug, first.season, first.episode);
    assertPlayers(`episode:${slug}:S${first.season}E${first.episode}`, episode.players);
    console.log(`episode:${slug}:S${first.season}E${first.episode} OK -> ${playerSummary(episode.players)}`);
  }

  scraper.invalidateCache('series:ramayana-rise-legend-2026');
  const movieHandoff = await scraper.getSeries('ramayana-rise-legend-2026');
  if (!movieHandoff.isMovie) throw new Error('series:ramayana-rise-legend-2026 did not hand off to movie');
  console.log('series:ramayana-rise-legend-2026 OK -> movie handoff');

  scraper.invalidateCache('movie:nine-six-2026');
  const seriesHandoff = await scraper.getMovie('nine-six-2026');
  if (!seriesHandoff.isSeries) throw new Error('movie:nine-six-2026 did not hand off to series');
  console.log('movie:nine-six-2026 OK -> series handoff');
})().catch((err) => {
  console.error(`smoke:players failed: ${err.message}`);
  process.exit(1);
});
