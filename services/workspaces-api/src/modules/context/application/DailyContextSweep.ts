// 🔵 APPLICATION LAYER — B4 Context Genesis: the standing daily sweep (05c CM4, "the living context").
//
// Once a day, per workspace: re-discover the world (the injected `fresh` discovery), diff it against the
// persisted contexts (born/grows/supersedes/decays), persist each delta, and surface dormant SaaS
// subscriptions ("you're still paying for Webflow?" — a win on its own). Every change is emitted as a
// gentle feed tick (an audit RecordEvent the living-context feed reads) — never a blocking re-scan.
//
// Orchestration only: the heavy re-discovery is a port (so the scheduler supplies the real Gmail
// re-sweep and the tests/preview supply fixtures); the diff + apply are the pure ContextDelta engine.

import type { Logger } from 'winston';
import type { ContextRow, DiscoveredContext, ContextFilter } from '../domain/types';
import type { SenderProfile } from '../domain/sweep';
import { computeContextDeltas, applyDeltas, type ContextStorePort, type ContextDelta } from './ContextDelta';
import { discoverSaasTools, type SaasTool } from './SaasDiscovery';
import { autoNameContexts } from './AutoNameContexts';
import type { ContextNamer } from './ContextNamer';
import type { AuditLogService } from '../../audit/AuditLogService';

/** The store the daily sweep reads + writes through (the context repository satisfies it). */
export interface DailyContextStore extends ContextStorePort {
  listContexts(filter?: ContextFilter): Promise<ContextRow[]>;
}

export interface DailySweepResult {
  deltas: ContextDelta[];
  dormantTools: SaasTool[];
  counts: { born: number; grown: number; superseded: number; decayed: number };
}

export class DailyContextSweep {
  constructor(
    private readonly store: DailyContextStore,
    private readonly audit?: AuditLogService,
    private readonly logger?: Logger,
    private readonly namer?: ContextNamer | null,
  ) {}

  /** Run one workspace's daily delta. `fresh` = the re-discovered communities; `senders` = the
   *  re-classified senders (for dormant-SaaS detection). Both come from the daily re-sweep. */
  async run(workspaceId: string, fresh: DiscoveredContext[], senders: SenderProfile[], opts: { ownerPrincipalId?: string | null; now: number }): Promise<DailySweepResult> {
    const existing = await this.store.listContexts({ includeArchived: false });
    // Owner for born contexts (DC1): the existing contexts already carry it (loaded under RLS, always
    // correct) — prefer that over the scheduler's best-effort workspaces lookup, falling back to it.
    const ownerPrincipalId = existing.find((c) => c.ownerPrincipalId)?.ownerPrincipalId ?? opts.ownerPrincipalId ?? null;
    const deltas = computeContextDeltas(existing, fresh, opts.now);
    const applied = await applyDeltas(deltas, this.store, { ownerPrincipalId });

    // Name any context still lacking a who's-who summary (born today, or born before this feature existed)
    // in the person's words. `onlyUnnamed` keeps it cheap — steady state names only the genuinely new.
    try { await autoNameContexts(this.store, this.namer ?? null, { onlyUnnamed: true }); }
    catch (e) { this.logger?.warn?.('context.daily_sweep.name_failed', { error: (e as Error)?.message }); }

    // Dormant SaaS = "still charging you?" — surfaced as a feed tick, a win even without a connector.
    const dormantTools = discoverSaasTools(senders, opts.now).filter((t) => t.status === 'dormant');

    // Each change streams as a gentle tick (an audit event the living-context feed reads).
    for (const d of applied) {
      await this.audit?.emit({ workspaceId, principalId: null, primitive: `context.delta.${d.type}`, ctx: { label: d.label, detail: d.detail, contextId: d.contextId } });
    }
    for (const t of dormantTools) {
      await this.audit?.emit({ workspaceId, principalId: null, primitive: 'context.delta.dormant_tool', ctx: { tool: t.name, domain: t.domain, idleDays: t.lastSeenDays } });
    }

    const counts = {
      born: applied.filter((d) => d.type === 'born').length,
      grown: applied.filter((d) => d.type === 'grows').length,
      superseded: applied.filter((d) => d.type === 'supersedes').length,
      decayed: applied.filter((d) => d.type === 'decays').length,
    };
    this.logger?.info?.('context.daily_sweep.done', { workspaceId, ...counts, dormant: dormantTools.length });
    return { deltas: applied, dormantTools, counts };
  }
}
