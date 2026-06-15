// 🟣 APPLICATION LAYER - WS6 write path (memory / learning / gotcha / skill / retro).
//
// One use case for every non-standard write — `standard` only lands via the
// promotion approval path (SearchKnowledge writes nothing). Embedding is
// dual-written by the EmbeddingService; we store ONE vector (the hosted one if
// the workspace prefers hosted, else the local one — chosen by EmbeddingService).
// Tags are clamped to ≤20 strings ≤64 chars each (defensive: untrusted body).

import type { KnowledgeRepository } from '../domain/KnowledgeRepository';
import type { EmbeddingService } from '../infrastructure/EmbeddingService';
import type { KnowledgeItem, KnowledgeScope, KnowledgeType } from '../domain/types';

const WRITEABLE_TYPES: KnowledgeType[] = ['memory', 'learning', 'gotcha', 'skill', 'retro'];

// F12-write-hygiene §a — write-time semantic dedup floor. A new write whose nearest same-bucket
// (type+scope+agent) ACTIVE row scores >= this cosine is treated as a (near-)duplicate and the
// existing row is returned instead of inserting a clone. Conservative on purpose: 0.97 only catches
// rephrasings/retries, not merely-related notes (which legitimately co-exist). Tuned high because
// the cheapest correct version is SKIP-not-merge — a too-low floor would suppress distinct memories,
// the worse failure. Local (768) and hosted (1536) share the floor; the cosine spaces are both
// L2-normalized so the scale is comparable.
//
// S2 (§4.3) dedup ladder bands on cosine similarity (higher = more similar):
//   sim ≥ NOOP (0.97)            → NOOP: identical, return the existing row (no new write)
//   SUPERSEDE (0.92) ≤ sim < NOOP → SUPERSEDE: replace the old row, keep it as audit
//   below SUPERSEDE              → ADD (MIDDLE band 0.82–0.92 collapses into ADD here)
const DEDUP_NOOP_FLOOR = 0.97;        // was DEDUP_COSINE_FLOOR (F12 SKIP threshold)
const DEDUP_SUPERSEDE_FLOOR = 0.92;
// Read per-call so dedup can be toggled without a restart. Default ON.
function dedupEnabled(): boolean {
  return process.env.KNOWLEDGE_DEDUP !== '0' && process.env.KNOWLEDGE_DEDUP !== 'off';
}

// Minimal vault surface this use case needs. Decouples from the concrete
// PostgresVaultRepository (which the composition root injects).
export interface VaultKeyReader {
  getSecret(workspaceId: string, keyName: string): Promise<string | null>;
}

export interface WriteKnowledgeInput {
  type: KnowledgeType;
  body: string;
  title?: string;
  tags?: string[];
  scope?: KnowledgeScope;
  agentId?: string;
  /** ROOT-3a — true when the WRITING principal is an agent. Drives the server-derived
   *  provenance/trust (an agent always writes self_unverified/0.4, never high-trust canon). */
  authorIsAgent?: boolean;
  /** next-UX P2 (goal spine) — the goal the producing turn served. ADVISORY correlation (never an
   *  authz input): the model-side is locked by the worker's asTools overwrite; over HTTP it has the
   *  same trust posture as agentId-for-humans (mis-attribution risk only — goal rollups). */
  goalId?: string;
}

export class WriteKnowledgeUseCase {
  constructor(
    private readonly repo: KnowledgeRepository,
    private readonly embeddings: EmbeddingService,
    private readonly vault: VaultKeyReader
  ) {}

  async execute(
    workspaceId: string,
    // Nullable: system/automation writes (e.g. a Workflow knowledge_write step)
    // have no human principal — the column (mig 052) is a nullable FK.
    createdByPrincipalId: string | null,
    input: WriteKnowledgeInput
  ): Promise<KnowledgeItem> {
    if (!WRITEABLE_TYPES.includes(input.type)) {
      throw new Error(`type '${input.type}' is not writeable; standards land via promotion approval only`);
    }
    if (!input.body || !input.body.trim()) throw new Error('body required');

    const tags = sanitizeTags(input.tags);
    const scope = input.scope ?? 'workspace';
    const agentId = input.agentId ?? null;
    // WS-ISO bullet #3: OPENAI_API_KEY is per-workspace (vault); local Ollama
    // leg works regardless. Null key → hosted leg skipped, local runs.
    const openaiApiKey = await this.vault.getSecret(workspaceId, 'OPENAI_API_KEY');
    const embedding = await this.embeddings.embedItem(input.body, input.title, { openaiApiKey });

    const insertArgs = {
      workspaceId, type: input.type, scope, agentId,
      title: input.title?.trim() || null, body: input.body.trim(), tags, embedding, createdByPrincipalId,
      // ROOT-3a — provenance/trust derive from the author's nature in the repo (agent ⇒ self_unverified/0.4).
      authorIsAgent: input.authorIsAgent ?? false,
      goalId: input.goalId ?? null
    };

    // S2 (§4.3) — write-time dedup ladder over the nearest same-bucket active row (Mem0
    // ADD/SUPERSEDE/NOOP). No embedding (outage / unknown dims) or KNOWLEDGE_DEDUP=0 → straight ADD
    // (correctness over dedup). The MIDDLE band (SUPERSEDE_FLOOR > sim ≥ ~0.82) falls through to ADD;
    // its opt-in gpt-4o-mini adjudication is a follow-up.
    if (embedding && dedupEnabled()) {
      const dup = await this.repo.findNearDuplicate({ type: input.type, scope, agentId, embedding });
      if (dup) {
        // NOOP — a (near-)identical row already exists; don't add a clone (store-rot + rank gaming).
        if (dup.score >= DEDUP_NOOP_FLOOR) return dup.item;
        // SUPERSEDE — a near-dup that's an updated version: replace it, keep the old as audit.
        if (dup.score >= DEDUP_SUPERSEDE_FLOOR) return this.repo.supersede(workspaceId, dup.item.id, insertArgs);
      }
    }

    return this.repo.insert(insertArgs);
  }

  // F12-write-hygiene §c — re-embed on body change. The PATCH path updates body/title/tags but the
  // stored vector was computed from the OLD body, so without this the vector goes stale (search
  // ranks the item by text it no longer contains). When body OR title change we recompute the
  // embedding and write it back via upsertEmbedding; tags-only edits don't affect the embedding
  // input (composeItemText is title+body) so they skip the re-embed. Returns the updated item (or
  // null if not found / not active) exactly like repo.updateItem.
  async update(
    workspaceId: string,
    id: string,
    patch: { title?: string | null; body?: string; tags?: string[] }
  ): Promise<KnowledgeItem | null> {
    const item = await this.repo.updateItem(workspaceId, id, patch);
    if (!item) return null;
    if (patch.body !== undefined || patch.title !== undefined) {
      const openaiApiKey = await this.vault.getSecret(workspaceId, 'OPENAI_API_KEY');
      const embedding = await this.embeddings.embedItem(item.body, item.title, { openaiApiKey });
      if (embedding) await this.repo.upsertEmbedding(item.id, embedding);
    }
    return item;
  }
}

function sanitizeTags(tags: unknown): string[] {
  if (!Array.isArray(tags)) return [];
  const out: string[] = [];
  for (const t of tags) {
    if (typeof t !== 'string') continue;
    const s = t.trim().slice(0, 64);
    if (s && !out.includes(s)) out.push(s);
    if (out.length >= 20) break;
  }
  return out;
}
