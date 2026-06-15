// 🔵 APPLICATION LAYER — B3 Context Genesis: the ONE gated win (CONTEXT-GENESIS §engagement, G7).
// "Chase the oldest overdue invoice" — the single high-value action that earns the workspace. It is
// driven through the platform's fail-closed gate: composed by the system, but NOTHING SENDS without
// exactly one human approval. This is the trust moment (the claim G7a is earned by it).
//
// Floors honoured:
//   • §10.4-a egress lock — special-category (personal/sensitive) content NEVER egresses. A chase whose
//     invoice context is special-category is refused before the gate (fail-closed, no approval raised).
//   • Fail-closed — an AGENT-initiated outbound is gated to `hold`; we create exactly one pending
//     approval and return. We NEVER auto-send (no autonomy posture is passed during genesis, so the
//     dial cannot relax outbound to free). On a `deny` verdict we refuse. There is no path that sends
//     without the human.
//
// Pure compose + plan (testable, no I/O); the side effect is one `approvals.create` via the existing
// ActionApprovalService — the approve→execute carry-out is the platform's standing path (D-AG-5).

import { evaluateGate, isSpecialCategory, approvalExpiry } from '@nomik/platform';
import type { TypedAction, ApprovalCreateInput, EgressSensitivity } from '@nomik/platform';
import type { Logger } from 'winston';
import type { AuditLogService } from '../../audit/AuditLogService';

/** The narrow slice of ActionApprovalService we depend on — keeps this use case unit-testable. */
export interface ApprovalsPort {
  create(input: ApprovalCreateInput): Promise<{ id: string; status: string }>;
}

/** The oldest overdue invoice the needs-you layer surfaced — the chase target. */
export interface OverdueInvoice {
  invoiceRecordId: string;
  invoiceRef?: string;            // e.g. "#1042"
  counterpartName: string;
  counterpartEmail: string;
  amount: string;                 // formatted, e.g. "$4,800"
  daysOverdue: number;
  gmailBindingId: string;         // the connected Google binding the send rides
  contextSensitivity: EgressSensitivity; // the invoice's context tier (financial = sendable)
  actingScope?: 'personal' | 'workspace';
  actingAccountEmail?: string;
}

export type ChaseResult =
  | { status: 'approval-pending'; approvalId: string; summary: string; preview: ReminderEmail }
  | { status: 'blocked'; reason: string };

export interface ReminderEmail { to: string; subject: string; body: string; raw: string }

/** Compose a warm reminder in the owner's voice (pure). `raw` is the base64url RFC-2822 the Gmail
 *  send action replays on approve — built here so the action is genuinely replayable (D-AG-5). */
export function composeReminderEmail(invoice: OverdueInvoice, ownerName: string): ReminderEmail {
  const ref = invoice.invoiceRef ? ` ${invoice.invoiceRef}` : '';
  const subject = `Friendly reminder: invoice${ref} (${invoice.amount})`;
  const body =
    `Hi ${firstName(invoice.counterpartName)},\n\n` +
    `Just a gentle nudge on invoice${ref} for ${invoice.amount}, now ${invoice.daysOverdue} days past due. ` +
    `Could you let me know when I can expect payment? Happy to resend the details if helpful.\n\n` +
    `Thanks so much,\n${ownerName}`;
  const mime =
    `To: ${invoice.counterpartEmail}\r\n` +
    `Subject: ${subject}\r\n` +
    `Content-Type: text/plain; charset="UTF-8"\r\n\r\n` +
    body;
  return { to: invoice.counterpartEmail, subject, body, raw: Buffer.from(mime, 'utf8').toString('base64url') };
}

/** The fail-closed plan (pure): refuse special-category egress; else build the replayable send action. */
export function planChase(invoice: OverdueInvoice, ownerName: string):
  | { ok: false; reason: string }
  | { ok: true; email: ReminderEmail; action: TypedAction } {
  // §10.4-a — special-category (personal/sensitive) content can never leave. The egress is blocked
  // before the gate ever sees it (fail-closed): we do not even raise an approval the owner might OK.
  if (isSpecialCategory(invoice.contextSensitivity)) {
    return { ok: false, reason: 'This invoice sits in a personal/sensitive context — its details cannot be sent outward (§10.4-a).' };
  }
  const email = composeReminderEmail(invoice, ownerName);
  const action: TypedAction = {
    kind: 'connector.action',
    connectorKind: 'google_workspace',
    bindingId: invoice.gmailBindingId,
    actionName: 'gmail_api',
    input: { method: 'users.messages.send', params: { userId: 'me', requestBody: { raw: email.raw } } },
    summary: `Send reminder to ${invoice.counterpartName} — invoice ${invoice.invoiceRef ?? ''} ${invoice.amount}`.trim(),
    actingScope: invoice.actingScope ?? 'workspace',
    ...(invoice.actingAccountEmail ? { actingAccountEmail: invoice.actingAccountEmail } : {}),
  };
  return { ok: true, email, action };
}

export class ChaseOverdueInvoiceUseCase {
  constructor(
    private readonly approvals: ApprovalsPort,
    private readonly audit?: AuditLogService,
    private readonly logger?: Logger,
  ) {}

  /** Drive the one gated win. Agent-initiated → the gate holds → exactly one human approval is raised.
   *  Never sends. `agentPrincipalId` is the engagement agent (the Oracle) acting for the owner. */
  async execute(params: { workspaceId: string; agentPrincipalId: string; ownerName: string; invoice: OverdueInvoice }): Promise<ChaseResult> {
    const { workspaceId, agentPrincipalId, ownerName, invoice } = params;
    const plan = planChase(invoice, ownerName);
    if (!plan.ok) {
      await this.audit?.emit({ workspaceId, principalId: agentPrincipalId, primitive: 'context.chase.blocked', ctx: { invoiceRecordId: invoice.invoiceRecordId, reason: plan.reason }, outcome: 'denied' });
      return { status: 'blocked', reason: plan.reason };
    }

    // Agent + outbound, NO autonomy passed → the dial cannot relax it → 'hold'. (Genesis forces the
    // approval; this is the trust moment, never an auto-send.)
    const decision = evaluateGate({
      principal: { type: 'agent', id: agentPrincipalId },
      action: plan.action,
      riskCategory: 'outbound',
      ctx: { workspaceId },
    });
    if (decision.effect === 'deny') {
      await this.audit?.emit({ workspaceId, principalId: agentPrincipalId, primitive: 'context.chase.blocked', ctx: { invoiceRecordId: invoice.invoiceRecordId, reason: decision.reason }, outcome: 'denied' });
      return { status: 'blocked', reason: decision.reason };
    }
    // 'hold' (expected) or, defensively, anything non-deny: raise exactly one approval. We never fall
    // through to an auto-send during genesis — the human is always in the loop.

    const summary = `Send reminder to ${invoice.counterpartName} — invoice ${invoice.invoiceRef ?? ''} ${invoice.amount} (${invoice.daysOverdue}d overdue)`.replace(/\s+/g, ' ').trim();
    const input: ApprovalCreateInput = {
      workspaceId,
      requesterId: agentPrincipalId,
      action: plan.action,
      riskCategory: 'outbound',
      gateLevel: 'approval',
      evidence: { summary, preview: { to: plan.email.to, subject: plan.email.subject, body: plan.email.body, invoiceRecordId: invoice.invoiceRecordId, amount: invoice.amount } },
      expiresAt: approvalExpiry(),
      idempotencyKey: `genesis-chase-${invoice.invoiceRecordId}`,
      backend: 'pg',
    };
    const rec = await this.approvals.create(input);
    await this.audit?.emit({ workspaceId, principalId: agentPrincipalId, primitive: 'context.chase.gated', ctx: { invoiceRecordId: invoice.invoiceRecordId, approvalId: rec.id, amount: invoice.amount }, outcome: 'ok' });
    return { status: 'approval-pending', approvalId: rec.id, summary, preview: plan.email };
  }
}

function firstName(name: string): string {
  return (name || '').trim().split(/\s+/)[0] || 'there';
}
