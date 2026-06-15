// Drop-in replacement for global fetch() that retries ONLY transient connection
// failures — the kind a dev-mode service (`tsx --watch`) emits during its
// sub-second restart window: ECONNREFUSED / ECONNRESET / "fetch failed" /
// "socket hang up". An actual HTTP response (ANY status) is returned untouched —
// a 4xx/5xx is a real answer the caller must see and classify, never a retry.
//
// Why this exists: full-reset.sh seeds the demo floor by hitting freshly-started
// services. `tsx --watch` restarts the listener twice at boot (~200ms apart), so
// a one-shot fetch landing in that window threw a hard "fetch failed". That
// cascaded — seed-qa half-built the floor (qa@ ok, admin@ org + workspaces never
// created), then every downstream content seed died with "no workspace found".
// Bounded exponential backoff makes floor-seeding deterministic regardless of
// how many times a dev service blips while it settles.

// OS / undici error codes that mean "the socket never connected / dropped" —
// safe to retry because the request was provably never processed.
const TRANSIENT_CODES = new Set([
  'ECONNREFUSED', // nothing listening yet (service mid-restart)
  'ECONNRESET', // peer closed the connection abruptly
  'ECONNABORTED',
  'EPIPE',
  'ETIMEDOUT',
  'EAI_AGAIN', // transient DNS failure
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
])

// undici wraps the real OS error: the signal lives on err.cause.code, while
// err.message is the generic "fetch failed". Walk the cause chain so we classify
// on the root, not the wrapper.
function isTransient(err) {
  for (let e = err; e; e = e.cause) {
    if (typeof e.code === 'string' && TRANSIENT_CODES.has(e.code)) return true
    if (typeof e.message === 'string' && /socket hang up|other side closed|terminated/i.test(e.message)) return true
  }
  // A bare `TypeError: fetch failed` whose cause didn't decode to a known code
  // is, in this dev-seed context, still a connection failure — retry it.
  return err?.name === 'TypeError' && /fetch failed/i.test(err?.message ?? '')
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * fetch() with bounded exponential backoff on transient connection errors.
 * Defaults: 6 retries, 250ms → 4s cap (~11.75s total budget) — generous
 * headroom over a multi-hundred-ms watch restart.
 *
 * @param {string|URL} url
 * @param {RequestInit} [opts]
 * @param {{retries?: number, baseMs?: number, maxMs?: number}} [policy]
 * @returns {Promise<Response>}
 */
export async function fetchRetry(url, opts = {}, { retries = 6, baseMs = 250, maxMs = 4000 } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fetch(url, opts)
    } catch (err) {
      if (attempt >= retries || !isTransient(err)) throw err
      const delay = Math.min(maxMs, baseMs * 2 ** attempt)
      const why = err?.cause?.code ?? err?.code ?? err?.message ?? 'transient'
      console.warn(`   ↻ ${opts.method ?? 'GET'} ${url} — ${why}; retry ${attempt + 1}/${retries} in ${delay}ms`)
      await sleep(delay)
    }
  }
}

export default fetchRetry
