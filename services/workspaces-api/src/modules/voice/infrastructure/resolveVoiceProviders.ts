// 🟡 INFRASTRUCTURE LAYER — WS5 G5 (D-VOICE-28): per-workspace voice-provider credential resolver.
//
// Resolves a workspace's OWN (BYO) speech-provider keys from its active console connector binding.
// Returns ONLY the BYO key when bound, nothing otherwise — the managed/fallback key lives on the
// voice-worker's own env (DEEPGRAM_API_KEY / CARTESIA_API_KEY), so when this returns no key the
// worker omits the apiKey and the plugin uses the managed env key. Resolution order is therefore:
// workspace binding (here) → worker env (there).
//
// Reads the FORCE-RLS connector_binding + vault_secrets tables, so the caller MUST run this inside
// db.runInWorkspace({workspaceId}) to bind the app.current_workspace GUC (D50) — a bare SELECT with
// no GUC returns 0 rows.

import { decryptSecret, type Database } from '@nomik/platform';

export interface ResolvedVoiceProviders {
  deepgram: { apiKey?: string };
  cartesia: { apiKey?: string };
}

type VoiceProviderKind = 'deepgram' | 'cartesia';

async function resolveApiKey(db: Database, workspaceId: string, kind: VoiceProviderKind): Promise<string | null> {
  const b = await db.query<{ credentials_vault_ref: string | null }>(
    `SELECT credentials_vault_ref FROM workspace.connector_binding
       WHERE workspace_id = $1 AND kind = $2 AND status = 'active'
       ORDER BY created_at ASC LIMIT 1`,
    [workspaceId, kind],
  );
  const ref = b.rows[0]?.credentials_vault_ref;
  if (!ref) return null;
  const v = await db.query<{ ciphertext: string | Buffer }>(
    `SELECT ciphertext FROM workspace.vault_secrets WHERE workspace_id = $1 AND key_name = $2`,
    [workspaceId, ref],
  );
  const row = v.rows[0];
  if (!row) return null;
  const wire = typeof row.ciphertext === 'string' ? row.ciphertext : row.ciphertext.toString('utf8');
  const cleartext = decryptSecret(wire, workspaceId);
  // An api_key connector stores either the raw key string or a { apiKey } JSON object — accept both
  // (the generic paste flow + structured connectors differ; mirrors actionDispatcher's parse).
  try {
    const parsed = JSON.parse(cleartext) as unknown;
    if (typeof parsed === 'string') return parsed;
    if (parsed && typeof parsed === 'object' && typeof (parsed as { apiKey?: unknown }).apiKey === 'string') {
      return (parsed as { apiKey: string }).apiKey;
    }
    return null;
  } catch {
    return cleartext; // stored as a bare string
  }
}

export async function resolveVoiceProviders(db: Database, workspaceId: string): Promise<ResolvedVoiceProviders> {
  const [dg, ct] = await Promise.all([
    resolveApiKey(db, workspaceId, 'deepgram'),
    resolveApiKey(db, workspaceId, 'cartesia'),
  ]);
  return {
    deepgram: dg ? { apiKey: dg } : {},
    cartesia: ct ? { apiKey: ct } : {},
  };
}
