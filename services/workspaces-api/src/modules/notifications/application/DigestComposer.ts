// 🟢 APPLICATION LAYER - WS8 digest composer.
//
// Composes the digest DATA per WS8 §2.4: "what happened, what needs you
// (pending approvals/blockers), what's blocked, spend so far." The Nomik
// (WS7) phrases + posts — but day-1 the Oracle persona isn't built; the
// composer doubles as the poster via runtime-api channels (same path the
// onboarding seedFirstGoal uses). The split between data + phrasing stays
// at the function boundary so WS7 can take over the poster role later.

import { Database } from '@nomik/platform';
import appConfig from '@config/environment';

const RUNTIME_API_URL = appConfig.peers.runtimeApiUrl;

export interface DigestData {
  workspaceId: string;
  generatedAt: string;
  pendingApprovals: number;
  unreadNotifications: number;
  recentBlockers: number;
}

export interface DigestPostResult {
  posted: boolean;
  channelId?: string;
  error?: string;
}

export class DigestComposer {
  constructor(private readonly db: Database) {}

  // Pulls counts from the inbox; the digest text is a tight summary, not a feed
  // (the inbox IS the feed). Runs under the workspace's RLS context — caller
  // wraps in db.runInWorkspace.
  async compose(workspaceId: string): Promise<DigestData> {
    const pending = await this.db.query<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM workspace.notification
       WHERE class = 'approval' AND status = 'unread'`
    );
    const unread = await this.db.query<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM workspace.notification
       WHERE status = 'unread'`
    );
    const blockers = await this.db.query<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM workspace.notification
       WHERE priority IN ('high', 'critical')
         AND status = 'unread'
         AND created_at >= now() - interval '24 hours'`
    );
    return {
      workspaceId,
      generatedAt: new Date().toISOString(),
      pendingApprovals: pending.rows[0]?.n ?? 0,
      unreadNotifications: unread.rows[0]?.n ?? 0,
      recentBlockers: blockers.rows[0]?.n ?? 0,
    };
  }

  // Phrases the digest text. WS7's Oracle persona will replace this when it
  // lands; keep the rendering trivial + boring on purpose so the swap is
  // structural, not stylistic.
  phrase(d: DigestData): string {
    const parts: string[] = ['🌅 Morning digest:'];
    parts.push(`${d.pendingApprovals} approval${d.pendingApprovals === 1 ? '' : 's'} waiting`);
    parts.push(`${d.recentBlockers} blocker${d.recentBlockers === 1 ? '' : 's'} (last 24h)`);
    parts.push(`${d.unreadNotifications} unread total`);
    return parts.join(' · ');
  }

  // Posts the digest to the workspace's #general via the runtime-api channels
  // API. Soft-fails — the digest run is best-effort; a missing #general or a
  // broker hiccup won't bring down the scheduler tick.
  async post(workspaceId: string, text: string, bearerToken: string): Promise<DigestPostResult> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-Workspace-Id': workspaceId,
      Authorization: `Bearer ${bearerToken}`,
    };
    try {
      const listRes = await fetch(`${RUNTIME_API_URL}/api/sandbox/channels`, {
        headers,
        signal: AbortSignal.timeout(5000),
      });
      if (!listRes.ok) return { posted: false, error: `channels list HTTP ${listRes.status}` };
      const body = (await listRes.json()) as { data?: { channels?: { id: string; name?: string }[] } };
      const channels = body.data?.channels ?? [];
      const target =
        channels.find((c) => (c.name ?? '').toLowerCase() === 'general') ?? channels[0];
      if (!target) return { posted: false, error: 'no channel available for digest' };

      const postRes = await fetch(
        `${RUNTIME_API_URL}/api/sandbox/channels/${encodeURIComponent(target.id)}/messages`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({ content: text, clientId: `digest-${workspaceId}-${Date.now()}` }),
          signal: AbortSignal.timeout(5000),
        }
      );
      if (!postRes.ok) return { posted: false, channelId: target.id, error: `post HTTP ${postRes.status}` };
      return { posted: true, channelId: target.id };
    } catch (e) {
      if (e instanceof DOMException && e.name === 'TimeoutError') {
        return { posted: false, error: 'runtime-api timeout' };
      }
      return { posted: false, error: e instanceof Error ? e.message : 'fetch failed' };
    }
  }
}
