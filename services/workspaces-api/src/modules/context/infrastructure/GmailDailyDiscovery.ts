// 🟠 INFRASTRUCTURE — B4 Context Genesis: the daily re-discovery source (the producer's input).
//
// Re-runs a LIGHT metadata sweep of the connected Gmail (headers only — never bodies) and re-discovers
// the world's communities, so the daily delta has something fresh to diff against the persisted
// contexts. Reuses the exact sweep primitives (buildSenderGraph) + the community detector
// (DiscoverContexts) — no new graph logic. RLS-scoped: resolves the active google binding under the
// request GUC (the scheduler calls this inside `db.runInWorkspace`). Best-effort + graceful: returns
// empty when there's no binding or the read fails (the tick resumes tomorrow).

import type { Database } from '@nomik/platform';
import type { Logger } from 'winston';
import { buildSenderGraph } from '../domain/SenderGraph';
import { DiscoverContexts, type SenderIdentity } from '../application/DiscoverContexts';
import { toThreadMetas } from '../application/threadMetas';
import type { MessageMeta, SenderProfile } from '../domain/sweep';
import type { DiscoveredContext } from '../domain/types';
import { createGmailConnectorSource } from './GmailConnectorSource';

export interface FreshDiscovery {
  fresh: DiscoveredContext[];
  senders: SenderProfile[];
  myEmail: string;
}

const MAX_MESSAGES = 1_500; // a light daily pass (the first reveal); the full backfill is the onboarding sweep

/** Re-discover the workspace's contexts from a light metadata sweep. Empty on no-binding/error. */
export async function discoverFreshContexts(db: Database, workspaceId: string, logger?: Logger, window = '90d'): Promise<FreshDiscovery> {
  const empty: FreshDiscovery = { fresh: [], senders: [], myEmail: '' };
  let bindingId: string | undefined;
  try {
    const r = await db.query<{ id: string }>(
      `SELECT id FROM workspace.connector_binding
        WHERE kind = 'google_workspace' AND status = 'active'
          AND workspace_id = current_setting('app.current_workspace', true)::uuid
        ORDER BY created_at DESC LIMIT 1`,
    );
    bindingId = r.rows[0]?.id;
  } catch (e) {
    logger?.debug?.('context.daily_discovery.binding_error', { error: (e as Error)?.message });
  }
  if (!bindingId) return empty;

  try {
    const source = await createGmailConnectorSource(db, workspaceId, bindingId, logger);
    const profile = await source.getProfile();
    const myEmail = (profile.emailAddress || '').toLowerCase();

    // Light metadata collection (headers only) within the window.
    const metas: MessageMeta[] = [];
    let pageToken: string | undefined;
    do {
      const page = await source.listMessageIds({ query: `newer_than:${window}`, pageSize: 500, pageToken });
      if (page.ids.length) metas.push(...(await source.getMetadata(page.ids)));
      pageToken = page.nextPageToken;
    } while (pageToken && metas.length < MAX_MESSAGES);

    if (metas.length === 0) return { ...empty, myEmail };

    const graph = buildSenderGraph(metas, myEmail);
    const fresh = new DiscoverContexts().discover({
      metas: toThreadMetas(metas),
      senders: graph.senders.map((s): SenderIdentity => ({ name: s.name, email: s.email, emails: s.emails })),
      myEmail,
      myName: graph.myName,
    }).contexts;
    return { fresh, senders: graph.senders, myEmail };
  } catch (e) {
    logger?.warn?.('context.daily_discovery.sweep_failed', { error: (e as Error)?.message });
    return empty;
  }
}
