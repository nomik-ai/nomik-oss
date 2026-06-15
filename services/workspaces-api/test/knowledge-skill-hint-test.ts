#!/usr/bin/env tsx
// Skill-hint selection is PINNED to the LOCAL embedding space — regression gate for the
// hosted-embedding blind spot.
//
// Skills are a uniform, server-seeded baseline catalog embedded at workspace-create, when the vault
// holds no OPENAI_API_KEY yet → they ALWAYS live in the local (768) space. If skill SELECTION embedded
// the query with a workspace's LATER-added OpenAI key (1536), vectorSearch (which routes by the query
// vector's own dims) would hit the empty hosted `embedding` column and return ZERO skills — which the
// worker reads as an authoritative "no skill fits this turn" abstain (it suppresses even the token
// fallback). Net: semantic skill selection silently went dark in any workspace that uses a real OpenAI
// key. The fix: skillHint() embeds the query LOCALLY (no key) so query-space == seed-space, always.
//
// This gate locks that contract:
//   - skillHint NEVER reads the vault and NEVER passes a hosted key to the embedder (provider-independent)
//   - it queries the 'skill' type via vectorSearch with the locally-embedded query vector + default k
//   - an empty/whitespace query short-circuits to an (authoritative-empty) abstain — no embed, no vault
//   - an embedder OUTAGE (null vector) → {embedded:false} so the caller falls back to token overlap
//   - a successful embed → {embedded:true, hits} passed straight through from vectorSearch
//
// Pure-function unit test — no DB, no network. Usage: tsx test/knowledge-skill-hint-test.ts

import { SearchKnowledgeUseCase } from '../src/modules/knowledge/application/SearchKnowledgeUseCase';
import type { KnowledgeHit, KnowledgeItem } from '../src/modules/knowledge/domain/types';

let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) console.log(`  ✅ ${name}`);
  else {
    console.error(`  ❌ ${name}`, extra ?? '');
    failures++;
  }
};

const item = (id: string, title = id): KnowledgeItem => ({
  id,
  workspaceId: 'ws-test',
  type: 'skill',
  scope: 'workspace',
  agentId: null,
  title,
  body: title,
  tags: [],
  status: 'active',
  createdByPrincipalId: null,
  createdAt: new Date(0),
  retiredAt: null
});

// A 768-dim sentinel vector — the LOCAL space the keyless seed embeds skills into. Identity-comparable
// so the test can assert the exact vector skillHint produced is the one handed to vectorSearch.
const LOCAL_VEC = new Array<number>(768).fill(0.01);

interface Harness {
  uc: SearchKnowledgeUseCase;
  embedCalls: Array<{ query: string; opts: any }>;
  vsCalls: Array<{ embedding: number[]; k: number; type: unknown }>;
  vaultCalls: number;
}

// Build a use case wired with recording fakes. `embedReturns` lets a case simulate an embedder outage
// (null) vs. a successful local embed (LOCAL_VEC). The vault is a REAL-key vault on purpose: the gate
// proves skill selection ignores it (never reads it, never threads it into the embed call).
function harness(embedReturns: number[] | null = LOCAL_VEC, spacePopulated = true): Harness {
  const h: Harness = { uc: null as any, embedCalls: [], vsCalls: [], vaultCalls: 0 };
  const fakeEmbeddings = {
    async embedQuery(query: string, opts: any) { h.embedCalls.push({ query, opts }); return embedReturns; },
    async embedItem() { return null; },
    // false → skillHint takes the cosine branch (this gate locks the local-space cosine contract; the
    // multilingual rerank branch is covered by skill-margin-gate-test + the live smoke).
    isMultilingual() { return false; }
  } as any;
  const fakeStore = {
    async vectorSearch(embedding: number[], k: number, type: unknown): Promise<KnowledgeHit[]> {
      h.vsCalls.push({ embedding, k, type });
      return [{ item: item('skill-1', 'Reconcile across banks'), score: 0.71 }];
    },
    async keywordSearch() { return [] as KnowledgeHit[]; },
    async upsertEmbedding() {},
    async skillSpacePopulated() { return spacePopulated; }
  } as any;
  // A vault that WOULD hand back a real OpenAI key — skill selection must never call it.
  const keyVault = { async getSecret() { h.vaultCalls++; return 'sk-real-openai-key'; } } as any;
  h.uc = new SearchKnowledgeUseCase(fakeStore, fakeEmbeddings, keyVault);
  return h;
}

async function main(): Promise<void> {
  console.log('knowledge-skill-hint — selection pinned to the local embedding space\n');

  // ── T1 — happy path: local embed, never key-embeds, queries the skill space ──
  console.log('T1 — embeds the query LOCALLY (no hosted key) and searches type=skill');
  {
    const h = harness(LOCAL_VEC);
    const out = await h.uc.skillHint('ws-test', 'reconcile the bank statements');
    check('embedder called exactly once', h.embedCalls.length === 1, h.embedCalls.length);
    check('NO hosted key passed to the embedder (local space)', h.embedCalls[0]?.opts?.openaiApiKey === undefined, h.embedCalls[0]?.opts);
    check('vault key never read for selection (provider-independent)', h.vaultCalls === 0, h.vaultCalls);
    check('vectorSearch ran on type=skill', h.vsCalls[0]?.type === 'skill', h.vsCalls[0]?.type);
    check('vectorSearch got the LOCAL query vector (same ref)', h.vsCalls[0]?.embedding === LOCAL_VEC);
    check('default k=5 threaded to vectorSearch', h.vsCalls[0]?.k === 5, h.vsCalls[0]?.k);
    check('embedded=true with the store hit passed through', out.embedded === true && out.hits.length === 1 && out.hits[0].item.id === 'skill-1', out);
  }

  // ── T2 — empty/whitespace query → authoritative-empty abstain, no work done ──
  console.log('\nT2 — blank query short-circuits to an abstain (no embed, no vault, no search)');
  {
    const h = harness(LOCAL_VEC);
    const out = await h.uc.skillHint('ws-test', '   ');
    check('returns embedded=true, hits=[] (authoritative empty)', out.embedded === true && out.hits.length === 0, out);
    check('embedder NOT called', h.embedCalls.length === 0, h.embedCalls.length);
    check('vault NOT read', h.vaultCalls === 0, h.vaultCalls);
    check('vectorSearch NOT called', h.vsCalls.length === 0, h.vsCalls.length);
  }

  // ── T3 — embedder outage (null vector) → embedded:false so the caller falls back to token overlap ──
  console.log('\nT3 — embedder outage → embedded:false (caller falls back to token overlap)');
  {
    const h = harness(null);
    const out = await h.uc.skillHint('ws-test', 'chase the overdue invoices');
    check('embedder attempted (local)', h.embedCalls.length === 1, h.embedCalls.length);
    check('no hosted key even on the outage attempt', h.embedCalls[0]?.opts?.openaiApiKey === undefined, h.embedCalls[0]?.opts);
    check('embedded=false, hits=[] (outage, NOT an abstain)', out.embedded === false && out.hits.length === 0, out);
    check('vectorSearch skipped on a null embedding', h.vsCalls.length === 0, h.vsCalls.length);
  }

  // ── T4 — active space holds NO skill vectors (mid-cutover / not-yet-backfilled) → embedded:false ──
  console.log('\nT4 — unpopulated skill space → embedded:false (NOT a false abstain; caller falls back)');
  {
    const h = harness(LOCAL_VEC, /*spacePopulated*/ false);
    const out = await h.uc.skillHint('ws-test', 'chase the overdue invoices');
    check('embedder attempted (local)', h.embedCalls.length === 1, h.embedCalls.length);
    check('embedded=false, hits=[] (outage, NOT an authoritative abstain)', out.embedded === false && out.hits.length === 0, out);
    check('vectorSearch NOT called against an empty space', h.vsCalls.length === 0, h.vsCalls.length);
  }

  if (failures > 0) {
    console.error(`\n❌ skill-hint local-space gate FAILED: ${failures} assertion(s)`);
    process.exit(1);
  }
  console.log('\n✅ skill-hint stays in the local space: never key-embeds, never reads the vault, abstains on blank, falls back on outage');
}

main().catch((e) => { console.error('FATAL', e); process.exit(1); });
