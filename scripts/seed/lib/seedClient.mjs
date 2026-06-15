// 🌱 Shared seed HTTP client — the ONE auth/transport helper every seed reuses.
//
// Before the 2026-06 seed refactor, login()/api()/unwrap()/classify() were
// copy-pasted into five separate seed scripts. This module is the single source
// of truth for talking to the control-plane APIs from a seed:
//   • cookie-first token capture (the 2026 security-sweep moved auth to httpOnly
//     aw_at cookies; non-browser clients send X-Client-Type: api to also get
//     { data.tokens } echoed in the body — AuthController.wantsTokensInBody).
//   • a tiny authenticated client (get/post/put/patch + per-workspace header).
//   • register-or-login (ensureAccount) + response classification (created /
//     exists / error) so a seed can be failure-loud AND idempotent.
//
// Hosts come from AUTH_URL / AGENT_URL / WORKSPACE_URL (local defaults below),
// so the same code seeds local + staging.

import { fetchRetry } from './retry-fetch.mjs'

export const URLS = {
  auth: process.env.AUTH_URL || process.env.ACCOUNTS_URL || 'http://localhost:3101',
  agents: process.env.AGENT_URL || process.env.AGENTS_URL || 'http://localhost:3102',
  ws: process.env.WORKSPACE_URL || process.env.WORKSPACES_URL || 'http://localhost:3103',
}

// X-Client-Type: api → opt into body tokens (auth is cookie-only by default).
const API_HEADERS = { 'Content-Type': 'application/json', 'X-Client-Type': 'api' }

/** Raw request → { status, body, cookieToken }. Tolerates non-JSON bodies. */
export async function api(url, opts = {}) {
  const res = await fetchRetry(url, opts)
  const body = await res.json().catch(() => ({}))
  const m = (res.headers.get('set-cookie') || '').match(/(?:^|[,;\s])aw_at=([^;]+)/)
  return { status: res.status, body, cookieToken: m && m[1], headers: res.headers }
}

export const unwrap = (b) => b?.data ?? b

/** Access token from a register/login response — cookie first, body fallback. */
export const tokenOf = (r) => r.cookieToken || r.body?.data?.tokens?.accessToken || r.body?.data?.accessToken

/** Classify a response: 2xx = created, 409 = already there (idempotent), else error. */
export function classify(r) {
  if (r.status >= 200 && r.status < 300) return { ok: true, kind: 'created' }
  if (r.status === 409) return { ok: true, kind: 'exists' }
  return { ok: false, kind: 'error', detail: r.body?.detail || r.body?.error?.message || r.body?.type || `HTTP ${r.status}` }
}

/** A token-bound client. `headers` accepts extras (e.g. a workspace header). */
export function makeClient(token) {
  const h = (extra = {}) => ({ ...API_HEADERS, Authorization: `Bearer ${token}`, ...extra })
  return {
    token,
    get: (url, extra) => api(url, { headers: h(extra) }),
    post: (url, bodyObj, extra) => api(url, { method: 'POST', headers: h(extra), body: JSON.stringify(bodyObj ?? {}) }),
    put: (url, bodyObj, extra) => api(url, { method: 'PUT', headers: h(extra), body: JSON.stringify(bodyObj ?? {}) }),
    patch: (url, bodyObj, extra) => api(url, { method: 'PATCH', headers: h(extra), body: JSON.stringify(bodyObj ?? {}) }),
  }
}

/** Per-workspace header — pass into any client method's `extra`. */
export const wsHeader = (workspaceId) => ({ 'X-Workspace-Id': workspaceId })

/** Login + return a token-bound client. Throws loud on failure. */
export async function authenticate(email, password) {
  const r = await api(`${URLS.auth}/v1/auth/login`, { method: 'POST', headers: API_HEADERS, body: JSON.stringify({ email, password }) })
  if (r.status !== 200) throw new Error(`login ${email} → ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`)
  const token = tokenOf(r)
  if (!token) throw new Error(`login ${email} → no access token in response`)
  return makeClient(token)
}

/** Register (or log in if the user already exists) → { client, created }. */
export async function ensureAccount({ email, password, displayName }) {
  const reg = await api(`${URLS.auth}/v1/auth/register`, {
    method: 'POST', headers: API_HEADERS, body: JSON.stringify({ email, password, displayName }),
  })
  if (reg.status === 201) {
    const token = tokenOf(reg)
    if (!token) throw new Error(`register ${email} → 201 but no token`)
    return { client: makeClient(token), created: true }
  }
  if (reg.status === 409 || reg.status === 422) return { client: await authenticate(email, password), created: false }
  throw new Error(`register ${email} → unexpected ${reg.status} ${JSON.stringify(reg.body).slice(0, 200)}`)
}
