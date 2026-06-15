// 🔵 APPLICATION LAYER — C0 Context Manager use-cases (CM3 + CONTEXT-MODEL §3/§6).
//
// Only the writes that carry real orchestration/validation get a use-case: Create (label/
// kind/sensitivity guards), Update (status-transition guard), Merge/Split (the core owner
// verbs — re-propagate memberships), DiscoverAndPropose (run the community detection then
// persist proposals idempotently). Plain reads + simple membership add/remove are direct
// repo calls from the controller (no value in a pass-through layer — same call as records).

import type { Logger } from 'winston';
import type { ContextRepository, CreateContextInput, UpdateContextPatch } from '../domain/ContextRepository';
import {
  CONTEXT_KINDS, CONTEXT_STATUSES, SENSITIVITY_TIERS,
  type ContextRow, type ContextKind, type ContextStatus, type Sensitivity, type DiscoverySummary,
} from '../domain/types';
import { DiscoverContexts, type DiscoverInput } from './DiscoverContexts';

/** Thrown for client mistakes; the controller maps `name === 'ContextValidationError'` → 422. */
export class ContextValidationError extends Error {
  constructor(message: string) { super(message); this.name = 'ContextValidationError'; }
}

const MAX_LABEL = 80;

function cleanLabel(label: unknown): string {
  const s = typeof label === 'string' ? label.trim() : '';
  if (!s) throw new ContextValidationError('`label` is required (non-empty)');
  if (s.length > MAX_LABEL) throw new ContextValidationError(`\`label\` must be ≤ ${MAX_LABEL} characters`);
  return s;
}
function assertKind(k: unknown): asserts k is ContextKind {
  if (!CONTEXT_KINDS.includes(k as ContextKind)) throw new ContextValidationError(`\`kind\` must be one of: ${CONTEXT_KINDS.join(', ')}`);
}
function assertStatus(s: unknown): asserts s is ContextStatus {
  if (!CONTEXT_STATUSES.includes(s as ContextStatus)) throw new ContextValidationError(`\`status\` must be one of: ${CONTEXT_STATUSES.join(', ')}`);
}
function assertSensitivity(s: unknown): asserts s is Sensitivity {
  if (!SENSITIVITY_TIERS.includes(s as Sensitivity)) throw new ContextValidationError(`\`sensitivityDefault\` must be one of: ${SENSITIVITY_TIERS.join(', ')}`);
}

export class CreateContextUseCase {
  constructor(private readonly repo: ContextRepository) {}
  async execute(input: { kind: unknown; label: unknown; sensitivityDefault?: unknown; status?: unknown; workspaceRef?: string | null; ownerPrincipalId?: string | null; principalId?: string | null }): Promise<ContextRow> {
    assertKind(input.kind);
    const label = cleanLabel(input.label);
    if (input.sensitivityDefault !== undefined) assertSensitivity(input.sensitivityDefault);
    if (input.status !== undefined) assertStatus(input.status);
    const payload: CreateContextInput = {
      kind: input.kind,
      label,
      // Owner-created contexts default to 'active' (the owner is declaring a real world);
      // discovery uses the propose path which forces 'proposed'.
      status: (input.status as ContextStatus) ?? 'active',
      sensitivityDefault: (input.sensitivityDefault as Sensitivity) ?? 'normal',
      workspaceRef: input.workspaceRef ?? null,
      ownerPrincipalId: input.ownerPrincipalId ?? null,
      principalId: input.principalId ?? null,
    };
    return this.repo.createContext(payload);
  }
}

export class UpdateContextUseCase {
  constructor(private readonly repo: ContextRepository) {}
  async execute(id: string, patch: { label?: unknown; kind?: unknown; status?: unknown; sensitivityDefault?: unknown; workspaceRef?: string | null; discovery?: Record<string, unknown> }): Promise<ContextRow | null> {
    const out: UpdateContextPatch = {};
    if (patch.label !== undefined) out.label = cleanLabel(patch.label);
    if (patch.kind !== undefined) { assertKind(patch.kind); out.kind = patch.kind; }
    if (patch.sensitivityDefault !== undefined) { assertSensitivity(patch.sensitivityDefault); out.sensitivityDefault = patch.sensitivityDefault; }
    if (patch.workspaceRef !== undefined) out.workspaceRef = patch.workspaceRef;
    if (patch.discovery !== undefined) out.discovery = patch.discovery; // refresh the discovered inside (e.g. the model's who's-who summary)
    if (patch.status !== undefined) {
      assertStatus(patch.status);
      // A merged-away context (archived, merged_into set) must not be silently resurrected —
      // that would re-introduce a world the owner explicitly folded in.
      const cur = await this.repo.getContext(id);
      if (!cur) return null;
      if (cur.mergedInto && patch.status !== 'archived') {
        throw new ContextValidationError('this context was merged into another and cannot be reactivated — split a new context instead');
      }
      out.status = patch.status;
    }
    if (Object.keys(out).length === 0) throw new ContextValidationError('provide at least one field to update');
    return this.repo.updateContext(id, out);
  }
}

export class ArchiveContextUseCase {
  constructor(private readonly repo: ContextRepository) {}
  /** Close a context bi-temporally: 'dormant' (recoverable, stops projecting) or 'archived'. */
  execute(id: string, to: 'dormant' | 'archived' = 'archived'): Promise<ContextRow | null> {
    return this.repo.closeContext(id, to);
  }
}

export class MergeContextsUseCase {
  constructor(private readonly repo: ContextRepository) {}
  async execute(sourceId: string, targetId: string): Promise<{ movedMemberships: number; target: ContextRow } | null> {
    if (!targetId) throw new ContextValidationError('`targetId` is required');
    if (sourceId === targetId) throw new ContextValidationError('cannot merge a context into itself');
    return this.repo.mergeContexts(sourceId, targetId);
  }
}

export class SplitContextUseCase {
  constructor(private readonly repo: ContextRepository) {}
  async execute(sourceId: string, input: { label: unknown; kind?: unknown; sensitivityDefault?: unknown; recordIds?: unknown; ownerPrincipalId?: string | null; principalId?: string | null }): Promise<{ created: ContextRow; movedMemberships: number } | null> {
    const label = cleanLabel(input.label);
    if (input.kind !== undefined) assertKind(input.kind);
    if (input.sensitivityDefault !== undefined) assertSensitivity(input.sensitivityDefault);
    const recordIds = Array.isArray(input.recordIds) ? input.recordIds.map(String) : [];
    if (recordIds.length === 0) throw new ContextValidationError('`recordIds` must be a non-empty array — split moves the chosen records into the new context');
    return this.repo.splitContext(sourceId, {
      label,
      kind: input.kind as ContextKind | undefined,
      sensitivityDefault: input.sensitivityDefault as Sensitivity | undefined,
      recordIds,
      ownerPrincipalId: input.ownerPrincipalId ?? null,
      principalId: input.principalId ?? null,
    });
  }
}

/** Run community detection over a swept mailbox, then (optionally) persist each community as a
 *  `proposed` context — idempotent on label so a re-run doesn't duplicate worlds (RD2). */
export class DiscoverAndProposeContextsUseCase {
  private readonly discoverer = new DiscoverContexts();
  constructor(private readonly repo: ContextRepository, private readonly logger: Logger) {}

  async execute(input: DiscoverInput, opts: { persist?: boolean; ownerPrincipalId?: string | null; principalId?: string | null } = {}): Promise<{ summary: DiscoverySummary; proposed: ContextRow[] }> {
    const summary = this.discoverer.discover(input);
    if (!opts.persist) return { summary, proposed: [] };

    const proposed: ContextRow[] = [];
    for (const d of summary.contexts) {
      const existing = await this.repo.findLiveByLabel(d.label);
      if (existing) { proposed.push(existing); continue; } // idempotent — don't duplicate a world
      const row = await this.repo.createContext({
        kind: d.kind,
        label: d.label,
        status: 'proposed',                 // RD2 / F1 — never auto-confirmed
        confidence: d.confidence,
        discovery: { people: d.people, emails: d.emails, weight: d.weight, size: d.size, signature: d.signature },
        ownerPrincipalId: opts.ownerPrincipalId ?? null,
        principalId: opts.principalId ?? null,
      });
      proposed.push(row);
    }
    this.logger.info?.('context.discover.proposed', { found: summary.contexts.length, persisted: proposed.length });
    return { summary, proposed };
  }
}
