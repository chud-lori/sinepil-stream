// FlareSolverr client — solves Cloudflare managed challenges for source-site
// fetches when the server's IP (e.g. a datacenter ASN) gets challenged.
//
// FlareSolverr runs as a sidecar container (see docker-compose.yml) with a
// real headless Chromium inside; it solves the challenge and returns the page
// HTML plus clearance cookies kept warm in a reusable session.
//
// Configure with FLARESOLVERR_URL (e.g. http://flaresolverr:8191). When unset,
// everything falls through to direct axios fetches — local dev on a
// non-challenged connection never touches this module.

const axios = require('axios');
const fs = require('fs');
const path = require('path');

const FLARE_URL = (process.env.FLARESOLVERR_URL || '').replace(/\/+$/, '');
const SESSION_ID = 'sinepil';
const CLEARANCE_FILE = process.env.CF_CLEARANCE_FILE || '/app/data/cf-clearance.json';

// Solving a challenge can take 5–30 s; a warm session answers in ~1–3 s.
const flareAxios = axios.create({ timeout: 120000 });

// --- Clearance cookie reuse ----------------------------------------------
//
// The killer optimization (verified on the VPS, Dec 2026): the solver's
// cf_clearance cookie binds to the SERVER'S OWN IP — the same IP every app
// fetch uses. So we solve ONCE via the (slow) browser, persist the cookie +
// the solver's exact User-Agent, and then all regular requests go straight
// through plain axios with that cookie — instant, no browser in the path.
// The solver is only re-consulted when a request comes back challenged.
//
// NOTE: source paths are picky — /slug (no trailing slash) is cleared,
// /slug/ gets re-challenged. The app already uses no-slash everywhere.

let clearance = null;

function loadClearance() {
  if (clearance) return clearance;
  try {
    const raw = JSON.parse(fs.readFileSync(CLEARANCE_FILE, 'utf8'));
    if (raw.cookie && raw.cookie.includes('cf_clearance')) clearance = raw;
  } catch { /* no persisted clearance yet */ }
  return clearance;
}

function saveClearance(sol) {
  const cookie = (sol.cookies || []).map(c => `${c.name}=${c.value}`).join('; ');
  if (!cookie.includes('cf_clearance')) return null;
  clearance = {
    cookie,
    ua: sol.userAgent || '',
    savedAt: Date.now(),
  };
  try { fs.mkdirSync(path.dirname(CLEARANCE_FILE), { recursive: true }); fs.writeFileSync(CLEARANCE_FILE, JSON.stringify(clearance)); } catch { /* best effort */ }
  return clearance;
}

function getClearance() { return loadClearance(); }
function invalidateClearance() { clearance = null; try { fs.unlinkSync(CLEARANCE_FILE); } catch {} }

// The solver runs ONE browser — concurrent requests queue inside it, blow
// past their maxTimeout, and time out client-side (verified: an 8-rail home
// burst produced a wall of 90 s timeouts even though single solves pass).
// Serialize all solver calls here; each still gets its own generous budget.
let solverChain = Promise.resolve();
function enqueueSolver(fn) {
  const run = solverChain.then(fn, fn);
  solverChain = run.then(() => {}, () => {});
  return run;
}

let sessionPromise = null;

function flareConfigured() {
  return Boolean(FLARE_URL);
}

// Create the browser session once per process. FlareSolverr keeps its cookies
// (including cf_clearance) for the lifetime of the session, so subsequent
// requests skip re-solving.
function ensureSession() {
  if (!sessionPromise) {
    sessionPromise = (async () => {
      try {
        await flareAxios.post(`${FLARE_URL}/v1`, {
          cmd: 'sessions.create',
          session: SESSION_ID,
          maxTimeout: 60000,
        });
      } catch (e) {
        // "Session already active" from a previous container run is fine —
        // the session is usable either way. Anything else surfaces on the
        // first request.get anyway.
      }
    })();
  }
  return sessionPromise;
}

// Fetch a page through the solver. Returns { html, finalUrl, status } and
// refreshes the persisted clearance cookie from the solve. Serialized — the
// solver runs one browser.
async function flareGet(url, { timeout = 75000 } = {}) {
  await ensureSession();
  return enqueueSolver(async () => {
    const { data } = await flareAxios.post(`${FLARE_URL}/v1`, {
      cmd: 'request.get',
      url,
      session: SESSION_ID,
      maxTimeout: timeout,
    });
    if (data?.status !== 'ok' || !data.solution) {
      const err = new Error(data?.message || 'flaresolverr request failed');
      err.status = 502;
      throw err;
    }
    const sol = data.solution;
    saveClearance(sol);
    return { html: sol.response || '', finalUrl: sol.url || url, status: sol.status || 200 };
  });
}

module.exports = { flareConfigured, flareGet, getClearance, invalidateClearance };
