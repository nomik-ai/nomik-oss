// 🟡 INFRASTRUCTURE — the ONE identity.principals read behind the ●/▢ accountability marker.
//
// Resolves a batch of normalized actor refs (domain/actor) against identity.principals, keyed three
// ways so a ref resolves by whichever column carries its id (principal id / agent_id / user_id). ONE
// RLS-admitted read: the caller runs under the request's workspace + principal GUCs, so the
// `principals_select` policy (mig 146) admits co-members — agents included, since they're workspace
// members. A removed / cross-tenant actor is simply absent from the maps → toFeedActor degrades it to
// a neutral marker, never a mislabel. Shared by the goal hub/rollups + the board crew.

import type { Database } from '@nomik/platform';
import { actorLookupKeys, type ActorRef, type PrincipalMaps, type PrincipalRow } from '../../domain/actor';

export async function resolvePrincipals(db: Database, refs: readonly ActorRef[]): Promise<PrincipalMaps> {
  const { idKeys, userKeys } = actorLookupKeys(refs);
  const byId = new Map<string, PrincipalRow>();
  const byAgent = new Map<string, PrincipalRow>();
  const byUser = new Map<string, PrincipalRow>();
  if (idKeys.length === 0 && userKeys.length === 0) return { byId, byAgent, byUser };
  const r = await db.query<{ id: string; agent_id: string | null; user_id: string | null; type: 'human' | 'agent'; display_name: string | null }>(
    `SELECT id, agent_id, user_id, type, display_name
       FROM identity.principals
      WHERE id = ANY($1::uuid[]) OR agent_id = ANY($1::uuid[]) OR user_id = ANY($2::uuid[])`,
    [idKeys, userKeys],
  );
  for (const row of r.rows) {
    const p: PrincipalRow = { id: row.id, agentId: row.agent_id, userId: row.user_id, type: row.type, displayName: row.display_name };
    byId.set(row.id, p);
    if (row.agent_id) byAgent.set(row.agent_id, p);
    if (row.user_id) byUser.set(row.user_id, p);
  }
  return { byId, byAgent, byUser };
}
