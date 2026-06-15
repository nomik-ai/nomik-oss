#!/usr/bin/env tsx
// D-BUG-3 — same-workspace cross-AGENT scope isolation (AGENT-MEMORY §12.5B / §2.7).
//
// Proves the scope pushdown in PostgresKnowledgeRepository.vectorSearch/keywordSearch: a
// scope='private' search for agent B never returns agent A's private rows in the SAME workspace —
// even when A's row is an identical top semantic match (the crowd-out the old client-side-only
// post-filter silently dropped to zero once an agent's memory grew). And scope='shared' returns
// no agent-private rows at all.
//
// NOTE: cross-WORKSPACE isolation is RLS (test:isolation / test:tool-economics-rls). This is the
// cross-AGENT boundary INSIDE one workspace, which is the new SQL scope predicate, not RLS — so it
// is exercised here through the real repo, seeding two agents under one workspace GUC.
//
// Run: pnpm --filter @agentworkspace/workspaces-api run test:knowledge-scope-isolation

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Database } from '@nomik/platform';
import { PostgresKnowledgeRepository } from '../src/modules/knowledge/infrastructure/PostgresKnowledgeRepository';
import { syntheticEmbed } from '../src/modules/knowledge/eval/embed';

const HOST = process.env.PGHOST || 'localhost';
const PG_PORT = parseInt(process.env.PGPORT || '15432', 10);
const DB = process.env.CONSOLIDATED_DB || process.env.POSTGRES_DB || 'agentworkspace_auth';
const SUPER_URL =
  process.env.SUPERUSER_DATABASE_URL ||
  `postgresql://agentworkspace:${process.env.SUPERUSER_PASSWORD || 'postgres'}@${HOST}:${PG_PORT}/${DB}`;
// ivfflat(lists=100) defaults to probes=1 (recall cliff on a small corpus) — scan all lists via the
// connection-string `options` so the vector leg reflects true recall (matches the eval runner).
const URL = SUPER_URL + (SUPER_URL.includes('?') ? '&' : '?') + 'options=' + encodeURIComponent('-c ivfflat.probes=100');

const TAG = 'test:scope-isolation';
const BODY = 'The Helios account negotiated API rate-limit override is 9000 requests per minute on ingestion.';
const logger = { info() {}, warn() {}, error() {}, debug() {} } as any;

function uuid(label: string): string {
  const h = crypto.createHash('sha256').update(`scope-iso-${label}`).digest('hex');
  return [h.slice(0, 8), h.slice(8, 12), '4' + h.slice(13, 16),
    ((parseInt(h.slice(16, 18), 16) & 0x3f) | 0x80).toString(16) + h.slice(18, 20), h.slice(20, 32)].join('-');
}
const AGENT_A = uuid('agent-a');
const AGENT_B = uuid('agent-b');

const state: { ready: boolean; reason?: string; db?: any; ws?: string } = { ready: false };

before(async () => {
  // Any path that does NOT hand the Database to `state.db` must close it here,
  // or the open pool keeps the event loop alive and the SKIP path hangs the
  // process (CI seeds no workspace, so CI always takes the skip path).
  let db: any;
  try {
    db = new Database({ url: URL }, logger);
    const r = await db.query('SELECT id FROM workspace.workspaces ORDER BY created_at ASC LIMIT 1');
    if (!r.rows?.length) { state.reason = 'no workspace to host the test (run full-reset/seed-qa)'; return; }
    const ws = r.rows[0].id;
    const repo = new PostgresKnowledgeRepository(db, logger);
    await db.runInWorkspace({ workspaceId: ws }, async () => {
      await db.query('DELETE FROM workspace.knowledge_item WHERE workspace_id=$1 AND tags @> $2::jsonb', [ws, JSON.stringify([TAG])]);
      // identical body+embedding for both agents → A's row is as strong a match as B's, so only the
      // scope predicate (not similarity) can keep A out of B's results.
      for (const agentId of [AGENT_A, AGENT_B]) {
        await repo.insert({ workspaceId: ws, type: 'memory', scope: 'agent', agentId, title: 'rate limit', body: BODY, tags: [TAG], embedding: syntheticEmbed(BODY), createdByPrincipalId: null });
      }
    });
    state.db = db; state.ws = ws; state.ready = true;
  } catch (e: any) { state.reason = `setup failed: ${e?.message}`; }
  finally { if (!state.ready) { try { await db?.close?.(); } catch { /* best-effort */ } } }
});

after(async () => {
  if (state.db && state.ws) {
    try {
      await state.db.runInWorkspace({ workspaceId: state.ws }, async () => {
        await state.db.query('DELETE FROM workspace.knowledge_item WHERE workspace_id=$1 AND tags @> $2::jsonb', [state.ws, JSON.stringify([TAG])]);
      });
    } catch { /* best-effort */ }
    await state.db.close?.();
  }
});

test("private scope returns only the querying agent's own rows (cross-agent isolation)", async (t) => {
  if (!state.ready) return t.skip(state.reason || 'not ready');
  const repo = new PostgresKnowledgeRepository(state.db, logger);
  await state.db.runInWorkspace({ workspaceId: state.ws }, async () => {
    const legs: Array<[string, any[]]> = [
      ['vector', await repo.vectorSearch(syntheticEmbed(BODY), 50, undefined, { scope: 'private', agentId: AGENT_B })],
      ['keyword', await repo.keywordSearch('Helios rate-limit override ingestion', 50, undefined, { scope: 'private', agentId: AGENT_B })],
    ];
    for (const [leg, hits] of legs) {
      const agentIds = new Set(hits.map((h) => h.item.agentId));
      assert.ok(hits.some((h) => h.item.agentId === AGENT_B), `${leg}: agent B must see its own private row`);
      assert.ok(!agentIds.has(AGENT_A), `${leg}: agent B must NOT see agent A's identical private row`);
    }
  });
});

test('shared scope excludes all agent-private rows', async (t) => {
  if (!state.ready) return t.skip(state.reason || 'not ready');
  const repo = new PostgresKnowledgeRepository(state.db, logger);
  await state.db.runInWorkspace({ workspaceId: state.ws }, async () => {
    const hits = await repo.vectorSearch(syntheticEmbed(BODY), 50, undefined, { scope: 'shared' });
    assert.ok(!hits.some((h) => h.item.scope === 'agent'), 'shared search must return no agent-private rows');
  });
});

// memory_list (the metadata SWEEP) shares the search path's cross-agent boundary — but via listItems,
// which has NO similarity leg, so the agent_id predicate is the ONLY fence. Agent-private rows carry
// `audience IS NULL`, so the audience clause passes EVERY agent's notes; the second assertion proves
// that without the agentId bind the sweep leaks across agents (why the controller forces it, ROOT-3a).
test("listItems scope='agent' with agentId returns only that agent's notes (memory_list isolation)", async (t) => {
  if (!state.ready) return t.skip(state.reason || 'not ready');
  const repo = new PostgresKnowledgeRepository(state.db, logger);
  await state.db.runInWorkspace({ workspaceId: state.ws }, async () => {
    const onlyTag = (page: any) => page.items.filter((it: any) => (it.tags || []).includes(TAG));

    // BOUND to agent B → B's row present, A's identical row absent.
    const boundB = onlyTag(await repo.listItems(state.ws, { scope: 'agent', agentId: AGENT_B, limit: 50 }));
    const boundIds = new Set(boundB.map((it: any) => it.agentId));
    assert.ok(boundIds.has(AGENT_B), "bound list: agent B must see its own private note");
    assert.ok(!boundIds.has(AGENT_A), "bound list: agent B must NOT see agent A's private note");

    // UNBOUND (no agentId) → both leak through the audience-NULL clause. This is the vector the
    // controller's ROOT-3a bind closes; asserting it keeps the bind honest (a regression that drops
    // the agent_id predicate would make this set shrink to one and silently pass the bound test).
    const unbound = onlyTag(await repo.listItems(state.ws, { scope: 'agent', limit: 50 }));
    const unboundIds = new Set(unbound.map((it: any) => it.agentId));
    assert.ok(unboundIds.has(AGENT_A) && unboundIds.has(AGENT_B),
      'unbound list MUST surface both agents — proving the agentId predicate (not the audience clause) is what isolates memory_list');

    // knowledge_list path: a scope='workspace' list (the team canon) must NEVER surface an
    // agent-private row — the scope predicate itself is the fence (no agentId bind needed for shared).
    const canon = await repo.listItems(state.ws, { scope: 'workspace', limit: 50 });
    assert.ok(!canon.items.some((it: any) => it.scope === 'agent'),
      "knowledge_list (scope='workspace') must return no agent-private rows");
  });
});
