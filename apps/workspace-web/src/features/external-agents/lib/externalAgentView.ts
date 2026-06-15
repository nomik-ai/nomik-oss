// next-UX P4 (M3) — pure presentation helpers for the external/BYO agent pairing surface. Status
// display meta + a reach summary + a client-side "looks private" HINT (advisory only — the server's
// bind-time SSRF guard is the authority; this just gives instant feedback before the round-trip). No
// DOM — unit-tested in externalAgentView.test.ts.

import type { ExternalAgentStatus } from '../api/types'

export type BadgeTone = 'success' | 'secondary' | 'outline' | 'warning'

export function statusMeta(status: ExternalAgentStatus): { label: string; badge: BadgeTone } {
  switch (status) {
    case 'active': return { label: 'Active', badge: 'success' }
    case 'pending': return { label: 'Pending', badge: 'secondary' }
    case 'revoked': return { label: 'Revoked', badge: 'outline' }
    default: return { label: status, badge: 'outline' }
  }
}

export function reachSummary(grantedTools: string[]): string {
  if (grantedTools.length === 0) return 'No reach granted'
  return `${grantedTools.length} tool${grantedTools.length === 1 ? '' : 's'}`
}

// Advisory client-side hint — the server SSRF guard is the real gate, but flagging an obviously
// internal host before submit saves a round-trip. Deliberately coarse (host shape only, no DNS).
export function looksPrivateHost(rawUrl: string): boolean {
  let host: string
  // URL.hostname returns IPv6 in brackets ("[::1]") — strip them so the literal checks match.
  try { host = new URL(rawUrl).hostname.toLowerCase().replace(/^\[|\]$/g, '') } catch { return false } // server rejects malformed
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal') || host.endsWith('.local')) return true
  if (host === '169.254.169.254' || host === '::1' || host === '0.0.0.0') return true
  if (/^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) || /^169\.254\./.test(host)) return true
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true // 172.16.0.0/12
  return false
}
