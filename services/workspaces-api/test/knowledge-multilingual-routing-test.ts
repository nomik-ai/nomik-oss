#!/usr/bin/env tsx
// MULTILINGUAL Phase 3b (Gap 2) — query-embedding routing gate. Locks the prime-directive-safe rule:
//   • when the multilingual embedder (bge-m3) is active, a NON-LATIN query embeds WITHOUT the OpenAI key
//     (→ local bge-m3 → the populated embedding_m3 space) even on a KEYED workspace;
//   • a LATIN/unknown-script query is byte-identical to before (keyed → OpenAI key passed through);
//   • when bge-m3 is NOT the active embedder (pre-cutover), EVERY query passes the key (unchanged).
// Pure unit test — no DB, no network. Usage: tsx test/knowledge-multilingual-routing-test.ts

import { SearchKnowledgeUseCase } from '../src/modules/knowledge/application/SearchKnowledgeUseCase';
import type { KnowledgeHit } from '../src/modules/knowledge/domain/types';

let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) console.log(`  ✅ ${name}`);
  else { console.error(`  ❌ ${name}`, extra ?? ''); failures++; }
};

interface H { uc: SearchKnowledgeUseCase; embedOpts: any[] }
function harness(multilingual: boolean): H {
  const h: H = { uc: null as any, embedOpts: [] };
  const embeddings = {
    isMultilingual: () => multilingual,
    async embedQuery(_q: string, opts: any) { h.embedOpts.push(opts); return null; }, // null → skips vector leg
    async embedItem() { return null; },
  } as any;
  const store = {
    async vectorSearch(): Promise<KnowledgeHit[]> { return []; },
    async keywordSearch(): Promise<KnowledgeHit[]> { return []; },
    async upsertEmbedding() {},
    async skillSpacePopulated() { return true; },
  } as any;
  const vault = { async getSecret() { return 'sk-real-openai-key'; } } as any; // a KEYED workspace
  h.uc = new SearchKnowledgeUseCase(store, embeddings, vault);
  return h;
}
const keyPassed = (opts: any) => opts?.openaiApiKey === 'sk-real-openai-key';

async function main(): Promise<void> {
  console.log('knowledge-multilingual-routing — Gap 2 query-embedding routing\n');

  console.log('T1 — bge-m3 active + CJK query → NO key (routes to the multilingual m3 space)');
  {
    const h = harness(true);
    await h.uc.execute('ws', { query: '计费连接器为欧洲客户使用哪种支付通道', scope: 'shared' });
    check('embedQuery called once', h.embedOpts.length === 1, h.embedOpts.length);
    check('key NOT passed (multilingual route)', !keyPassed(h.embedOpts[0]), h.embedOpts[0]);
  }

  console.log('\nT2 — bge-m3 active + ENGLISH query → key passed (English path byte-identical)');
  {
    const h = harness(true);
    await h.uc.execute('ws', { query: 'what payment rail does the billing connector use', scope: 'shared' });
    check('key passed through (English untouched)', keyPassed(h.embedOpts[0]), h.embedOpts[0]);
  }

  console.log('\nT3 — bge-m3 active + Arabic (RTL) query → NO key');
  {
    const h = harness(true);
    await h.uc.execute('ws', { query: 'ما مسار الدفع لموصّل الفوترة', scope: 'shared' });
    check('key NOT passed (multilingual route)', !keyPassed(h.embedOpts[0]), h.embedOpts[0]);
  }

  console.log('\nT4 — NOT multilingual (pre-cutover) + CJK query → key still passed (unchanged)');
  {
    const h = harness(false);
    await h.uc.execute('ws', { query: '计费连接器为欧洲客户使用哪种支付通道', scope: 'shared' });
    check('key passed (no diversion when bge-m3 inactive)', keyPassed(h.embedOpts[0]), h.embedOpts[0]);
  }

  if (failures > 0) { console.error(`\n❌ multilingual-routing gate FAILED: ${failures}`); process.exit(1); }
  console.log('\n✅ Gap 2 routing holds: non-Latin → multilingual space, Latin → byte-identical key path, off pre-cutover');
}
main().catch((e) => { console.error('FATAL', e); process.exit(1); });
