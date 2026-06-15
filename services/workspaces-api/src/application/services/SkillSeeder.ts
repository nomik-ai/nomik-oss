// 🟢 APPLICATION LAYER — baseline skill seeding at workspace-create.
//
// Sibling of OracleSeeder: every new workspace ships with the Oracle agent AND the canonical
// baseline skill repo (@nomik/skills → packages/skills/catalog/*.md). Seeding the skills here means
// BOTH paths are covered by one hook:
//   • a real new workspace gets the team's proven procedures, and
//   • every agents-training PROBE gets them too — a probe provisions via the same POST /v1/workspaces
//     → CreateWorkspaceUseCase, so a probe workspace is just a normal workspace create.
// The agent then discovers them on-demand (skills-context.ts fetches GET /knowledge?type=skill for its
// workspace, materializes each SKILL.md, and inline-pushes the matched RULES block).
//
// RLS: workspace.knowledge_item enforces `WITH CHECK (workspace_id = current_setting('app.current_workspace'))`,
// so we bind the GUC via db.runInWorkspace({workspaceId}) before inserting (the create request itself
// carries no workspace context — the workspace is brand-new).
//
// Idempotency: insert-if-absent by (workspace_id, type='skill', title) so a retried create, the
// backfill script, and the training harness's per-scenario injection never pile up duplicates.
// Best-effort by contract: the caller runs this POST-commit and swallows failures — a skill-seed
// hiccup must never unwind an otherwise-good workspace (skills are an enhancement, not the floor).

import type { Database } from '@nomik/platform';
import type { Logger } from 'winston';
import { BASELINE_SKILLS } from '@nomik/skills';
import type { EmbeddingService } from '../../modules/knowledge/infrastructure/EmbeddingService';
import type { KnowledgeRepository } from '../../modules/knowledge/domain/KnowledgeRepository';
import type { VaultKeyReader } from '../../modules/knowledge/application/WriteKnowledgeUseCase';

export class SkillSeeder {
  constructor(
    private readonly db: Database,
    private readonly logger: Logger,
    // Optional embedding deps — when present, seeded skills are vector-embedded so the SOTA semantic
    // skill_hint can RANK them for selection (else they'd be FTS-only and selection falls back to
    // crude token overlap, the drift in L-baseline-seeding-skill-selection-drift). Absent (older
    // callers / unit tests) → INSERT-only, exactly the prior behavior.
    private readonly embeddings?: EmbeddingService,
    private readonly repo?: KnowledgeRepository,
    // The workspace's hosted-embedding key (OPENAI_API_KEY) MUST be passed to embedItem so a seeded
    // skill is embedded in the SAME space the read path queries in: skillHint embeds the query WITH
    // this key (1536 hosted) where present, and vectorSearch routes by the query vector's dims to a
    // single column. Embedding skills WITHOUT the key (768 local) while the query is 1536 → the
    // search hits the empty `embedding` column → 0 hits → semantic selection silently goes dark in
    // any hosted-embedding workspace. Mirrors WriteKnowledgeUseCase exactly. Null key → local 768.
    private readonly vault?: VaultKeyReader
  ) {}

  /** Seed the baseline skill catalog into `workspaceId`'s knowledge base. Safe to call repeatedly. */
  async seed(workspaceId: string): Promise<{ seeded: number; skipped: number }> {
    let seeded = 0;
    let skipped = 0;
    // Rows freshly inserted this run that need an embedding (existing rows already have one or are
    // skipped). Collected inside the insert block, embedded AFTER it so no PG connection is held
    // across the (network) embedding call.
    const toEmbed: Array<{ id: string; body: string; title: string }> = [];
    await this.db.runInWorkspace({ workspaceId }, async () => {
      for (const skill of BASELINE_SKILLS) {
        const res = await this.db.query<{ id: string }>(
          `INSERT INTO workspace.knowledge_item
             (workspace_id, type, scope, agent_id, title, body, tags, created_by_principal_id,
              skill_version, rules_hash, skill_source)
           SELECT $1, 'skill', 'workspace', NULL, $2, $3, $4::jsonb, NULL, $5, $6, $7
           WHERE NOT EXISTS (
             SELECT 1 FROM workspace.knowledge_item
             WHERE workspace_id = $1 AND type = 'skill' AND title = $2 AND status = 'active'
           )
           RETURNING id`,
          [workspaceId, skill.title, skill.body, JSON.stringify(skill.tags),
           skill.version, skill.rulesHash, `baseline:v${skill.version}`]
        );
        if (res.rows.length) { seeded++; toEmbed.push({ id: res.rows[0].id, body: skill.body, title: skill.title }); }
        else skipped++;
      }
    });

    // Embed-on-seed (best-effort, post-insert). Each upsertEmbedding is a quick workspace-scoped
    // UPDATE; the slow embed call happens outside any runInWorkspace block so a pooled connection is
    // never tied up waiting on Ollama/OpenAI. A failure here NEVER fails the seed — the skill is still
    // present and FTS-searchable; only its semantic ranking is degraded until a reembed backfill.
    let embedded = 0;
    if (this.embeddings && this.repo && toEmbed.length) {
      // Embed KEYLESS → the local (768) space, on purpose: skill SELECTION
      // (SearchKnowledgeUseCase.skillHint) is pinned to the local 768 space — deterministic, free,
      // provider-independent; it does NOT use the workspace's OpenAI key. So the seeded skills MUST
      // live in that same 768 space to be found. Passing a vault key here would embed at 1536 and the
      // 768 query would miss them. (The `vault` ctor param is retained for back-compat, now unused.)
      for (const e of toEmbed) {
        try {
          const vec = await this.embeddings.embedItem(e.body, e.title);
          // null = no embedder reachable (e.g. Ollama down). The skill stays FTS-searchable; a
          // later reembed backfill picks it up. Debug-level so a dev env without Ollama isn't noisy.
          if (!vec) { this.logger.debug('Skill embed-on-seed skipped (no embedder)', { title: e.title }); continue; }
          await this.db.runInWorkspace({ workspaceId }, () => this.repo!.upsertEmbedding(e.id, vec));
          embedded++;
        } catch (err: any) {
          this.logger.warn('Skill embed-on-seed failed', { workspaceId, title: e.title, error: err?.message });
        }
      }
    }
    this.logger.info('Baseline skills seeded', { workspaceId, seeded, skipped, embedded, total: BASELINE_SKILLS.length });
    return { seeded, skipped };
  }
}
