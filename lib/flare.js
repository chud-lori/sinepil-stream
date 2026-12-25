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

const FLARE_URL = (process.env.FLARESOLVERR_URL || '').replace(/\/+$/, '');
const SESSION_ID = 'sinepil';

// Solving a challenge can take 5–30 s; a warm session answers in ~1–3 s.
const flareAxios = axios.create({ timeout: 120000 });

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

// Fetch a page through FlareSolverr. Returns { html, finalUrl, status }.
// Throws on transport errors or non-ok FlareSolverr responses; callers fall
// back to direct fetches.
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
    return { html: sol.response || '', finalUrl: sol.url || url, status: sol.status || 200 };
  });
}

module.exports = { flareConfigured, flareGet };
