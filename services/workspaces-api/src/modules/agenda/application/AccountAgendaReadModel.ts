// 🟠 APPLICATION LAYER — Agenda A4: the account-level cross-space view (AGENDA-SURFACE.md §5.4).
//
// "All my time across every space." No single endpoint may cross workspace RLS, so this FANS OUT:
// list the caller's workspaces (RLS `workspaces_select` admits the principal's memberships — runs
// under principalContext set by the route's asPrincipal mw), then `runInWorkspace` per space →
// the per-space read-model (which masks per the viewer) → merge → dedup by `ical_uid` (a synced
// event mirrored into >1 space appears ONCE; the entitled/unmasked copy wins) → sort → keyset.

import type { Database } from '@nomik/platform';
import type { AgendaReadModel, AgendaViewer } from './AgendaReadModel';
import { type AgendaItem, type AgendaPage, type AgendaQuery, AGENDA_LIMIT_DEFAULT, AGENDA_LIMIT_MAX } from '../domain/types';

const MAX_SPACES = 100; // bound the fan-out (logged if a caller exceeds it — no silent truncation)

function clampLimit(n?: number): number {
  if (!n || !Number.isFinite(n) || n <= 0) return AGENDA_LIMIT_DEFAULT;
  return Math.min(AGENDA_LIMIT_MAX, Math.floor(n));
}
const enc = (i: AgendaItem): string => Buffer.from(`${i.startsAt} ${i.id}`, 'utf8').toString('base64url');
function dec(c: string): { startsAt: string; id: string } | null {
  try { const [s, id] = Buffer.from(c, 'base64url').toString('utf8').split(' '); return s && id != null ? { startsAt: s, id } : null; } catch { return null; }
}
const after = (i: AgendaItem, cur: { startsAt: string; id: string }): boolean =>
  i.startsAt !== cur.startsAt ? i.startsAt > cur.startsAt : i.id > cur.id;

export interface AccountAgendaPage extends AgendaPage { readonly spaces: number; readonly truncatedSpaces: boolean; }

/**
 * PURE merge of per-space items into one account page (unit-tested): dedup by ical_uid (a synced
 * event mirrored into >1 space appears ONCE; the entitled/unmasked copy wins), sort (startsAt,id),
 * keyset-slice. Items with no ical_uid (native blocks, internal items, deadlines) are space-unique
 * → never deduped. The fan-out (IO) collects `all`; this decides the page.
 */
export function mergeAccountItems(all: AgendaItem[], spaces: number, truncatedSpaces: boolean, query: AgendaQuery): AccountAgendaPage {
  const byUid = new Map<string, number>();
  const merged: AgendaItem[] = [];
  for (const it of all) {
    if (!it.icalUid) { merged.push(it); continue; }
    const idx = byUid.get(it.icalUid);
    if (idx === undefined) { byUid.set(it.icalUid, merged.length); merged.push(it); continue; }
    if (merged[idx].masked && !it.masked) merged[idx] = it; // prefer the entitled (unmasked) copy
  }
  merged.sort((a, b) => (a.startsAt < b.startsAt ? -1 : a.startsAt > b.startsAt ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const cur = query.cursor ? dec(query.cursor) : null;
  const fromIdx = cur ? merged.findIndex((i) => after(i, cur)) : 0;
  const start = fromIdx < 0 ? merged.length : fromIdx;
  const limit = clampLimit(query.limit);
  const items = merged.slice(start, start + limit);
  const nextCursor = start + limit < merged.length && items.length > 0 ? enc(items[items.length - 1]) : null;
  return { items, nextCursor, spaces, truncatedSpaces };
}

export class AccountAgendaReadModel {
  constructor(private readonly db: Database, private readonly perSpace: AgendaReadModel) {}

  /** Run UNDER principalContext (asPrincipal) — the workspace list is RLS-scoped to the caller. */
  async accountTimeline(query: AgendaQuery, viewer: AgendaViewer): Promise<AccountAgendaPage> {
    const wsRows = await this.db.query<{ id: string }>(
      `SELECT id FROM workspace.workspaces WHERE is_archived = false ORDER BY created_at LIMIT ${MAX_SPACES + 1}`,
    );
    const truncatedSpaces = wsRows.rows.length > MAX_SPACES;
    const wsIds = wsRows.rows.slice(0, MAX_SPACES).map((r) => r.id);

    const all: AgendaItem[] = [];
    for (const wsId of wsIds) {
      await this.db.runInWorkspace({ workspaceId: wsId }, async () => {
        const page = await this.perSpace.timeline(
          { from: query.from, to: query.to, kinds: query.kinds, limit: AGENDA_LIMIT_MAX, cursor: null },
          viewer,
        );
        all.push(...page.items);
      });
    }

    return mergeAccountItems(all, wsIds.length, truncatedSpaces, query);
  }
}
