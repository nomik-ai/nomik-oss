import { getActiveWorkspaceId } from '@/features/auth/activeWorkspace'
import { runtimeConfig } from '@/lib/runtimeConfig'

// The runtime-api origin (every WS path is /api/sandbox/* → runtime-api). Comes
// from /config.js at runtime (set by nginx-entrypoint.sh from RUNTIME_API_URL
// env); fallback to VITE_API_BASE_URL covers some legacy local-dev configs;
// final fallback to '' makes Vite's dev WS proxy handle the upgrade. Without
// this, prod WS connect to the SPA host (app.nomik.ai), which has no WS
// upstream → "WebSocket connection failed".
const RUNTIME_ORIGIN =
  runtimeConfig.runtimeApiUrl ||
  (import.meta.env.VITE_API_BASE_URL as string | undefined) ||
  ''

// Build a ws(s):// URL for a runtime-api path, matching protocol (https → wss). The single place
// that turns a path like `/api/sandbox/events` into a WebSocket URL — no host string-building
// scattered across hooks. BFF (topology B2): the httpOnly session cookie (Domain=.nomik.ai) is
// auto-attached to the cross-subdomain WS upgrade handshake, so we no longer append a `?token=` —
// only the active workspace as `?workspaceId=…` (browsers can't set an X-Workspace-Id header on a
// WS handshake).
export function wsUrl(path: string): string {
  const base = RUNTIME_ORIGIN || `${window.location.protocol}//${window.location.host}`
  const u = new URL(base)
  const proto = u.protocol === 'https:' ? 'wss:' : 'ws:'
  return `${proto}//${u.host}${appendAuth(path)}`
}

// Append the active workspace id as a query param, preserving any existing query
// string. Required by the runtime-api WS upgrade authorizer to scope the
// membership check + per-event filtering. The token now rides the cookie.
export function appendAuth(path: string): string {
  const workspaceId = getActiveWorkspaceId()
  if (!workspaceId) return path
  const sep = path.includes('?') ? '&' : '?'
  return `${path}${sep}workspaceId=${encodeURIComponent(workspaceId)}`
}

// Legacy alias kept for grep-stability. Prefer appendAuth.
export const appendToken = appendAuth
