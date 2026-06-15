#!/usr/bin/env tsx
// CLEANUP.3 — full hire chain end-to-end against real Postgres.
//
// The unit tests cover each piece in isolation with fakes; this test wires
// the REAL adapters together and drives a hire from creation through to
// ACTIVE / BLOCKED_FLEET_DORMANT, asserting every NATS event lands AND every
// PG row matches the aggregate state.
//
// Scope: PG-backed. NATS publisher is replaced by an in-memory recorder so
// the test doesn't need a workspace NATS account seed (which is operator-
// dispatched in a separate setup). The recorder asserts the SUBJECT and the
// EVENT SHAPE — i.e., the full contract the real NATS pipeline would publish.
//
// The agents-api S2S call is replaced by a fake that lets us drive ACTIVE vs
// fleet-dormant vs failure outcomes deterministically.
//
// SKIP-IF-NO-PG: tests no-op when Postgres is unreachable.
//
// Run:
//   DATABASE_URL=postgresql://agentworkspace_app:postgres@localhost:15432/agentworkspace_auth \
//     DB_SEARCH_PATH=sandbox \
//     pnpm --filter @agentworkspace/runtime-api run test:hire-chain

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'crypto';

import { Database, silentLogger } from '@nomik/platform';
import { PostgresHireRepository } from '../src/infrastructure/repositories/PostgresHireRepository';
import { RequestHireUseCase } from '../src/application/usecases/RequestHire/RequestHireUseCase';
import { ResolveHireUseCase } from '../src/application/usecases/ResolveHire/ResolveHireUseCase';
import { HireFlowCoordinator } from '../src/application/hire/HireFlowCoordinator';
import { HireState } from '../src/domain/hire/HireState';
import type { HireEvent } from '../src/domain/hire/HireEvent';
import type { HireEventPublisher } from '../src/application/hire/HireEventPublisher';
import type {
  Approval,
  ApprovalCreateInput,
  ApprovalRepository,
  ApprovalStatus,
} from '@nomik/platform';
import type {
  AgentsApiHireClient,
  AgentsApiHireRequest,
  AgentsApiHireResult,
} from '../src/application/hire/AgentsApiHireClient';

const DB_CONFIG = {
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '15432', 10),
  database: process.env.DB_NAME || 'sandbox_service',
  user: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD || 'postgres',
  searchPath: process.env.DB_SEARCH_PATH,
  url: process.env.DATABASE_URL,
};

let db: Database | null = null;
async function getDb(): Promise<Database | null> {
  if (db) return db;
  const candidate = new Database(DB_CONFIG, silentLogger());
  const ok = await candidate.testConnection().catch(() => false);
  if (!ok) {
    console.warn(`[hire-chain-integration] Postgres unreachable; tests skipped.`);
    return null;
  }
  db = candidate;
  return db;
}

// ── in-memory NATS event recorder ─────────────────────────────────────────

class EventRecorder implements HireEventPublisher {
  public events: HireEvent[] = [];
  async publish(event: HireEvent): Promise<void> { this.events.push(event); }
  states(): string[] { return this.events.map((e) => e.state); }
  subjects(): string[] { return this.events.map((e) => `t.${e.workspaceId}.hire.${e.hireId}.${e.state}`); }
  reset(): void { this.events.length = 0; }
}

// ── in-memory ApprovalRepository (mimics KvApprovalRepository shape, but
//    backed by a Map so we don't need a workspace NATS account) ────────────

class InMemoryApprovalRepository implements ApprovalRepository {
  private readonly rows = new Map<string, Approval>();
  async create(input: ApprovalCreateInput): Promise<Approval> {
    const id = input.id ?? `a-${randomUUID()}`;
    const createdAt = new Date().toISOString();
    const rec: Approval = {
      id,
      workspaceId: input.workspaceId,
      requesterId: input.requesterId,
      action: input.action,
      riskCategory: input.riskCategory,
      gateLevel: input.gateLevel,
      evidence: input.evidence,
      ...(input.channelId ? { channelId: input.channelId } : {}),
      ...(input.threadId ? { threadId: input.threadId } : {}),
      ...(input.messageId ? { messageId: input.messageId } : {}),
      status: 'pending',
      expiresAt: input.expiresAt,
      ...(input.hire ? { hire: { ...input.hire, expertise: [...input.hire.expertise] } } : {}),
      backend: input.backend ?? 'kv',
      audit: [{ at: createdAt, event: 'requested', by: input.requesterId }],
      createdAt,
    };
    this.rows.set(id, rec);
    return rec;
  }
  async get(id: string): Promise<Approval | null> { return this.rows.get(id) ?? null; }
  async resolve(id: string, decision: 'approve' | 'deny', approverId: string, reason?: string): Promise<{ record: Approval | null; changed: boolean }> {
    const cur = this.rows.get(id);
    if (!cur) return { record: null, changed: false };
    if (cur.status !== 'pending') return { record: cur, changed: false };
    const next: Approval = {
      ...cur,
      status: decision === 'approve' ? 'approved' : 'denied',
      approverId,
      decidedAt: new Date().toISOString(),
      audit: [
        ...cur.audit,
        { at: new Date().toISOString(), event: decision === 'approve' ? 'approved' : 'denied', by: approverId, ...(reason ? { detail: reason } : {}) },
      ],
    };
    this.rows.set(id, next);
    return { record: next, changed: true };
  }
  async listPending(): Promise<Approval[]> { return [...this.rows.values()].filter((r) => r.status === 'pending'); }
  async list(opts?: { status?: ApprovalStatus[] }): Promise<Approval[]> {
    const all = [...this.rows.values()];
    return opts?.status ? all.filter((r) => opts.status!.includes(r.status)) : all;
  }
  async cancel(): Promise<{ record: Approval | null; changed: boolean }> { throw new Error('unused'); }
  async markCarryingOut(): Promise<Approval | null> { throw new Error('unused'); }
  async markExecuted(): Promise<Approval | null> { throw new Error('unused'); }
  async markFailed(): Promise<Approval | null> { throw new Error('unused'); }
  async expireDue(): Promise<string[]> { throw new Error('unused'); }
  async listStuckCarryingOut(): Promise<Approval[]> { throw new Error('unused'); }
  async listStuckApproved(): Promise<Approval[]> { throw new Error('unused'); }
}

/** Helper: stage a hire approval the way RequestHireUseCase would. */
async function stageHireApproval(
  ar: InMemoryApprovalRepository,
  opts: { id: string; workspaceId: string; role: string; requester: string; channelId?: string; messageId?: string; expertise?: readonly string[] },
): Promise<void> {
  await ar.create({
    id: opts.id,
    workspaceId: opts.workspaceId,
    requesterId: opts.requester,
    action: { kind: 'agent.hire', summary: `Hire a ${opts.role}` },
    riskCategory: 'org',
    gateLevel: 'approval',
    evidence: { summary: `Hire a ${opts.role}` },
    ...(opts.channelId ? { channelId: opts.channelId } : {}),
    ...(opts.messageId ? { messageId: opts.messageId } : {}),
    expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    backend: 'kv',
    hire: { role: opts.role, expertise: opts.expertise ? [...opts.expertise] : [], hireId: 'placeholder' },
  });
}

class FakeAgentsApiClient implements AgentsApiHireClient {
  public lastRequest?: AgentsApiHireRequest;
  public next: AgentsApiHireResult | Error = { agentId: randomUUID(), runtimeSessionId: randomUUID() };
  async hire(req: AgentsApiHireRequest): Promise<AgentsApiHireResult> {
    this.lastRequest = req;
    if (this.next instanceof Error) throw this.next;
    return this.next;
  }
}

const ORACLE_AGENT = { userId: 'agt-oracle', displayName: 'Nomik' };
const OPERATOR = { userId: 'usr-op-1', displayName: 'Operator' };

function buildStack(conn: Database) {
  const repo = new PostgresHireRepository(conn);
  // APPROVAL-SOTA ⑤ — the hire use cases no longer take an approval repo (the agent.hire
  // approval lives in workspaces-api PG). approvalRepo is kept only as an inert staging
  // surface for the legacy stageHireApproval helper below — nothing reads it; the
  // coordinator materializes the hire from the resolveHire input.
  const approvalRepo = new InMemoryApprovalRepository();
  const client = new FakeAgentsApiClient();
  const recorder = new EventRecorder();
  const requestUc = new RequestHireUseCase(repo, recorder);
  const resolveUc = new ResolveHireUseCase(repo, client, recorder);
  const coordinator = new HireFlowCoordinator(requestUc, resolveUc);
  return { repo, approvalRepo, client, recorder, requestUc, resolveUc, coordinator };
}

// ── E2E #1 — happy path KV-driven materialize → APPROVED → ACTIVE ───────

test('CHAIN: KV approval → materialize → resolve approve → ACTIVE end-to-end', async () => {
  const conn = await getDb();
  if (!conn) return;
  const wsId = randomUUID();

  await conn.runInWorkspace({ workspaceId: wsId }, async () => {
    const { approvalRepo, recorder, requestUc, coordinator, repo } = buildStack(conn);

    // Simulate mcp-agent-server writing the approval KV (the real producer).
    const approvalId = `a-${randomUUID()}`;
    await stageHireApproval(approvalRepo, {
      id: approvalId, workspaceId: wsId, role: 'CFO', requester: ORACLE_AGENT.userId,
      channelId: 'grp.test-channel', messageId: 'msg-1', expertise: ['finance'],
    });

    // HireMaterializer's job (here invoked directly) — produces the
    // AWAITING_APPROVAL aggregate + event.
    const m = await requestUc.materializeFromApproval({
      workspaceId: wsId,
      approvalId,
      requester: ORACLE_AGENT,
      role: 'CFO',
      expertise: ['finance'],
      channelId: 'grp.test-channel',
      messageId: 'msg-1',
    });
    assert.equal(m.alreadyExisted, false);

    // PG should reflect AWAITING_APPROVAL.
    const hireRow = await repo.findByApprovalId(approvalId);
    assert.ok(hireRow);
    assert.equal(hireRow!.state, HireState.AWAITING_APPROVAL);
    assert.equal(hireRow!.workspaceId, wsId);

    // Operator approves via the gateway → coordinator drives the full
    // lifecycle (APPROVED → PROVISIONING → ACTIVE).
    const outcome = await coordinator.resolveHire({
      workspaceId: wsId,
      approvalId,
      approval: {
        id: approvalId, requester: ORACLE_AGENT.userId, channelId: 'grp.test-channel',
        hire: { role: 'CFO', expertise: ['finance'] },
      },
      decision: 'approve',
      approver: OPERATOR,
    });
    assert.equal(outcome.result.finalState, HireState.ACTIVE);

    // PG final state.
    const final = await repo.findById(hireRow!.id);
    assert.equal(final!.state, HireState.ACTIVE);
    assert.equal(final!.approver?.userId, OPERATOR.userId);
    assert.ok(final!.agentId);
    assert.ok(final!.runtimeSessionId);
    assert.ok(final!.activeAt instanceof Date);

    // NATS events: AWAITING_APPROVAL, APPROVED, PROVISIONING, ACTIVE.
    assert.deepEqual(recorder.states(), [
      HireState.AWAITING_APPROVAL,
      HireState.APPROVED,
      HireState.PROVISIONING,
      HireState.ACTIVE,
    ]);
    // Subjects match NATS topology convention.
    for (const subject of recorder.subjects()) {
      assert.match(subject, new RegExp(`^t\\.${wsId}\\.hire\\.h-[0-9a-f-]+\\.`));
    }
    // Every event carries channelId — HireBlockedHandler relies on this.
    for (const ev of recorder.events) {
      assert.equal(ev.channelId, 'grp.test-channel');
      assert.equal(ev.role, 'CFO');
    }
  });
});

// ── E2E #2 — fleet-dormant path → BLOCKED → connector activate → retry → ACTIVE ──

test('CHAIN: fleet-dormant → BLOCKED → retryProvisioning → ACTIVE (full recovery loop)', async () => {
  const conn = await getDb();
  if (!conn) return;
  const wsId = randomUUID();

  await conn.runInWorkspace({ workspaceId: wsId }, async () => {
    const { approvalRepo, recorder, client, requestUc, resolveUc, coordinator, repo } = buildStack(conn);

    const approvalId = `a-${randomUUID()}`;
    await stageHireApproval(approvalRepo, {
      id: approvalId, workspaceId: wsId, role: 'Designer', requester: ORACLE_AGENT.userId,
      channelId: 'channel.global',
    });

    await requestUc.materializeFromApproval({
      workspaceId: wsId,
      approvalId,
      requester: ORACLE_AGENT,
      role: 'Designer',
      channelId: 'channel.global',
    });

    // First resolve — fleet-dormant (no LLM connector).
    const agentUuid = randomUUID();
    client.next = { agentId: agentUuid, runtimeSessionId: null };
    const blocked = await coordinator.resolveHire({
      workspaceId: wsId,
      approvalId,
      approval: { id: approvalId, requester: ORACLE_AGENT.userId, channelId: 'channel.global', hire: { role: 'Designer' } },
      decision: 'approve',
      approver: OPERATOR,
    });
    assert.equal(blocked.result.finalState, HireState.BLOCKED_FLEET_DORMANT);

    // PG reflects BLOCKED + agentId is set.
    const blockedRow = await repo.findByApprovalId(approvalId);
    assert.equal(blockedRow!.state, HireState.BLOCKED_FLEET_DORMANT);
    assert.equal(blockedRow!.agentId, agentUuid);

    // States so far: AWAITING_APPROVAL, APPROVED, PROVISIONING, BLOCKED.
    assert.deepEqual(recorder.states(), [
      HireState.AWAITING_APPROVAL,
      HireState.APPROVED,
      HireState.PROVISIONING,
      HireState.BLOCKED_FLEET_DORMANT,
    ]);
    recorder.reset();

    // Connector activates → StuckAgentReviver would call retryProvisioning.
    const sessionUuid = randomUUID();
    client.next = { agentId: agentUuid, runtimeSessionId: sessionUuid };
    const retry = await resolveUc.retryProvisioning(blockedRow!.id);
    assert.equal(retry.finalState, HireState.ACTIVE);
    assert.equal(retry.runtimeSessionId, sessionUuid);

    // PG transitioned cleanly through PROVISIONING again to ACTIVE.
    const active = await repo.findById(blockedRow!.id);
    assert.equal(active!.state, HireState.ACTIVE);
    assert.equal(active!.runtimeSessionId, sessionUuid);

    // Retry emitted PROVISIONING + ACTIVE events (only those — the prior
    // history is in the recorder buffer pre-reset, this is the new pair).
    assert.deepEqual(recorder.states(), [HireState.PROVISIONING, HireState.ACTIVE]);
  });
});

// ── E2E #3 — deny path → DENIED, no agents-api call ─────────────────────

test('CHAIN: deny path → DENIED terminal, agents-api never called', async () => {
  const conn = await getDb();
  if (!conn) return;
  const wsId = randomUUID();

  await conn.runInWorkspace({ workspaceId: wsId }, async () => {
    const { approvalRepo, recorder, client, requestUc, coordinator, repo } = buildStack(conn);

    const approvalId = `a-${randomUUID()}`;
    await stageHireApproval(approvalRepo, {
      id: approvalId, workspaceId: wsId, role: 'CTO', requester: ORACLE_AGENT.userId, channelId: 'grp.test',
    });
    await requestUc.materializeFromApproval({
      workspaceId: wsId, approvalId, requester: ORACLE_AGENT, role: 'CTO', channelId: 'grp.test',
    });

    const outcome = await coordinator.resolveHire({
      workspaceId: wsId,
      approvalId,
      approval: { id: approvalId, requester: ORACLE_AGENT.userId, channelId: 'grp.test', hire: { role: 'CTO' } },
      decision: 'deny',
      reason: 'wrong time',
      approver: OPERATOR,
    });
    assert.equal(outcome.result.finalState, HireState.DENIED);

    // agents-api MUST NOT have been called.
    assert.equal(client.lastRequest, undefined);

    const denied = await repo.findByApprovalId(approvalId);
    assert.equal(denied!.state, HireState.DENIED);
    assert.equal(denied!.denyReason, 'wrong time');

    assert.deepEqual(recorder.states(), [HireState.AWAITING_APPROVAL, HireState.DENIED]);
  });
});

// ── E2E #4 — agents-api failure → FAILED, recorded with errorMessage ───

test('CHAIN: agents-api 503 → FAILED state persisted with errorMessage', async () => {
  const conn = await getDb();
  if (!conn) return;
  const wsId = randomUUID();

  await conn.runInWorkspace({ workspaceId: wsId }, async () => {
    const { approvalRepo, recorder, client, requestUc, coordinator, repo } = buildStack(conn);

    const approvalId = `a-${randomUUID()}`;
    await stageHireApproval(approvalRepo, {
      id: approvalId, workspaceId: wsId, role: 'PM', requester: ORACLE_AGENT.userId, channelId: 'grp.test',
    });
    await requestUc.materializeFromApproval({
      workspaceId: wsId, approvalId, requester: ORACLE_AGENT, role: 'PM', channelId: 'grp.test',
    });

    client.next = new Error('agents-api 503: backend pool exhausted');
    const outcome = await coordinator.resolveHire({
      workspaceId: wsId, approvalId,
      approval: { id: approvalId, requester: ORACLE_AGENT.userId, channelId: 'grp.test', hire: { role: 'PM' } },
      decision: 'approve', approver: OPERATOR,
    });
    assert.equal(outcome.result.finalState, HireState.FAILED);
    assert.match(outcome.result.errorMessage ?? '', /backend pool exhausted/);

    const failed = await repo.findByApprovalId(approvalId);
    assert.equal(failed!.state, HireState.FAILED);
    assert.match(failed!.errorMessage ?? '', /backend pool exhausted/);
    assert.equal(recorder.states().at(-1), HireState.FAILED);
  });
});

// Cleanup — drain the pool so node:test prints its summary and exits cleanly.
test.after(async () => {
  if (db) {
    try { await db.close(); } catch { /* already closed */ }
    db = null;
  }
});

// ── E2E #5 — materialize idempotency (KV-watcher fires twice) ──────────

test('CHAIN: duplicate materialize is a no-op (KV-watcher replay safety)', async () => {
  const conn = await getDb();
  if (!conn) return;
  const wsId = randomUUID();

  await conn.runInWorkspace({ workspaceId: wsId }, async () => {
    const { approvalRepo, recorder, requestUc, repo } = buildStack(conn);

    const approvalId = `a-${randomUUID()}`;
    await stageHireApproval(approvalRepo, {
      id: approvalId, workspaceId: wsId, role: 'Designer', requester: ORACLE_AGENT.userId, channelId: 'grp.test',
    });

    const first = await requestUc.materializeFromApproval({
      workspaceId: wsId, approvalId, requester: ORACLE_AGENT, role: 'Designer', channelId: 'grp.test',
    });
    assert.equal(first.alreadyExisted, false);
    const eventsAfterFirst = recorder.states().length;

    const second = await requestUc.materializeFromApproval({
      workspaceId: wsId, approvalId, requester: ORACLE_AGENT, role: 'Designer', channelId: 'grp.test',
    });
    assert.equal(second.hireId, first.hireId, 'same hire id returned');
    assert.equal(second.alreadyExisted, true);
    assert.equal(recorder.states().length, eventsAfterFirst, 'no duplicate AWAITING_APPROVAL event');

    // Only ONE row in PG.
    const all = await repo.findByWorkspaceAndState(wsId, HireState.AWAITING_APPROVAL);
    assert.equal(all.length, 1);
  });
});
