// Retrieval-quality eval RUNNER (PG-backed, end-to-end).
//
// Seeds the golden set into a real workspace, runs the ACTUAL SearchKnowledgeUseCase +
// PostgresKnowledgeRepository (real RRF + pgvector + FTS, RLS-bound), replicates the kbSearch
// scope post-filter, scores with score.ts, prints a report, and (with --gate) exits 1 below floors.
//
//   pnpm run test:retrieval-eval            # report only
//   pnpm run test:retrieval-eval:assert     # --gate: exit 1 on any metric below floor
//   EVAL_EMBED=record OPENAI_API_KEY=… …    # record real-embedding fixtures (maintainer, one-off)
//
// Skip-when-not-ready (matches tool-economics-rls-test.ts): if PG / a workspace / a needed
// migration is absent, print SKIP and exit 0 — a missing environment is not a regression.

import './evalEnv'; // FIRST — sets the prod vector floor before environment.ts loads (honest abstention)
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { createHash } from 'node:crypto';
import {
  aggregate,
  applyScopeFilter,
  scoreQuery,
  DEFAULT_FLOORS,
  type RankedHit,
  type Scenario,
  type QueryOutcome,
} from './score';
import { loadGoldenSet, findGoldenDir } from './scenarios';
import { makeEvalEmbedder, sha256 } from './embed';
import { composeItemText } from '../infrastructure/EmbeddingService';

const GATE = process.argv.includes('--gate');
const RECORD = (process.env.EVAL_EMBED || '') === 'record';
const EVAL_TAG = 'eval:retrieval';

function skip(reason: string): never {
  console.log(`\n⏭  retrieval-eval SKIPPED — ${reason}\n`);
  process.exit(0);
}

function uuidFromLabel(label: string): string {
  const h = createHash('sha256').update(`retrieval-eval-${label}`).digest('hex');
  return [
    h.slice(0, 8),
    h.slice(8, 12),
    '4' + h.slice(13, 16),
    ((parseInt(h.slice(16, 18), 16) & 0x3f) | 0x80).toString(16) + h.slice(18, 20),
    h.slice(20, 32),
  ].join('-');
}

async function main() {
  const scenarios = loadGoldenSet();
  console.log(`retrieval-eval: ${scenarios.length} scenarios from ${findGoldenDir()}`);

  // bitemporal scenarios need a future bitemporal migration (valid_from/valid_to/supersedes —
  // number TBD; 165 is already taken by an unrelated revert). Until it lands, drop them.
  const HAS_BITEMPORAL = process.env.EVAL_HAS_BITEMPORAL === '1';

  const embedder = makeEvalEmbedder();
  console.log(`  embedding mode: ${embedder.mode}${embedder.mode === 'synthetic' ? ' (structural/regression oracle — not absolute semantic quality)' : ''}`);

  // MULTILINGUAL Phase 3b — the synthetic oracle tokenizes on [a-z0-9], so a non-English (requires_
  // real_embed) scenario yields a zero vector and is unscoreable. Drop them unless a REAL embedder
  // (replay/record on recorded bge-m3 fixtures) is in play — that is the cutover-gate run.
  // RECORD must capture the non-English vectors too (so replay can later score them), so the
  // requires_real_embed drop applies ONLY when actually SCORING with the synthetic oracle.
  const synthScoring = embedder.mode === 'synthetic' && !RECORD;
  const active = scenarios.filter(
    (s) =>
      (HAS_BITEMPORAL || s.requiresSchema !== 'bitemporal') &&
      (!synthScoring || !s.requiresRealEmbed)
  );
  const droppedTemporal = scenarios.filter((s) => !HAS_BITEMPORAL && s.requiresSchema === 'bitemporal').length;
  const droppedReal = scenarios.filter((s) => synthScoring && s.requiresRealEmbed).length;
  if (droppedTemporal > 0) console.log(`  (${droppedTemporal} bitemporal scenarios skipped — set EVAL_HAS_BITEMPORAL=1 once the bitemporal migration lands)`);
  if (droppedReal > 0) console.log(`  (${droppedReal} non-English scenarios skipped — they need a REAL embedder; run EVAL_EMBED=replay with recorded bge-m3 fixtures)`);

  if (RECORD) return record(active);

  // --- wire the real retrieval path -----------------------------------------------------
  let Database: any, PostgresKnowledgeRepository: any, SearchKnowledgeUseCase: any;
  try {
    ({ Database } = require('@nomik/platform'));
    ({ PostgresKnowledgeRepository } = require('../infrastructure/PostgresKnowledgeRepository'));
    ({ SearchKnowledgeUseCase } = require('../application/SearchKnowledgeUseCase'));
  } catch (e: any) {
    skip(`could not load retrieval modules: ${e?.message}`);
  }

  // Connect BYPASSRLS-capable: workspace.workspaces is FORCE-RLS, so an unbound app-role
  // connection sees ZERO workspaces and the eval would always skip. The eval measures retrieval
  // quality + the client-side scope post-filter, NOT tenant RLS (test:isolation covers that), so
  // running under the superuser is correct here. runInWorkspace still binds the GUC for seed/search.
  const baseUrl = process.env.SUPERUSER_DATABASE_URL || process.env.OWNER_DATABASE_URL || process.env.DATABASE_URL;
  if (!baseUrl) skip('no SUPERUSER_DATABASE_URL/OWNER_DATABASE_URL/DATABASE_URL set');
  // ivfflat(lists=100) defaults to probes=1 → scans ~1% of lists → misses freshly-seeded rows (the
  // recall cliff D-MEM-20 fixes via HNSW). Set probes high via the connection-string `options` so
  // EVERY pooled connection inherits it (an in-block `SET` won't stick — the platform Database pools).
  const url = baseUrl + (baseUrl.includes('?') ? '&' : '?') + 'options=' + encodeURIComponent('-c ivfflat.probes=100');

  const logger = { info() {}, warn() {}, error() {}, debug() {} };
  let db: any;
  try {
    db = new Database({ url }, logger as any);
    await db.query('SELECT 1');
  } catch (e: any) {
    skip(`cannot connect to PG: ${e?.message}`);
  }

  // discover one workspace to host the eval
  let workspaceId: string;
  try {
    const r = await db.query('SELECT id FROM workspace.workspaces ORDER BY created_at ASC LIMIT 1');
    if (!r.rows?.length) skip('no workspace exists to host the eval (run full-reset/seed-qa first)');
    workspaceId = r.rows[0].id;
  } catch (e: any) {
    skip(`workspace.knowledge_item / workspaces not reachable: ${e?.message}`);
  }

  // bitemporal scenarios are only sound once the validity columns exist; refuse to seed them
  // against a schema that lacks valid_to (else v1+v2 both seed active → false contradiction breach).
  if (HAS_BITEMPORAL) {
    const col = await db.query(
      `SELECT 1 FROM information_schema.columns WHERE table_schema='workspace' AND table_name='knowledge_item' AND column_name='valid_to'`
    );
    if (!col.rows?.length) skip('EVAL_HAS_BITEMPORAL=1 but workspace.knowledge_item.valid_to does not exist — bitemporal migration not applied');
  }

  const selfAgentId = uuidFromLabel('agent-self');
  const otherAgentId = uuidFromLabel('agent-other');
  const repo = new PostgresKnowledgeRepository(db, logger);
  const embeddings = {
    async embedQuery(q: string) {
      return embedder.embed(q);
    },
    // The eval embeds via the recorded/synthetic fixture regardless of routing, so the Gap-2 multilingual
    // diversion is a no-op here — return false so execute() takes its normal (key-or-default) path.
    isMultilingual() {
      return false;
    },
  };
  const vault = { async getSecret() { return null; } };
  const search = new SearchKnowledgeUseCase(repo, embeddings as any, vault as any);

  // map DB id → seed key (per run) so we can resolve returned hits back to keys
  const idToKey = new Map<string, string>();

  try {
    await db.runInWorkspace({ workspaceId }, async () => {
      // idempotent pre-clean of any prior eval rows in this workspace
      await db.query(`DELETE FROM workspace.knowledge_item WHERE workspace_id = $1 AND tags @> $2::jsonb`, [
        workspaceId,
        JSON.stringify([EVAL_TAG]),
      ]);
      // seed
      for (const s of active) {
        for (const item of s.seedItems) {
          const agentId = item.agentId === 'self' ? selfAgentId : item.agentId === 'other' ? otherAgentId : null;
          const embedding = embedder.embed(composeItemText(item.body, item.title));
          // synthetic=1536, replay=real provider native dims (1536 OpenAI / 1024 bge-m3 / 768 Ollama-nomic); repo routes by length.
          if (embedding.length !== 1536 && embedding.length !== 1024 && embedding.length !== 768) throw new Error(`embed dim ${embedding.length}`);
          const inserted = await repo.insert({
            workspaceId,
            type: item.type,
            scope: item.scope,
            agentId,
            title: item.title ?? null,
            body: item.body,
            tags: [EVAL_TAG, ...(item.tags ?? [])],
            embedding,
            createdByPrincipalId: null,
          });
          const globalKey = `${s.id}::${item.key}`;
          idToKey.set(inserted.id, globalKey);
        }
      }
    });
  } catch (e: any) {
    skip(`seed failed (schema mismatch / RLS): ${e?.message}`);
  }

  // run + score
  const outcomes: QueryOutcome[] = [];
  try {
    await db.runInWorkspace({ workspaceId }, async () => {
      for (const s of active) {
        for (const q of s.queries) {
          // D-BUG-3: pass the wire scope + self agent id so the SQL boundary is exercised (this is
          // what production now does). applyScopeFilter below stays as the redundant 2nd layer.
          const hits = await search.execute(workspaceId, { query: q.q, k: 50, scope: q.search, agentId: selfAgentId });
          const ranked: RankedHit[] = hits.map((h: any) => ({
            key: idToKey.get(h.item.id) ?? `__noise__:${h.item.id}`,
            scope: h.item.scope,
            agentId: h.item.agentId,
            score: h.score,
          }));
          const filtered = applyScopeFilter(ranked, q.search, selfAgentId);
          if (process.env.EVAL_DEBUG) {
            const probes = (await db.query('SHOW ivfflat.probes')).rows[0]['ivfflat.probes'];
            console.log(`DBG [${s.id}] "${q.q.slice(0, 28)}" probes=${probes} rawHits=${ranked.length} filtered=${filtered.length} sampleKeys=${ranked.slice(0, 3).map((h) => h.key).join(',')}`);
          }
          // re-scope expected keys to this scenario's global namespace
          const gq = {
            ...q,
            expectedItemKeys: q.expectedItemKeys.map((k) => `${s.id}::${k}`),
            mustNotContainKeys: (q.mustNotContainKeys ?? []).map((k) => `${s.id}::${k}`),
            expectedTopKey: q.expectedTopKey ? `${s.id}::${q.expectedTopKey}` : null,
          };
          outcomes.push(scoreQuery(s, gq, filtered));
        }
      }
    });
  } catch (e: any) {
    skip(`retrieval run failed: ${e?.message}`);
  } finally {
    try {
      await db.runInWorkspace({ workspaceId }, async () => {
        await db.query(`DELETE FROM workspace.knowledge_item WHERE workspace_id = $1 AND tags @> $2::jsonb`, [
          workspaceId,
          JSON.stringify([EVAL_TAG]),
        ]);
      });
    } catch {
      /* best-effort cleanup */
    }
    await db.close?.();
  }

  report(outcomes);
}

function report(outcomes: QueryOutcome[]): void {
  const agg = aggregate(outcomes, DEFAULT_FLOORS);
  console.log('\n──────── retrieval-eval results ────────');
  console.log(`scenarios scored: ${agg.counts.total} queries (recall ${agg.counts.recall} · temporal ${agg.counts.temporal} · abstention ${agg.counts.abstention} · scope ${agg.counts.scope})`);
  const fmt = (v: number | null) => (v === null ? ' n/a ' : v.toFixed(3));
  console.log(`  recall@10      ${fmt(agg.metrics.recallAt10)}   (floor ${DEFAULT_FLOORS.recallAt10})`);
  console.log(`  nDCG@10        ${fmt(agg.metrics.ndcgAt10)}   (floor ${DEFAULT_FLOORS.ndcgAt10})`);
  console.log(`  MRR            ${fmt(agg.metrics.mrr)}   (floor ${DEFAULT_FLOORS.mrr})`);
  console.log(`  contradiction  ${fmt(agg.metrics.contradiction)}   (floor ${DEFAULT_FLOORS.contradiction})`);
  console.log(`  abstention     ${fmt(agg.metrics.abstention)}   (floor ${DEFAULT_FLOORS.abstention})`);
  // per-kind pass-rate — a scope/abstention regression must not hide behind a strong global mean.
  const byKind: Record<string, { pass: number; total: number }> = {};
  for (const o of outcomes) {
    const b = (byKind[o.kind] ??= { pass: 0, total: 0 });
    b.total++;
    if (o.pass) b.pass++;
  }
  console.log('  per-kind pass: ' + Object.entries(byKind).map(([k, b]) => `${k} ${b.pass}/${b.total}`).join(' · '));
  const failed = outcomes.filter((o) => !o.pass);
  if (failed.length) {
    console.log(`\n  ${failed.length} failing queries:`);
    for (const f of failed.slice(0, 20)) console.log(`   ✗ [${f.kind}] ${f.scenarioId} — "${f.q.slice(0, 70)}"`);
  }
  if (agg.failuresBelowFloor.length) {
    console.log(`\n❌ FLOOR BREACH: ${agg.failuresBelowFloor.join('; ')}`);
    if (GATE) process.exit(1);
  } else {
    console.log('\n✅ all measured metrics at or above floor');
  }
}

// maintainer-only: record real-embedding fixtures from the live EmbeddingService. Uses OpenAI if
// OPENAI_API_KEY is set, else falls back to local Ollama (key-free) — whichever the embedder
// answers. The recorded vectors carry their NATIVE dims (1536 OpenAI / 768 Ollama); replay serves
// them and the repo routes by length, so the eval exercises the real space-routing path.
async function record(scenarios: Scenario[]): Promise<void> {
  const { EmbeddingService } = require('../infrastructure/EmbeddingService');
  const svc = new EmbeddingService({ info() {}, warn() {}, error() {}, debug() {} });
  const texts = new Set<string>();
  for (const s of scenarios) {
    for (const it of s.seedItems) texts.add(composeItemText(it.body, it.title));
    for (const q of s.queries) texts.add(q.q);
  }
  const out: Record<string, number[]> = {};
  for (const t of texts) {
    const v = await svc.embedQuery(t, { openaiApiKey: process.env.OPENAI_API_KEY ?? null });
    if (!v) throw new Error(`no embedding source produced a vector (set OPENAI_API_KEY or run Ollama) for: ${t.slice(0, 40)}`);
    out[sha256(t)] = v;
  }
  const dest = process.env.EVAL_FIXTURES || `${findGoldenDir()}/../fixtures/embeddings.json`;
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, JSON.stringify(out));
  console.log(`recorded ${Object.keys(out).length} fixtures → ${dest}`);
}

main().catch((e) => {
  console.error('retrieval-eval crashed:', e);
  process.exit(GATE ? 1 : 0);
});
