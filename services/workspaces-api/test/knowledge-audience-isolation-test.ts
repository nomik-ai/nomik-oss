#!/usr/bin/env tsx
// S8 (scoped messages, gaps/03 · ledger P1.3) — knowledge/RAG audience isolation.
//
// Proves the audience filter in PostgresKnowledgeRepository (appendAudienceClause): a knowledge
// row carrying a scoped audience (the shape a scoped message's future ingestion stamps) is
// returned ONLY to a viewer named in visibleTo or to its author — across BOTH search legs, the
// browse list, and the detail read — and the filter FAILS CLOSED when no viewer is known.
// NULL-audience rows (every pre-S8 row) stay visible to everyone: behavior unchanged.
//
// The audience is seeded via SQL UPDATE, mirroring the server-stamped posture: no HTTP write path
// accepts it (IMPLEMENTATION-PLAN invariant #4 — audience is context-stamped, never agent-set).
//
// Run: pnpm --filter @agentworkspace/workspaces-api run test:knowledge-audience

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
const URL = SUPER_URL + (SUPER_URL.includes('?') ? '&' : '?') + 'options=' + encodeURIComponent('-c ivfflat.probes=100');

const TAG = 'test:audience-isolation';
const BODY = 'The Vega contract renewal includes a confidential 18 percent discount rider expiring in Q3.';
const logger = { info() {}, warn() {}, error() {}, debug() {} } as any;

function uuid(label: string): string {
  const h = crypto.createHash('sha256').update(`audience-iso-${label}`).digest('hex');
  return [h.slice(0, 8), h.slice(8, 12), '4' + h.slice(13, 16),
    ((parseInt(h.slice(16, 18), 16) & 0x3f) | 0x80).toString(16) + h.slice(18, 20), h.slice(20, 32)].join('-');
}
const VIEWER_A = uuid('viewer-a'); // named in the scoped row's visibleTo (no FK — JSON only)
const VIEWER_B = uuid('viewer-b'); // a same-workspace member NOT in visibleTo

const state: { ready: boolean; reason?: string; db?: any; ws?: string; author?: string; ids?: Record<'open' | 'channel' | 'scoped', string> } = { ready: false };

before(async () => {
  let db: any;
  try {
    db = new Database({ url: URL }, logger);
    const r = await db.query('SELECT id FROM workspace.workspaces ORDER BY created_at ASC LIMIT 1');
    if (!r.rows?.length) { state.reason = 'no workspace to host the test (run full-reset/seed-qa)'; return; }
    // created_by_principal_id FKs identity.principals(id), so the AUTHOR must be a real principal
    // row (any one). VIEWER_A/B stay synthetic — visibleTo is JSON, no FK.
    const p = await db.query('SELECT id FROM identity.principals ORDER BY created_at ASC LIMIT 1');
    if (!p.rows?.length) { state.reason = 'no principal to author the rows (run full-reset/seed-qa)'; return; }
    const col = await db.query(
      `SELECT 1 FROM information_schema.columns WHERE table_schema='workspace' AND table_name='knowledge_item' AND column_name='audience'`
    );
    if (!col.rows?.length) { state.reason = 'knowledge_item.audience absent (apply migration 213)'; return; }
    const ws = r.rows[0].id;
    const author = p.rows[0].id as string;
    const repo = new PostgresKnowledgeRepository(db, logger);
    const ids = {} as Record<'open' | 'channel' | 'scoped', string>;
    await db.runInWorkspace({ workspaceId: ws }, async () => {
      await db.query('DELETE FROM workspace.knowledge_item WHERE workspace_id=$1 AND tags @> $2::jsonb', [ws, JSON.stringify([TAG])]);
      // Identical body+embedding for all three rows → only the audience clause (not similarity or
      // FTS rank) can explain a row's absence from a viewer's results.
      for (const key of ['open', 'channel', 'scoped'] as const) {
        const item = await repo.insert({
          workspaceId: ws, type: 'learning', scope: 'workspace', agentId: null,
          title: `vega rider (${key})`, body: BODY, tags: [TAG],
          embedding: syntheticEmbed(BODY), createdByPrincipalId: author,
        });
        ids[key] = item.id;
      }
      // Server-stamp the audiences (mirrors the future message→knowledge ingestion writer).
      await db.query(`UPDATE workspace.knowledge_item SET audience = $2::jsonb WHERE id = $1`, [
        ids.channel, JSON.stringify({ mode: 'channel', visibleTo: [], reason: 'explicit channel-wide' }),
      ]);
      await db.query(`UPDATE workspace.knowledge_item SET audience = $2::jsonb WHERE id = $1`, [
        ids.scoped, JSON.stringify({ mode: 'scoped', visibleTo: [VIEWER_A], reason: 'only-you reply' }),
      ]);
    });
    state.db = db; state.ws = ws; state.author = author; state.ids = ids; state.ready = true;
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

function idsOf(hits: Array<{ item: { id: string } }>): Set<string> {
  return new Set(hits.map((h) => h.item.id));
}

test('a named viewer sees scoped + channel + open rows on both search legs', async (t) => {
  if (!state.ready) return t.skip(state.reason || 'not ready');
  const repo = new PostgresKnowledgeRepository(state.db, logger);
  await state.db.runInWorkspace({ workspaceId: state.ws }, async () => {
    for (const [leg, hits] of [
      ['vector', await repo.vectorSearch(syntheticEmbed(BODY), 50, undefined, { viewerPrincipalId: VIEWER_A })],
      ['keyword', await repo.keywordSearch('Vega renewal discount rider', 50, undefined, { viewerPrincipalId: VIEWER_A })],
    ] as const) {
      const got = idsOf(hits as any);
      for (const key of ['open', 'channel', 'scoped'] as const) {
        assert.ok(got.has(state.ids![key]), `${leg}: viewer A must see the ${key} row`);
      }
    }
  });
});

test('a non-recipient never sees the scoped row; open/channel rows stay visible', async (t) => {
  if (!state.ready) return t.skip(state.reason || 'not ready');
  const repo = new PostgresKnowledgeRepository(state.db, logger);
  await state.db.runInWorkspace({ workspaceId: state.ws }, async () => {
    for (const [leg, hits] of [
      ['vector', await repo.vectorSearch(syntheticEmbed(BODY), 50, undefined, { viewerPrincipalId: VIEWER_B })],
      ['keyword', await repo.keywordSearch('Vega renewal discount rider', 50, undefined, { viewerPrincipalId: VIEWER_B })],
    ] as const) {
      const got = idsOf(hits as any);
      assert.ok(got.has(state.ids!.open), `${leg}: open row visible to B`);
      assert.ok(got.has(state.ids!.channel), `${leg}: channel row visible to B`);
      assert.ok(!got.has(state.ids!.scoped), `${leg}: scoped row must be INVISIBLE to B`);
    }
  });
});

test('the author sees their own scoped row (canViewMessage self-include parity)', async (t) => {
  if (!state.ready) return t.skip(state.reason || 'not ready');
  const repo = new PostgresKnowledgeRepository(state.db, logger);
  await state.db.runInWorkspace({ workspaceId: state.ws }, async () => {
    const hits = await repo.vectorSearch(syntheticEmbed(BODY), 50, undefined, { viewerPrincipalId: state.author });
    assert.ok(idsOf(hits).has(state.ids!.scoped), 'author must see the scoped row they wrote');
  });
});

test('no viewer (system caller) fails closed: channel-wide rows only', async (t) => {
  if (!state.ready) return t.skip(state.reason || 'not ready');
  const repo = new PostgresKnowledgeRepository(state.db, logger);
  await state.db.runInWorkspace({ workspaceId: state.ws }, async () => {
    const hits = await repo.vectorSearch(syntheticEmbed(BODY), 50, undefined, {});
    const got = idsOf(hits);
    assert.ok(got.has(state.ids!.open) && got.has(state.ids!.channel), 'open + channel rows visible');
    assert.ok(!got.has(state.ids!.scoped), 'scoped row must be invisible with no viewer (fail-closed)');
  });
});

test('browse list + detail read honor the audience (every exposure path)', async (t) => {
  if (!state.ready) return t.skip(state.reason || 'not ready');
  const repo = new PostgresKnowledgeRepository(state.db, logger);
  await state.db.runInWorkspace({ workspaceId: state.ws }, async () => {
    const forB = await repo.listItems(state.ws!, { type: 'learning', limit: 100, viewerPrincipalId: VIEWER_B });
    const bIds = new Set(forB.items.map((i) => i.id));
    assert.ok(!bIds.has(state.ids!.scoped), 'list: scoped row absent for B');
    assert.ok(bIds.has(state.ids!.open), 'list: open row present for B');

    const forA = await repo.listItems(state.ws!, { type: 'learning', limit: 100, viewerPrincipalId: VIEWER_A });
    assert.ok(new Set(forA.items.map((i) => i.id)).has(state.ids!.scoped), 'list: scoped row present for A');

    assert.equal(await repo.findItem(state.ws!, state.ids!.scoped, { principalId: VIEWER_B }), null, 'detail: 404-equivalent for B');
    assert.ok(await repo.findItem(state.ws!, state.ids!.scoped, { principalId: VIEWER_A }), 'detail: readable for A');
    assert.ok(await repo.findItem(state.ws!, state.ids!.scoped), 'detail: system caller (no viewer object) reads in system context');
  });
});
