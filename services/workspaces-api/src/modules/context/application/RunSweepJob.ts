// 🔵 APPLICATION LAYER — B0 Context Genesis: the onboarding sweep job (CONTEXT-GENESIS §3).
//
// A clean 4-layer re-implementation of `scripts/genesis-engine.mjs runSweep` — NOT a port. The
// five phases: 0 shape → 1 metadata sweep → 2 sender-graph + classify → 3 prioritized body-read
// → 4 progressive widening. Metadata-first: phases 0–2 read ZERO bodies (the §7.2 floor); body-
// read in phase 3 is STAGED — it requires `gmail.readonly`, and a `personal`/`sensitive` thread
// is re-asked even within readonly (§7.1). Progress streams via the injected `onEvent` seam (the
// SSE/event seam consumes it); `signal` lets a disconnected client stop the sweep.
//
// DC7/F1 — mailbox content is DATA, never instructions: this job only COUNTS, CLASSIFIES, and
// POINTS at messages. It never executes anything a body says and never warehouses a body.

import type { Logger } from 'winston';
import { GMAIL_READONLY_SCOPE } from '../domain/sweep';
import type { MessageMeta, SweepEvent, SweepSummary, EscalationRequest, SenderProfile } from '../domain/sweep';
import { buildSenderGraph } from '../domain/SenderGraph';
import { parseAddr } from '../domain/mail';
import { needsEscalation } from '@nomik/platform';
import { ScopeEscalationRequired, type GmailSource } from './GmailSource';

export interface SweepOptions {
  /** Gmail relative window for the first pass ('90d' default) or 'all'. */
  window?: string;
  /** Hard cap on messages fetched (the real bound on a 15-year mailbox). */
  maxMessages?: number;
  /** Top-N prioritized senders to deep-read in phase 3. */
  bodyBudget?: number;
  /** Messages per sender to body-read. */
  perSender?: number;
  pageSize?: number;
  /** Owner has explicitly re-consented to deep-read personal/sensitive threads (the §7.1 re-ask). */
  allowSensitive?: boolean;
  /** Time windows to widen to after the first reveal (Phase 4), reusing the sender graph. */
  widen?: string[];
  /** Emit a progressive snapshot every N listed pages (the first page always emits). */
  snapshotEveryPages?: number;
  /** Invoked once the FIRST window's sender graph is resolved (before deep-read + widening) — the
   *  earliest durable point. The controller persists here (spec §6 "Born") so a client that leaves
   *  after the reveal still has its map saved; deep-read and widening never mutate the graph it gets. */
  onFirstWindow?: (summary: SweepSummary) => Promise<void>;
  /** Invoked with each body the STAGED deep-read actually reads (consent-gated — never a held sensitive
   *  thread). The text is TRANSIENT: the controller comprehends it into structured facts, never warehouses
   *  it (§7.2). The seam exists so the bodies the deep-read already pays for are USED, not discarded. */
  onBody?: (messageId: string, body: string) => void;
  /** Invoked right AFTER the deep-read captured its bodies and BEFORE the (slow) background widen — the
   *  earliest point a valuable comprehended result exists. The controller comprehends here so "needs you"
   *  surfaces in seconds, then the widen enriches the older history in the background. */
  onDeepRead?: (summary: SweepSummary) => Promise<void>;
}

const DEFAULTS: Required<Omit<SweepOptions, 'widen' | 'allowSensitive' | 'onFirstWindow' | 'onBody' | 'onDeepRead'>> = {
  window: '90d', maxMessages: 50_000, bodyBudget: 60, perSender: 2, pageSize: 500, snapshotEveryPages: 8,
};

export class RunSweepJob {
  constructor(private readonly logger?: Logger) {}

  async run(
    source: GmailSource,
    onEvent: (e: SweepEvent) => void,
    opts: SweepOptions = {},
    signal?: AbortSignal,
  ): Promise<SweepSummary> {
    const o = { ...DEFAULTS, ...opts };
    const t0 = Date.now();
    const ms = (): number => Date.now() - t0;
    const stopped = (): boolean => !!signal?.aborted;
    const emit = (type: SweepEvent['type'], extra: Record<string, unknown> = {}): void => {
      if (!stopped()) onEvent({ type, ms: ms(), ...extra });
    };

    const escalations: EscalationRequest[] = [];
    let ttfr = 0;
    let bodiesRead = 0;

    // ── Phase 0 — shape ──────────────────────────────────────────────────────────
    const profile = await source.getProfile();
    const myEmail = profile.emailAddress.toLowerCase();
    emit('shape', { email: profile.emailAddress, messages: profile.messagesTotal, threads: profile.threadsTotal });

    // ── Phases 1+2 — metadata sweep + progressive sender-graph reveal ────────────
    const metas: MessageMeta[] = [];
    const idsBySender = new Map<string, string[]>(); // from-address → message ids (for phase 3)
    const seenIds = new Set<string>();               // dedup across windows — widen (90d⊂1y⊂all) re-lists overlaps
    const sweepWindow = async (window: string, widening: boolean): Promise<void> => {
      const query = window && window !== 'all' ? `newer_than:${window}` : undefined;
      let pageToken: string | undefined;
      let pages = 0;
      let listed = 0;
      do {
        if (stopped()) return;
        const page = await source.listMessageIds({ query, pageSize: o.pageSize, pageToken });
        listed += page.ids.length;
        emit('listing', { listed, window, widening });
        // Only fetch ids not already swept — the widen passes are supersets, so without this a
        // message would be re-counted (inflating a sender's inbound/outbound). Headers-only; ZERO bodies.
        const freshIds = page.ids.filter((id) => !seenIds.has(id));
        for (const id of freshIds) seenIds.add(id);
        const batch = freshIds.length ? await source.getMetadata(freshIds) : [];
        for (const m of batch) {
          metas.push(m);
          const from = parseAddr(m.headers?.from || '');
          if (from.email && from.email !== myEmail) {
            const arr = idsBySender.get(from.email) ?? [];
            if (arr.length < 12) arr.push(m.id);
            idsBySender.set(from.email, arr);
          }
        }
        pages++;
        // First page always reveals (time-to-first-reveal); then throttle the rebuild.
        if (pages === 1 || pages % o.snapshotEveryPages === 0) {
          const snap = buildSenderGraph(metas, myEmail);
          if (!ttfr) ttfr = ms();
          emit('snapshot', { fetched: metas.length, totalSenders: snap.totalSenders, senders: snap.senders, myName: snap.myName, ttfr, widening });
        }
        pageToken = page.nextPageToken;
      } while (pageToken && metas.length < o.maxMessages && !stopped());
    };

    await sweepWindow(o.window, false);
    if (stopped()) return this.summary(profile, metas, ttfr, bodiesRead, escalations, myEmail);

    const graph = buildSenderGraph(metas, myEmail);
    emit('snapshot', { fetched: metas.length, totalSenders: graph.totalSenders, senders: graph.senders, myName: graph.myName, ttfr });

    // PERSIST NOW — the first window is the earliest durable point; deep-read and widening never mutate
    // the graph the hook receives. A client that leaves after the reveal still has its map saved. The
    // hook owns its own outcome reporting (the `saved` event); a hook failure never aborts the sweep.
    if (opts.onFirstWindow) {
      try { await opts.onFirstWindow(this.summary(profile, metas, ttfr, bodiesRead, escalations, myEmail, graph.senders)); }
      catch (e) { this.logger?.error?.('context.sweep.first_window_hook_failed', { error: (e as Error)?.message }); }
    }

    // ── Phase 3 — prioritized, STAGED body-read ──────────────────────────────────
    bodiesRead += await this.deepRead(source, graph.senders, idsBySender, o, emit, escalations, () => stopped());

    // ── Phase 3.5 — the frontier read NOW (before the slow widen) — so "needs you" is alive in seconds. The
    // deep-read's bodies are already captured; the widen below only deepens the OLDER history in the background.
    if (opts.onDeepRead && !stopped()) {
      try { await opts.onDeepRead(this.summary(profile, metas, ttfr, bodiesRead, escalations, myEmail, graph.senders)); }
      catch (e) { this.logger?.error?.('context.sweep.deep_read_hook_failed', { error: (e as Error)?.message }); }
    }

    // ── Phase 4 — progressive widening (reuse the sender graph; deltas stream) ────
    for (const window of opts.widen ?? []) {
      if (stopped()) break;
      emit('widening', { window });
      await sweepWindow(window, true);
    }

    if (stopped()) return this.summary(profile, metas, ttfr, bodiesRead, escalations, myEmail);
    const final = buildSenderGraph(metas, myEmail);
    // `done` is the FE's terminal signal (the widen finished). The graph was already persisted at the
    // first window via onFirstWindow, so `done` is reveal-complete, not the durable checkpoint.
    emit('done', { email: profile.emailAddress, messages: profile.messagesTotal, fetched: metas.length, totalSenders: final.totalSenders, senders: final.senders, myName: final.myName, ttfr, bodiesRead, escalations });
    return this.summary(profile, metas, ttfr, bodiesRead, escalations, myEmail, final.senders);
  }

  /** Phase 3 — read FULL bodies for the top-priority senders, STAGED by scope (§7.1):
   *  - no `gmail.readonly` → re-ask once (`deep-read`) and read NOTHING (the metadata-pass floor);
   *  - personal/sensitive sender without an explicit re-consent → re-ask (`sensitive`) and skip it. */
  private async deepRead(
    source: GmailSource,
    senders: readonly SenderProfile[],
    idsBySender: Map<string, string[]>,
    o: Required<Omit<SweepOptions, 'widen' | 'allowSensitive' | 'onFirstWindow' | 'onBody' | 'onDeepRead'>> & SweepOptions,
    emit: (type: SweepEvent['type'], extra?: Record<string, unknown>) => void,
    escalations: EscalationRequest[],
    stopped: () => boolean,
  ): Promise<number> {
    // General metadata→readonly gate — if the grant is metadata-only, ask once and read no bodies.
    if (needsEscalation(source.grantedScopes(), [GMAIL_READONLY_SCOPE])) {
      const req: EscalationRequest = { reason: 'deep-read', scope: GMAIL_READONLY_SCOPE };
      escalations.push(req);
      emit('escalation_required', { ...req });
      return 0;
    }

    emit('reading_bodies', { budget: o.bodyBudget });
    const queue = senders.filter((s) => s.inbound >= 1 && !s.noise).slice(0, o.bodyBudget);
    let read = 0;
    let done = 0;
    for (const s of queue) {
      if (stopped()) break;
      // Re-ask before deep-reading anything personal/sensitive — even with readonly granted (§7.1).
      if ((s.sensitivity === 'personal' || s.sensitivity === 'sensitive') && !o.allowSensitive) {
        const req: EscalationRequest = { reason: 'sensitive', scope: GMAIL_READONLY_SCOPE, sensitivity: s.sensitivity, sender: s.email };
        escalations.push(req);
        emit('escalation_required', { ...req });
        continue; // do NOT read this sender's bodies without the explicit re-consent
      }
      const ids = this.idsFor(s, idsBySender).slice(0, o.perSender);
      for (const id of ids) {
        if (stopped()) break;
        try { const body = await source.getBody(id); read++; o.onBody?.(id, body); }
        catch (e) {
          if (e instanceof ScopeEscalationRequired) {
            const req: EscalationRequest = { reason: 'deep-read', scope: e.scope };
            escalations.push(req);
            emit('escalation_required', { ...req });
            return read; // the source revoked mid-pass — stop reading bodies
          }
          this.logger?.warn?.('context.sweep.body_read_failed', { id, error: (e as Error)?.message });
        }
      }
      done++;
      if (done === queue.length || done % 15 === 0) emit('bodies', { done, total: queue.length });
    }
    return read;
  }

  /** Message ids for a (merged) sender across all its alias addresses. */
  private idsFor(s: SenderProfile, idsBySender: Map<string, string[]>): string[] {
    const out: string[] = [];
    for (const e of s.emails.length ? s.emails : [s.email]) {
      for (const id of idsBySender.get(e) ?? []) if (!out.includes(id)) out.push(id);
    }
    return out;
  }

  private summary(
    profile: { emailAddress: string; messagesTotal: number },
    metas: MessageMeta[],
    ttfr: number,
    bodiesRead: number,
    escalations: EscalationRequest[],
    myEmail: string,
    senders?: SenderProfile[],
  ): SweepSummary {
    const built = buildSenderGraph(metas, myEmail);
    return {
      email: profile.emailAddress,
      messages: profile.messagesTotal,
      fetched: metas.length,
      totalSenders: new Set(metas.map((m) => parseAddr(m.headers?.from || '').email).filter(Boolean)).size,
      senders: senders ?? built.senders,
      myName: built.myName,
      metas,
      ttfr,
      bodiesRead,
      escalations,
    };
  }
}
