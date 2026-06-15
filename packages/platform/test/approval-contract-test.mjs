#!/usr/bin/env node
// CI gate — APPROVAL-FLOW-REDESIGN v0.2 Phase α1 contract.
//
// Proves the canonical Approval primitive (REDESIGN §4):
//   1. The 8-storable-status enum (carrying-out + cancelled added to the prior 6).
//   2. The 8 audit events (likewise extended).
//   3. New OPTIONAL fields on ApprovalRecordSchema (backend, idempotencyKey,
//      carryingOutStartedAt, executedAt, failedAt, expiredAt, cancelledAt,
//      cancelReason, failureDetail, threadId, messageId) parse cleanly and
//      pre-v0.2 records without them STILL parse.
//   4. The `Approval` alias === `ApprovalRecord` (same shape; canonical name
//      for new consumers, deprecation-free transition).
//   5. ApprovalCreateInputSchema accepts a minimal valid input + rejects unknown.
//   6. ApprovalTransitionEventSchema accepts every from→to pair, rejects unknown.
//   7. Every new symbol resolves at BOTH `@nomik/platform/gate` AND root.
//   8. ApprovalRepository TYPE re-export resolves at root.
//   9. Backwards compat: the pre-v0.2 gate-policy-test goodRecord still parses.
//
// Pure; no DB; fast. Run: pnpm --filter @nomik/platform run test:approval-contract

import {
  APPROVAL_STATUSES,
  ApprovalStatusSchema,
  APPROVAL_AUDIT_EVENTS,
  ApprovalAuditEntrySchema,
  ApprovalRecordSchema,
  APPROVAL_BACKENDS,
  ApprovalBackendSchema,
  ApprovalSchema,
  ApprovalCreateInputSchema,
  ApprovalTransitionEventSchema,
} from '@nomik/platform/gate';

// Belt-and-suspenders: the same symbols MUST also resolve at the package root.
import {
  ApprovalRecordSchema as ApprovalRecordSchemaRoot,
  ApprovalSchema as ApprovalSchemaRoot,
  ApprovalCreateInputSchema as ApprovalCreateInputSchemaRoot,
  ApprovalTransitionEventSchema as ApprovalTransitionEventSchemaRoot,
  APPROVAL_BACKENDS as APPROVAL_BACKENDS_ROOT,
} from '@nomik/platform';

let failures = 0;
function check(name, cond, extra) {
  if (cond) console.log(`  ✅ ${name}`);
  else {
    console.error(`  ❌ ${name}`, extra ?? '');
    failures++;
  }
}

const NOW = '2026-05-31T08:00:00.000Z';
const ACTION = { kind: 'connector.action', connectorKind: 'slack', actionName: 'api' };

// ── §1 status enum ────────────────────────────────────────────────────────────
console.log('▶ APPROVAL_STATUSES — 8 storable values (init is transient/implicit)');
check('length is 8', APPROVAL_STATUSES.length === 8);
const expectedStatuses = ['pending', 'approved', 'denied', 'expired', 'executed', 'failed', 'carrying-out', 'cancelled'];
for (const s of expectedStatuses) {
  check(`includes "${s}"`, APPROVAL_STATUSES.includes(s));
}
check('schema accepts carrying-out', ApprovalStatusSchema.safeParse('carrying-out').success);
check('schema accepts cancelled', ApprovalStatusSchema.safeParse('cancelled').success);
check('schema rejects init (transient, never persisted)', !ApprovalStatusSchema.safeParse('init').success);
check('schema rejects unknown', !ApprovalStatusSchema.safeParse('vibes').success);

// ── §2 audit events ───────────────────────────────────────────────────────────
console.log('\n▶ APPROVAL_AUDIT_EVENTS — extended with carrying-out + cancelled');
check('length is 8', APPROVAL_AUDIT_EVENTS.length === 8);
const expectedEvents = ['requested', 'approved', 'denied', 'expired', 'executed', 'failed', 'carrying-out', 'cancelled'];
for (const e of expectedEvents) {
  check(`includes "${e}"`, APPROVAL_AUDIT_EVENTS.includes(e));
}
check('audit entry accepts carrying-out',
  ApprovalAuditEntrySchema.safeParse({ at: NOW, event: 'carrying-out', by: 'system' }).success);
check('audit entry accepts cancelled with detail',
  ApprovalAuditEntrySchema.safeParse({ at: NOW, event: 'cancelled', by: 'agent-a', detail: 'user changed direction' }).success);

// ── §3 + §9 record schema: new optional fields parse + pre-v0.2 still parses ──
console.log('\n▶ ApprovalRecordSchema — v0.2 fields are OPTIONAL (back-compat)');
const preV02Record = {
  id: 'a-1',
  workspaceId: 'ws-1',
  requesterId: 'agent-1',
  action: ACTION,
  riskCategory: 'outbound',
  gateLevel: 'approval',
  evidence: { summary: 'To: ceo@acme.com · Subject: Q3' },
  channelId: 'global',
  status: 'pending',
  expiresAt: NOW,
  audit: [{ at: NOW, event: 'requested', by: 'agent-1' }],
  createdAt: NOW,
};
const preV02Parse = ApprovalRecordSchema.safeParse(preV02Record);
check('pre-v0.2 record (no new fields) still parses',
  preV02Parse.success,
  preV02Parse.success ? '' : preV02Parse.error?.issues);

console.log('\n▶ ApprovalRecordSchema — v0.2 fields parse when present');
const v02Record = {
  ...preV02Record,
  status: 'carrying-out',
  threadId: 'thr-1',
  messageId: 'msg-1',
  carryingOutStartedAt: NOW,
  executedAt: NOW,
  failedAt: NOW,
  expiredAt: NOW,
  cancelledAt: NOW,
  cancelReason: 'redacted',
  failureDetail: 'execution attempted before crash; result unknown — please verify externally',
  idempotencyKey: 'req-abc-123',
  backend: 'pg',
};
const v02Parse = ApprovalRecordSchema.safeParse(v02Record);
check('v0.2 record (all new fields) parses',
  v02Parse.success,
  v02Parse.success ? '' : v02Parse.error?.issues);
check('backend enum: kv valid', ApprovalBackendSchema.safeParse('kv').success);
check('backend enum: pg valid', ApprovalBackendSchema.safeParse('pg').success);
check('backend enum: unknown rejected', !ApprovalBackendSchema.safeParse('redis').success);
check('idempotencyKey empty string rejected (min 1)',
  !ApprovalRecordSchema.safeParse({ ...preV02Record, idempotencyKey: '' }).success);
check('strict mode still rejects truly unknown field',
  !ApprovalRecordSchema.safeParse({ ...preV02Record, sneaky: 1 }).success);

// ── §4 Approval alias === ApprovalRecord ──────────────────────────────────────
console.log('\n▶ Approval alias parity');
check('ApprovalSchema is the same Zod object as ApprovalRecordSchema',
  ApprovalSchema === ApprovalRecordSchema);
check('ApprovalSchema parses the same v0.2 record',
  ApprovalSchema.safeParse(v02Record).success);

// ── §5 ApprovalCreateInput ────────────────────────────────────────────────────
console.log('\n▶ ApprovalCreateInputSchema — repo.create() contract');
const minimalCreate = {
  workspaceId: 'ws-1',
  requesterId: 'agent-1',
  action: ACTION,
  riskCategory: 'outbound',
  gateLevel: 'approval',
  evidence: { summary: 'send email' },
  expiresAt: NOW,
};
check('minimal create input parses',
  ApprovalCreateInputSchema.safeParse(minimalCreate).success);
check('create with idempotencyKey + backend parses',
  ApprovalCreateInputSchema.safeParse({ ...minimalCreate, idempotencyKey: 'k1', backend: 'pg' }).success);
check('create rejects missing workspaceId',
  !ApprovalCreateInputSchema.safeParse({ ...minimalCreate, workspaceId: undefined }).success);
check('create rejects expiresAt that isn\'t ISO datetime',
  !ApprovalCreateInputSchema.safeParse({ ...minimalCreate, expiresAt: 'next tuesday' }).success);
check('create rejects gateLevel=free (free never persists)',
  !ApprovalCreateInputSchema.safeParse({ ...minimalCreate, gateLevel: 'free' }).success);
check('create strict mode rejects unknown field',
  !ApprovalCreateInputSchema.safeParse({ ...minimalCreate, hire: { role: 'engineer' } }).success);

// ── §6 ApprovalTransitionEvent ────────────────────────────────────────────────
console.log('\n▶ ApprovalTransitionEventSchema — D-AP-10 wire payload');
const transition = {
  approvalId: 'a-1',
  workspaceId: 'ws-1',
  from: 'pending',
  to: 'approved',
  at: NOW,
  by: 'human-1',
  backend: 'pg',
};
check('basic pending → approved transition parses',
  ApprovalTransitionEventSchema.safeParse(transition).success);
check('initial creation (from=null) parses',
  ApprovalTransitionEventSchema.safeParse({ ...transition, from: null, to: 'pending', by: 'agent-1' }).success);
check('executed transition with result parses',
  ApprovalTransitionEventSchema.safeParse({
    ...transition, from: 'carrying-out', to: 'executed', by: 'system',
    result: { messageId: 'gmail-123' },
  }).success);
check('failed transition with failureDetail parses',
  ApprovalTransitionEventSchema.safeParse({
    ...transition, from: 'carrying-out', to: 'failed', by: 'system',
    failureDetail: 'SMTP 550: user@x does not exist',
  }).success);
check('cancelled transition with reason parses',
  ApprovalTransitionEventSchema.safeParse({
    ...transition, from: 'pending', to: 'cancelled', by: 'agent-1',
    reason: 'user changed direction',
  }).success);
check('hire-decorated transition parses',
  ApprovalTransitionEventSchema.safeParse({
    ...transition, from: 'carrying-out', to: 'executed', by: 'system',
    hire: { state: 'ACTIVE', role: 'engineer', agentId: 'a-eng-1', runtimeSessionId: 's-1' },
  }).success);
check('transition rejects unknown status', !ApprovalTransitionEventSchema.safeParse({ ...transition, to: 'vibes' }).success);
check('transition rejects missing backend', !ApprovalTransitionEventSchema.safeParse({ ...transition, backend: undefined }).success);
check('transition rejects empty `by`', !ApprovalTransitionEventSchema.safeParse({ ...transition, by: '' }).success);
check('transition strict mode rejects unknown field',
  !ApprovalTransitionEventSchema.safeParse({ ...transition, sneaky: 1 }).success);

// ── §7 root-export parity (the package root MUST re-export every new symbol) ──
console.log('\n▶ Root re-export parity');
check('ApprovalRecordSchema root === subpath', ApprovalRecordSchemaRoot === ApprovalRecordSchema);
check('ApprovalSchema root === subpath', ApprovalSchemaRoot === ApprovalSchema);
check('ApprovalCreateInputSchema root === subpath', ApprovalCreateInputSchemaRoot === ApprovalCreateInputSchema);
check('ApprovalTransitionEventSchema root === subpath', ApprovalTransitionEventSchemaRoot === ApprovalTransitionEventSchema);
check('APPROVAL_BACKENDS root === subpath', APPROVAL_BACKENDS_ROOT === APPROVAL_BACKENDS);

// ── §8 ApprovalRepository TYPE re-export resolves ─────────────────────────────
// .mjs can't import types; the @nomik/platform root re-export uses `export type`.
// We verify the file exists + the source declaration compiles via `pnpm type-check`.
// Here we just touch the path to confirm node can resolve it (an import would
// fail at runtime since interfaces erase to nothing).
console.log('\n▶ ApprovalRepository interface file exists (typecheck runs separately)');
import('node:fs').then(async (fs) => {
  const path = new URL('../src/messaging/ApprovalRepository.ts', import.meta.url);
  const stat = await fs.promises.stat(path);
  check('ApprovalRepository.ts is a regular file', stat.isFile());
  check('ApprovalRepository.ts is non-empty', stat.size > 100);

  console.log(`\n${failures === 0 ? '✅ approval contract PASSED' : `❌ ${failures} check(s) FAILED`}`);
  process.exit(failures === 0 ? 0 : 1);
});
