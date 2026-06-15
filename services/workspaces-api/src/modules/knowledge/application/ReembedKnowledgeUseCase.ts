// 🟣 APPLICATION LAYER — re-embed backfill for migration-183 'legacy-unknown' rows.
//
// Migration 183 stamped every pre-existing embedded row embedding_model='legacy-unknown', and the
// hosted (1536) vector leg HARD-EXCLUDES those rows (vectorSearch: embedding_model <> 'legacy-unknown')
// on the promise of a re-embed pass that never shipped (memory-retrieval-1 / F8). On a workspace with
// an OpenAI key the bulk of historical memory/skills/standards is therefore semantic-search-dead
// (FTS-only) with no signal. This use case walks those rows in keyset pages and re-embeds each through
// the SAME path as a fresh write — vault OPENAI_API_KEY → EmbeddingService.embedItem →
// repo.upsertEmbedding (which re-stamps real provenance and clears the other column). Runs under the
// workspace RLS GUC. Idempotent: a row whose embed legs all fail stays 'legacy-unknown' (counted
// skipped) and is retried on the next run; re-embedded rows drop out of the legacy set, and the keyset
// (id > afterId) guarantees forward progress so a skipped row can never loop the pass.

import type { Database } from '@nomik/platform';
import type { KnowledgeRepository } from '../domain/KnowledgeRepository';
import { type EmbeddingService, BGE_M3_MODEL, NOMIC_MODEL } from '../infrastructure/EmbeddingService';
import type { VaultKeyReader } from './WriteKnowledgeUseCase';

export interface ReembedResult {
  /** rows visited */ scanned: number;
  /** rows that got a fresh vector + real provenance */ reembedded: number;
  /** rows left 'legacy-unknown' because both embed legs were unavailable (retried next run) */ skipped: number;
}

export class ReembedKnowledgeUseCase {
  constructor(
    private readonly db: Database,
    private readonly repo: KnowledgeRepository,
    private readonly embeddings: EmbeddingService,
    private readonly vault: VaultKeyReader
  ) {}

  // Re-embed every legacy-unknown active row in ONE workspace. pageSize bounds memory + the keyset
  // page; the loop ends when a page returns fewer than pageSize rows.
  async execute(workspaceId: string, pageSize = 100): Promise<ReembedResult> {
    return this.db.runInWorkspace({ workspaceId }, async () => {
      // WS-ISO #3: OPENAI_API_KEY is per-workspace (vault). Null key → hosted leg skipped, local
      // Ollama runs; fetched once per workspace, not per row.
      const openaiApiKey = await this.vault.getSecret(workspaceId, 'OPENAI_API_KEY');
      const res: ReembedResult = { scanned: 0, reembedded: 0, skipped: 0 };
      let afterId: string | null = null;
      for (;;) {
        const rows = await this.repo.listLegacyEmbeddingRows(pageSize, afterId);
        if (rows.length === 0) break;
        for (const row of rows) {
          res.scanned++;
          const embedding = await this.embeddings.embedItem(row.body, row.title, { openaiApiKey });
          if (embedding) { await this.repo.upsertEmbedding(row.id, embedding); res.reembedded++; }
          else res.skipped++;
        }
        afterId = rows[rows.length - 1].id;
        if (rows.length < pageSize) break;
      }
      return res;
    });
  }

  // MULTILINGUAL Phase 3b (D1) — BGE-M3 backfill. Walk every ACTIVE row that still lacks the 1024-d
  // vector and embed it through the LOCAL bge-m3 model into embedding_m3, ADDITIVELY (the legacy
  // embedding/embedding_local columns are untouched → a bge-m3→nomic rollback is a flag flip, no data
  // loss). Forces local + null key (bge-m3 is the deliberate multilingual choice; we do NOT want the
  // English-biased OpenAI 1536 vector here even on a keyed workspace), and forces the bge-m3 model via
  // localModel so the backfill runs BEFORE the global KNOWLEDGE_EMBEDDER cutover (live writes/queries
  // stay on the old space until the eval gate passes). Idempotent: listRowsMissingM3 drops embedded
  // rows from the set and the keyset (id > afterId) guarantees gap-free forward progress. Covers ALL
  // types incl. type='skill' — skillHint searches the local space, so skills MUST be in embedding_m3
  // before cutover or skill selection would abstain (empty m3 column = "no skill fits").
  async backfillM3(workspaceId: string, pageSize = 100): Promise<ReembedResult> {
    return this.db.runInWorkspace({ workspaceId }, async () => {
      const res: ReembedResult = { scanned: 0, reembedded: 0, skipped: 0 };
      let afterId: string | null = null;
      for (;;) {
        const rows = await this.repo.listRowsMissingM3(pageSize, afterId);
        if (rows.length === 0) break;
        for (const row of rows) {
          res.scanned++;
          const embedding = await this.embeddings.embedItem(row.body, row.title, {
            openaiApiKey: null,
            localModel: BGE_M3_MODEL,
          });
          // Guard: only a genuine 1024-d bge-m3 vector is stored (upsertEmbedding routes by length to
          // embedding_m3). A failed embed (Ollama down / model not pulled) → skipped, retried next run.
          if (embedding && embedding.length === 1024) { await this.repo.upsertEmbedding(row.id, embedding); res.reembedded++; }
          else res.skipped++;
        }
        afterId = rows[rows.length - 1].id;
        if (rows.length < pageSize) break;
      }
      return res;
    });
  }

  // MULTILINGUAL Phase 3b — REVERSE backfill (rollback safety). The inverse of backfillM3: walk the
  // m3-ONLY rows (an embedding_m3 vector but no legacy vector — the writes made while bge-m3 was the
  // default) and re-embed them with NOMIC into embedding_local, so flipping KNOWLEDGE_EMBEDDER back to
  // nomic-embed-text leaves NOTHING vector-search-dead (the rollback claim made true, not just
  // documented). Also re-stamps embedding_dims=768, which clears the dims=1024 rows that would make
  // migration 268 down() throw. Run this BEFORE flipping back. Forces nomic + null key; idempotent via
  // listRowsMissingLocal (a row drops out once it has embedding_local) + keyset forward progress.
  async backfillLocal(workspaceId: string, pageSize = 100): Promise<ReembedResult> {
    return this.db.runInWorkspace({ workspaceId }, async () => {
      const res: ReembedResult = { scanned: 0, reembedded: 0, skipped: 0 };
      let afterId: string | null = null;
      for (;;) {
        const rows = await this.repo.listRowsMissingLocal(pageSize, afterId);
        if (rows.length === 0) break;
        for (const row of rows) {
          res.scanned++;
          const embedding = await this.embeddings.embedItem(row.body, row.title, {
            openaiApiKey: null,
            localModel: NOMIC_MODEL,
          });
          // upsertEmbedding routes a 768 vector to embedding_local (its legacy branch clears `embedding`,
          // already NULL for these rows, and leaves embedding_m3 untouched — additive w.r.t. the m3 space).
          if (embedding && embedding.length === 768) { await this.repo.upsertEmbedding(row.id, embedding); res.reembedded++; }
          else res.skipped++;
        }
        afterId = rows[rows.length - 1].id;
        if (rows.length < pageSize) break;
      }
      return res;
    });
  }
}
