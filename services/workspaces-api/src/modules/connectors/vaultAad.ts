// BROWSER-CONTROL PR6 / CONNECTOR-PRINCIPAL-BINDING F2a — vault AAD for connector
// credentials.
//
// A connector credential ciphertext is bound to Additional Authenticated Data so a
// copied vault row can't be decrypted out of context. Two regimes:
//
//   • PRINCIPAL-scoped (personal) bindings — bound_principal_id set — bind to
//     (workspace, binding, principal): even within the same workspace, a different
//     binding or principal cannot decrypt. This is the tightening (the personal
//     credential belongs to ONE human).
//   • WORKSPACE-scoped bindings — bound_principal_id NULL — keep the legacy
//     workspace-id AAD: there is no principal to bind to, and these (LLM/provider infra
//     keys) are read by paths we intentionally leave on the workspace AAD (runtime-api
//     session boot). Tightening them would add plumbing for no security gain.
//
// The format is VERSIONED (`v2:`) so a future AAD change is distinguishable and a
// migration can dual-read across versions.

export interface ConnectorAadParts {
  workspaceId: string;
  bindingId: string;
  boundPrincipalId: string | null | undefined;
}

/** The AAD a connector credential SHOULD be encrypted under going forward. */
export function connectorVaultAad(parts: ConnectorAadParts): string {
  if (!parts.boundPrincipalId) return parts.workspaceId; // workspace-scoped → legacy AAD
  return `v2:${parts.workspaceId}:${parts.bindingId}:${parts.boundPrincipalId}`;
}

/**
 * The AAD candidates to TRY when decrypting, newest first. For a principal-scoped
 * binding: [tightened, legacy-workspace] — so a row the backfill has re-encrypted AND a
 * row it hasn't both decrypt (dual-read). For a workspace-scoped binding: just the
 * legacy workspace AAD. Pass to decryptSecretMulti().
 */
export function connectorVaultAadCandidates(parts: ConnectorAadParts): string[] {
  const tightened = connectorVaultAad(parts);
  return tightened === parts.workspaceId ? [parts.workspaceId] : [tightened, parts.workspaceId];
}
