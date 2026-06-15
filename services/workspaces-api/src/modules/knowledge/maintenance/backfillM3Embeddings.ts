// MULTILINGUAL Phase 3b (D1) — embedding backfill driver (maintainer / deploy step 4 + rollback).
//
// FORWARD (default): re-embeds every active knowledge_item (incl. type='skill') that lacks a 1024-d
// vector into embedding_m3 via the local bge-m3 Ollama model — ADDITIVELY (the legacy 768/1536 columns
// are untouched). Run BEFORE flipping KNOWLEDGE_EMBEDDER=bge-m3 so skillHint doesn't abstain on an
// empty m3 space.
//
// REVERSE (`--reverse`): the rollback-safety pass. Re-embeds the m3-ONLY rows (written while bge-m3 was
// the default) with NOMIC into embedding_local, so flipping KNOWLEDGE_EMBEDDER back to nomic-embed-text
// leaves nothing vector-search-dead. Run BEFORE flipping back.
//
//   ( cd services/workspaces-api && pnpm run backfill:m3-embeddings )            # forward (bge-m3)
//   ( cd services/workspaces-api && pnpm run backfill:m3-embeddings -- --reverse ) # rollback (nomic)
//
// Both run the SAME use-case methods production uses; idempotent + keyset-bounded, safe to re-run.
// Model is forced per-call, so this is independent of the live KNOWLEDGE_EMBEDDER flag.
//
// SINGLE GLOBAL PASS: connects BYPASSRLS-capable (superuser/owner URL — workspace.workspaces is
// FORCE-RLS). Because superuser bypasses RLS, the use-case's row queries (which carry no workspace_id
// predicate and rely on RLS) see the WHOLE corpus in one pass — so we call the backfill ONCE, not
// per-workspace (a per-ws loop would make the first iteration absorb all work + print meaningless
// per-ws counts). Mirrors embed-skills.ts. Skip-when-not-ready: a missing PG/Ollama exits 0.

import { ReembedKnowledgeUseCase } from '../application/ReembedKnowledgeUseCase';
import { PostgresKnowledgeRepository } from '../infrastructure/PostgresKnowledgeRepository';
import { EmbeddingService } from '../infrastructure/EmbeddingService';

const REVERSE = process.argv.includes('--reverse');
const LABEL = REVERSE ? 'reverse-backfill (nomic→embedding_local)' : 'm3-backfill (bge-m3→embedding_m3)';

function notice(msg: string): never {
  console.log(`\n⏭  ${LABEL} — ${msg}\n`);
  process.exit(0);
}

async function main() {
  const { Database } = require('@nomik/platform');
  const url =
    process.env.SUPERUSER_DATABASE_URL ||
    process.env.OWNER_DATABASE_URL ||
    process.env.MIGRATION_DATABASE_URL ||
    process.env.DATABASE_URL;
  if (!url) notice('no SUPERUSER_DATABASE_URL/OWNER_DATABASE_URL/MIGRATION_DATABASE_URL/DATABASE_URL set');

  const logger = { info() {}, warn() {}, error() {}, debug() {} } as any;
  let db: any;
  try {
    db = new Database({ url }, logger);
    await db.query('SELECT 1');
  } catch (e: any) {
    notice(`cannot connect to PG: ${e?.message}`);
  }

  // Confirm migration 268 landed before we touch embedding_m3 (either direction reads it).
  const col = await db.query(
    `SELECT 1 FROM information_schema.columns
      WHERE table_schema='workspace' AND table_name='knowledge_item' AND column_name='embedding_m3'`
  );
  if (!col.rows?.length) notice('workspace.knowledge_item.embedding_m3 does not exist — run migration 268 first');

  const repo = new PostgresKnowledgeRepository(db, logger);
  const embeddings = new EmbeddingService(logger);
  const vault = { async getSecret() { return null; } } as any; // local-only; no vault key needed
  const useCase = new ReembedKnowledgeUseCase(db, repo, embeddings, vault);

  // One global pass under the superuser connection (RLS bypassed → the use-case sees all rows). The
  // runInWorkspace wrapper needs *a* workspace id for its GUC; pick any (it has no effect here, but
  // keeps the use-case contract uniform for the app-role caller where RLS does scope).
  const anyWs = await db.query('SELECT id FROM workspace.workspaces ORDER BY created_at ASC LIMIT 1');
  if (!anyWs.rows?.length) notice('no workspaces exist (run full-reset/seed first)');
  const wsId = anyWs.rows[0].id;
  console.log(`${LABEL}: single global pass`);

  const r = REVERSE ? await useCase.backfillLocal(wsId) : await useCase.backfillM3(wsId);
  console.log(`\n── ${LABEL} — scanned ${r.scanned} · embedded ${r.reembedded} · skipped ${r.skipped}`);
  if (r.skipped > 0) {
    const model = REVERSE ? 'nomic-embed-text' : 'bge-m3';
    console.log(`  (${r.skipped} skipped — no vector produced; is Ollama up + \`ollama pull ${model}\` done? re-run to retry.)`);
  }
  await db.close?.();
}

main().catch((e) => {
  console.error(`${LABEL} crashed:`, e);
  process.exit(1);
});
