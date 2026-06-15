// CONNECTOR-PRINCIPAL-BINDING §11.2 — which connectors show the standalone Workspace-vs-Personal
// install sheet (ConnectScopeSheet).
//
// Server-side (scopePolicy.ts) there are 3 `either` kinds: github, slack, google_workspace. But
// google_workspace already expresses the same choice through its just-me / whole-company METHOD rows
// (ConnectMethodSheet) — its oauth method defaults to personal server-side — so it does NOT use this
// sheet. That leaves github + slack, both of which connect with the INSTALLER'S OWN account token
// (so a workspace-scope install shares their private repos/DMs → the server demands loud consent).
// The server is authoritative; this list only decides where the picker appears.

import type { ConnectorKind } from '../api/connectionsApi'

const SCOPE_SHEET_KINDS = new Set<ConnectorKind>(['github', 'slack'])

/** Does this connector show the standalone scope picker before its OAuth popup? */
export function offersScopeChoice(kind: ConnectorKind): boolean {
  return SCOPE_SHEET_KINDS.has(kind)
}

// The `either`-scope kinds whose OAuth binds with the INSTALLER'S OWN account
// token (server scopePolicy.ts). When an AGENT raises the connect card it
// intends to USE the connector — including in an unattended workflow, which can
// only use a SHARED workspace binding (D-CPB-19) — so an agent-raised connect of
// these kinds must be workspace-scoped, behind a consent dialog. google_workspace
// is here even though it skips the standalone scope SHEET (it normally expresses
// scope through its just-me/whole-company method rows): an agent-suggested Gmail
// for a recipe still needs the workspace binding + consent.
const AGENT_WORKSPACE_CONSENT_KINDS = new Set<ConnectorKind>(['google_workspace', 'github', 'slack'])

/** When an AGENT raises a connect card for this kind, should the connect be
 *  workspace-scoped behind a consent dialog (vs the default personal OAuth)? */
export function agentConnectNeedsWorkspaceConsent(kind: ConnectorKind): boolean {
  return AGENT_WORKSPACE_CONSENT_KINDS.has(kind)
}
