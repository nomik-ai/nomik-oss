// test:context-needs-you (B3) — the engagement layer + the one gated win.
//
// Hermetic (no DB): the substance of B3 is two pure/DI units —
//   1. ThreadIntent — structural axes + priority + the cross-world needs-you ranking (human reach-ins
//      outrank automated noise, F5 isHuman).
//   2. ChaseOverdueInvoice — compose the reminder, the §10.4-a egress lock (fail-closed), and drive the
//      gate so an agent-initiated outbound HOLDS for exactly one human approval — never an auto-send.
//
//   tsx test/context-needs-you-test.ts

import {
  structuralIntent, priorityOf, classifyThreadIntents, rankNeedsYou,
  type ThreadInput, type ThreadIntent,
} from '../src/modules/context/application/ThreadIntent';
import {
  composeReminderEmail, planChase, ChaseOverdueInvoiceUseCase,
  type OverdueInvoice, type ApprovalsPort,
} from '../src/modules/context/application/ChaseOverdueInvoice';
import { ApprovalCreateInputSchema, type ApprovalCreateInput } from '@nomik/platform';

let pass = 0, fail = 0;
const ok = (cond: boolean, msg: string): void => { if (cond) { pass++; console.log('  ✓ ' + msg); } else { fail++; console.log('  ✗ ' + msg); } };

const OWNER = 'me@example.com';
const NOW = 1_700_000_000_000;
const DAY = 86_400_000;
const msg = (fromEmail: string, daysAgo: number, extra: Partial<ThreadInput['messages'][0]> = {}) =>
  ({ fromEmail, when: NOW - daysAgo * DAY, subject: 'Re: matter', ...extra });

// ── ThreadIntent · structural ────────────────────────────────────────────────
console.log('\n# ThreadIntent — structural axes');
{
  // they opened it; they wrote last & unanswered → reach-in, ball on YOU
  const reachIn: ThreadInput = { threadId: 't1', messages: [msg('client@acme.co', 5, { fromName: 'Acme' }), msg(OWNER, 4), msg('client@acme.co', 2)] };
  const s = structuralIntent(reachIn, OWNER, NOW)!;
  ok(s.direction === 'reach-in', 'first message from the other party → reach-in');
  ok(s.ballInCourt === 'you', 'last message from them, unanswered → ball in your court');
  ok(s.idleDays === 2, 'idle days = time since last message');
  ok(s.counterpartEmail === 'client@acme.co', 'counterpart = the non-owner');

  // the newest message's RFC-822 id becomes the source deep-link (Gmail #search/rfc822msgid:)
  const withId: ThreadInput = { threadId: 'tid', messages: [msg(OWNER, 3), msg('client@acme.co', 1, { rfc822: '<abc@mail.gmail.com>' })] };
  ok(structuralIntent(withId, OWNER, NOW)!.sourceMessageId === '<abc@mail.gmail.com>', 'sourceMessageId = the newest message\'s RFC-822 id (the Gmail deep-link)');

  // owner opened it; owner wrote last → reach-out, ball on THEM
  const reachOut: ThreadInput = { threadId: 't2', messages: [msg(OWNER, 6), msg('vc@kima.com', 3), msg(OWNER, 1)] };
  const s2 = structuralIntent(reachOut, OWNER, NOW)!;
  ok(s2.direction === 'reach-out' && s2.ballInCourt === 'them', 'owner opened + spoke last → reach-out, ball on them');

  // bulk-only / owner-only → not a conversation
  ok(structuralIntent({ threadId: 't3', messages: [msg('news@promo.com', 1, { bulk: true })] }, OWNER, NOW) === null, 'bulk-only thread → null (not a conversation)');
  ok(structuralIntent({ threadId: 't4', messages: [msg(OWNER, 1)] }, OWNER, NOW) === null, 'owner-only thread (draft) → null');
}

// ── ThreadIntent · priority (F5 human-first) ─────────────────────────────────
console.log('\n# ThreadIntent — priority');
{
  const base: Omit<ThreadIntent, 'priority'> = {
    threadId: 'x', subject: 's', counterpartEmail: 'c@x.com', counterpartName: 'C',
    direction: 'reach-in', ballInCourt: 'you', idleDays: 1, messageCount: 2, fromHuman: true,
  };
  const human = priorityOf(base);
  const automated = priorityOf({ ...base, fromHuman: false });
  ok(human > automated, 'a human reach-in outranks the same thread from an automated sender (F5)');
  ok(priorityOf({ ...base, ballInCourt: 'them' }) < human, 'ball-in-your-court outranks ball-on-them');
  ok(priorityOf({ ...base, act: 'issue' }) > human, 'an issue act lifts priority');
  ok(priorityOf({ ...base, state: 'resolved' }) < human, 'a resolved state lowers priority');
  ok(priorityOf({ ...base, idleDays: 60 }) < human, 'a stale thread weighs less than a fresh one');
}

// ── ThreadIntent · classify + rank (the needs-you surface) ───────────────────
console.log('\n# needs-you ranking — across both worlds, human-first');
{
  const threads: ThreadInput[] = [
    { threadId: 'human-onyou', messages: [msg('person@client.com', 3, { fromName: 'A Person' }), msg(OWNER, 2), msg('person@client.com', 1)] }, // reach-in, ball you, human
    { threadId: 'bot-onyou', messages: [msg('noreply@bank.com', 1, { fromName: 'Bank' })] },                  // reach-in, ball you, automated
    { threadId: 'onthem', messages: [msg(OWNER, 5), msg('vc@fund.com', 3), msg(OWNER, 1)] },                   // ball on them
  ];
  const isHuman = (e: string) => !/^noreply@/.test(e);
  const intents = classifyThreadIntents(threads, OWNER, NOW, { isHuman });
  ok(intents.length === 3, 'all three real conversations classified');
  ok(intents[0].threadId === 'human-onyou', 'the human reach-in waiting on you ranks #1');

  const ranked = rankNeedsYou(intents);
  ok(ranked.needsYou.length === 1 && ranked.needsYou[0].threadId === 'human-onyou', 'needsYou = the human, ball-in-your-court thread');
  ok(ranked.admin.length === 1 && ranked.admin[0].threadId === 'bot-onyou', 'the automated notice is demoted to admin, not in needsYou');
  ok(ranked.waitingOnThem.length === 1 && ranked.waitingOnThem[0].threadId === 'onthem', 'the you-spoke-last thread is waiting-on-them');

  // resolved threads drop out of the action lists
  const resolved = classifyThreadIntents([threads[0]], OWNER, NOW, { isHuman, semantics: { 'human-onyou': { state: 'resolved' } } });
  ok(rankNeedsYou(resolved).needsYou.length === 0, 'a resolved thread drops out of needs-you');
}

// ── ChaseOverdueInvoice · compose + plan ─────────────────────────────────────
console.log('\n# the one gated win — compose + §10.4-a egress lock');
const financial: OverdueInvoice = {
  invoiceRecordId: 'inv-1042', invoiceRef: '#1042', counterpartName: 'Mako Innovations', counterpartEmail: 'ap@mako.co',
  amount: '$4,800', daysOverdue: 11, gmailBindingId: 'binding-1', contextSensitivity: 'financial',
};
{
  const email = composeReminderEmail(financial, 'Gabriel Klein');
  ok(email.to === 'ap@mako.co' && email.subject.includes('#1042') && email.body.includes('$4,800'), 'reminder composed with ref + amount');
  const decoded = Buffer.from(email.raw, 'base64url').toString('utf8');
  ok(decoded.includes('To: ap@mako.co') && decoded.includes('$4,800'), 'raw base64url decodes to the RFC-2822 message (replayable on approve)');

  const plan = planChase(financial, 'Gabriel');
  ok(plan.ok && plan.action.actionName === 'gmail_api', 'financial invoice → a sendable gmail action');
  ok(plan.ok && (plan.action.input as any).method === 'users.messages.send', 'the action is a send');

  const personalPlan = planChase({ ...financial, contextSensitivity: 'personal' }, 'Gabriel');
  ok(!personalPlan.ok, 'personal-context invoice → BLOCKED before the gate (§10.4-a egress lock)');
  const sensitivePlan = planChase({ ...financial, contextSensitivity: 'sensitive' }, 'Gabriel');
  ok(!sensitivePlan.ok, 'sensitive-context invoice → BLOCKED (fail-closed)');
}

// ── ChaseOverdueInvoice · gate → exactly one approval, never auto-send ───────
console.log('\n# the one gated win — fail-closed, exactly one approval');
(async () => {
  const calls: ApprovalCreateInput[] = [];
  const fakeApprovals: ApprovalsPort = { create: async (input) => { calls.push(input); return { id: 'a-xyz', status: 'pending' }; } };
  const uc = new ChaseOverdueInvoiceUseCase(fakeApprovals);

  const r = await uc.execute({ workspaceId: 'ws-1', agentPrincipalId: 'genesis-engagement', ownerName: 'Gabriel', invoice: financial });
  ok(r.status === 'approval-pending', 'an agent-initiated outbound HOLDS for approval (never auto-sends)');
  ok(r.status === 'approval-pending' && r.approvalId === 'a-xyz', 'the approval id is returned');
  ok(calls.length === 1, 'exactly ONE approval is created');
  ok(calls[0]?.riskCategory === 'outbound' && calls[0]?.gateLevel === 'approval', 'the approval is an outbound/approval gate');
  ok(calls[0]?.idempotencyKey === 'genesis-chase-inv-1042', 'idempotency key dedups a re-raise of the same invoice');
  ok(calls[0]?.requesterId === 'genesis-engagement', 'requester is the engagement agent (so the gate holds), not the human');
  // The fake port doesn't validate — so assert the input is well-formed per the REAL platform schema
  // (nested TypedAction included), proving the approval is executable on approve, not just plausible.
  const valid = ApprovalCreateInputSchema.safeParse(calls[0]);
  ok(valid.success, 'the created approval is valid per the platform ApprovalCreateInputSchema (executable on approve)');
  ok(valid.success && (valid.data.action.input as any).method === 'users.messages.send' && valid.data.action.actionName === 'gmail_api', 'the replayable action is the real gmail_api send (matches the connector contract)');

  // special-category → blocked, and NO approval is raised (fail-closed; the owner is never asked to OK an exfiltration)
  const blocked = await uc.execute({ workspaceId: 'ws-1', agentPrincipalId: 'genesis-engagement', ownerName: 'Gabriel', invoice: { ...financial, contextSensitivity: 'sensitive' } });
  ok(blocked.status === 'blocked', 'special-category chase → blocked');
  ok(calls.length === 1, 'NO approval was raised for the blocked chase (still exactly one total)');

  console.log(`\n# results: ${pass} pass, ${fail} fail`);
  process.exit(fail > 0 ? 1 : 0);
})();
