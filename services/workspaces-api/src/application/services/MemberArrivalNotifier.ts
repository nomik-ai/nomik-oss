// 🔵 APPLICATION — next-UX gaps/12 A0: the member-arrival spine.
//
// Detection of "a member just arrived" was an INFERENCE (the onboarding-cold-open skill's
// semantic selection — the root of the onboarding-hijack P1). This makes it a deterministic
// platform event: invite-accept and workspace-create publish ONE durable inbox message to the
// workspace's Oracle with `wakeAuthorized: true` — the same wake machinery board assignments
// and approval resolutions already ride. The `content` carries the per-door orientation
// directive inline (the playbook travels with the event; no skill lookup needed), and the
// typed fields ride alongside for future consumers (D-AP-12 precedent).
//
// Clone of ApprovalNotifier's posture: BusPoolLike, fail-soft try/catch, no-op when the pool
// or bus is absent (dev without NATS_OPERATOR_SEED) — a join/create NEVER fails on a greeting.
// No waker assertion — orientation is Nomik acting as itself; no human's personal connectors
// are in play (contrast D-CPBH-7).
//
// Once-only: both triggers are naturally once (markAccepted's guard; the create TX), and the
// JetStream msg-id `arrival-<ws>-<member>` rides AGENT_INBOX's duplicate window as the
// near-in-time dedup backstop. A dormant fleet HOLDS the arrival (JetStream File storage) —
// the greeting fires on first wake instead of dropping.

import { randomUUID } from 'crypto';
import { StringCodec, headers as natsHeaders } from 'nats';
import { jsPublishWithTrace, currentTraceHeaders, trySignInboxAuthority, type Database } from '@nomik/platform';
import type { Logger } from 'winston';
import type { BusPoolLike } from '../../modules/approvals/ApprovalNotifier';

const sc = StringCodec();

export interface MemberArrival {
  workspaceId: string;
  /** The arriver's principal id. */
  memberId: string;
  displayName: string;
  role: string;
  /** Which door they came through — drives the orientation directive. */
  via: 'signup' | 'invite';
  invitedBy?: string;
}

// gaps/12 A2 — the owner-handoff enrichment: what the setup wizard learned (template picked,
// first goal seeded). A CONTEXT UPDATE to the arrival already delivered — never a second greeting.
export interface HandoffContext {
  workspaceId: string;
  /** The wizard caller's (owner's) principal id. */
  memberId: string;
  /** The squad template the wizard instantiated (human-readable name). */
  template?: string;
  /** D26 — the founder's one-line business description (the magic input). */
  description?: string;
  /** Whether wizard step 4 posted a first goal into #general. */
  goalSeeded: boolean;
}

export class MemberArrivalNotifier {
  constructor(
    private readonly pool: BusPoolLike,
    private readonly db: Database,
    private readonly logger?: Logger,
  ) {}

  /** Publish the arrival to the workspace's Oracle (durable + wake-authorized). Fail-soft:
   *  any miss (no bus, no Oracle yet, publish error) logs and returns — never throws. */
  async notifyArrived(a: MemberArrival): Promise<void> {
    try {
      await this.publishToOracle(a.workspaceId, a.memberId, `arrival-${a.workspaceId}-${a.memberId}`, {
        content: directive(a),
        kind: 'member_arrived',
        memberId: a.memberId,
        displayName: a.displayName,
        role: a.role,
        via: a.via,
        ...(a.invitedBy ? { invitedBy: a.invitedBy } : {}),
      });
      this.logger?.info?.('member arrival published to Oracle', { workspaceId: a.workspaceId, memberId: a.memberId, via: a.via });
    } catch (err) {
      this.logger?.warn?.('member arrival notify failed (join/create unaffected)', {
        workspaceId: a.workspaceId,
        memberId: a.memberId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** gaps/12 A2 — publish the wizard's handoff CONTEXT UPDATE (template picked, goal seeded)
   *  to the Oracle. Distinct msg-id namespace (`arrival-ctx-`) so it never dedups against the
   *  arrival itself; same fail-soft contract — the wizard's exit never blocks on this. */
  async notifyHandoffContext(c: HandoffContext): Promise<void> {
    try {
      await this.publishToOracle(c.workspaceId, c.memberId, `arrival-ctx-${c.workspaceId}-${c.memberId}`, {
        content: contextDirective(c),
        kind: 'member_arrival_context',
        memberId: c.memberId,
        ...(c.template ? { template: c.template } : {}),
        ...(c.description ? { description: c.description } : {}),
        firstGoalSeeded: c.goalSeeded,
      });
      this.logger?.info?.('owner handoff context published to Oracle', { workspaceId: c.workspaceId, memberId: c.memberId, goalSeeded: c.goalSeeded });
    } catch (err) {
      this.logger?.warn?.('owner handoff context notify failed (wizard exit unaffected)', {
        workspaceId: c.workspaceId,
        memberId: c.memberId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** Shared publish leg: resolve the workspace's Oracle, durable inbox publish (wake-authorized,
   *  caller-chosen msg-id for dedup), core-NATS board nudge. Throws to the caller's fail-soft
   *  catch; resolves silently when there is no bus or no Oracle (both are non-events). */
  private async publishToOracle(
    workspaceId: string,
    memberId: string,
    msgID: string,
    fields: Record<string, unknown> & { content: string },
  ): Promise<void> {
    const bus = await this.pool.getBus(workspaceId);
    if (!bus?.js || !bus?.nc) return;
    // One Oracle per workspace — uniqueness enforced by agents-api mig 020's partial unique
    // index, so LIMIT 1 without further ordering is safe (the 2026-05-29 audit rule).
    // runInWorkspace binds the RLS GUC: this notifier fires post-commit, OUTSIDE any request
    // middleware, so a bare query would see zero rows under FORCE RLS.
    const oracle = await this.db.runInWorkspace({ workspaceId }, () =>
      this.db.query<{ id: string }>(
        `SELECT id FROM agent.agents WHERE workspace_id = $1 AND kind = 'oracle' LIMIT 1`,
        [workspaceId],
      ),
    );
    const oracleId = oracle.rows[0]?.id;
    if (!oracleId) {
      this.logger?.warn?.('member arrival: no Oracle in workspace — publish skipped', { workspaceId });
      return;
    }

    // SECURITY (inbox-authority) — `from: system.arrival` + `wakeAuthorized` is privileged (the
    // worker rate-exempts + admin-classifies the system sender and wakes the dormant Oracle). Bind
    // {from, to, wakeAuthorized}; the `member_arrived`/`member_arrival_context` `kind` is NOT a
    // privileged typed variant (not in the worker's approval/user_answer set), so it isn't bound. A
    // forged `system.arrival` greeting from a peer can't mint this → stripped to untrusted prose.
    // Best-effort sign: no key ⇒ unsigned ⇒ worker fail-closes to no-privilege (delivery unaffected).
    const authoritySig = trySignInboxAuthority('workspaces-api', {
      workspaceId, from: 'system.arrival', to: oracleId, wakeAuthorized: true,
    });
    const msg = {
      id: randomUUID(),
      from: 'system.arrival',
      to: oracleId,
      threadId: ['system.arrival', oracleId].sort().join('.'),
      timestamp: new Date().toISOString(),
      wakeAuthorized: true,
      // Typed fields ride alongside the prose (InboxMessageSchema declares them).
      ...fields,
      ...(authoritySig ? { authoritySig } : {}),
    };
    await jsPublishWithTrace(
      bus.js,
      `t.${workspaceId}.agents.inbox.${oracleId}`,
      sc.encode(JSON.stringify(msg)),
      { msgID },
    );
    // Board nudge (the ApprovalNotifier idiom) — rouses the worker's KV watcher path too.
    bus.nc.publish(
      `t.${workspaceId}.agents.board.task.updated`,
      sc.encode(JSON.stringify({ op: 'arrival', member: memberId })),
      { headers: currentTraceHeaders(natsHeaders()) },
    );
  }
}

// The per-door orientation directive (frames 24c/24d) — the playbook INLINE, so the engine
// needs no skill lookup to know what to do. Both doors share the floor rules: unprompted,
// ONE nudge, a concrete task always beats the interview, never a tour (D32/D46).
function directive(a: MemberArrival): string {
  if (a.via === 'signup') {
    return (
      `${a.displayName} just created this workspace (role: ${a.role}). This is their arrival ` +
      `moment — run the owner orientation NOW, unprompted: greet them in #general by name ` +
      `(resolve their real name from the member roster first), reflect in one line what this ` +
      `workspace is set up to do, and ask exactly ONE question ("In one line — what does your ` +
      `business do?") to open the intake. If they already gave you a concrete task, the task ` +
      `wins — do it, no interview. One nudge only; never a tour.`
    );
  }
  return (
    `${a.displayName} just joined this workspace via invite (role: ${a.role}` +
    `${a.invitedBy ? `, invited by ${a.invitedBy}` : ''}). Orient them NOW, unprompted: greet ` +
    `them in #general by name and role, give the one-line lay of the land (what this workspace ` +
    `does, who is on it, where work lives), and point them at exactly ONE next action. If their ` +
    `first message is a concrete task, the task wins — do it, no interview. One nudge only; never a tour.`
  );
}

// gaps/12 A2 — the owner-handoff context directive: what the setup wizard learned, folded into
// the orientation already underway. Explicitly NOT a second greeting (frame 24c: one nudge).
function contextDirective(c: HandoffContext): string {
  const template = c.template
    ? `the owner set this workspace up from the "${c.template}" squad template`
    : `the owner finished the setup wizard without picking a template`;
  const goal = c.goalSeeded
    ? `and seeded their first goal in #general — that goal IS the concrete task: pick it up and ` +
      `run it (the task wins over the intake interview).`
    : `but did not seed a first goal — open the intake with the single question if you haven't yet.`;
  // D26 — the founder's own one-line description (the magic input). It's the highest-signal context
  // the Oracle has; lead with it so the opening reflects what THEY said, not a template guess.
  const business = c.description
    ? `In their own words, the business is: "${c.description}". You already know what they do — do NOT ` +
      `ask "what does your business do"; build on it. `
    : '';
  return (
    `Setup-wizard handoff: ${business}${template}, ${goal} This is a CONTEXT UPDATE to the arrival you ` +
    `already received — do NOT greet again; fold it into the orientation underway and reference ` +
    `the template's purpose in your opening if it hasn't been sent yet.`
  );
}
