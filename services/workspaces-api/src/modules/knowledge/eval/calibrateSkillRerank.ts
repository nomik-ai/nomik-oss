// 🟡 EVAL — cross-lingual skill-rerank gate calibration (MULTILINGUAL Phase 3b SOTA pass).
//
// skillHint (SearchKnowledgeUseCase) pulls a candidate pool BELOW the cosine floor, reranks with the
// local multilingual cross-encoder (bge-reranker-v2-m3), then applies the relative-margin gate
// (skillMarginGate.selectGoverningByMargin). Three knobs decide cross-lingual quality:
//   • SKILL_RERANK_RECALL_FLOOR — how broad the candidate pool is (too high → real cross-lingual
//     matches at ~0.39 cosine never enter the pool → abstain).
//   • SKILL_RERANK_POOL — pool cap (too big → CPU rerank strains the deadline + adds noise).
//   • the margin gate (minAbsolute / highAbsolute / marginRatio) — the precision guard.
//
// This tool calibrates all three against a cross-lingual golden set, SCOPED TO ONE WORKSPACE (the real
// skillHint runs RLS-scoped → 31 UNIQUE skills; a cross-workspace/superuser pool is polluted with
// duplicate skill copies that crush the margin ratio and give a false read). It reranks each golden
// query ONCE (the cross-encoder is pairwise → a candidate's score is pool-independent), caches the
// scores, then sweeps the knob grid in-memory and reports the configs that maximize cross-lingual
// RECALL subject to ZERO bad pushes (no push on an off-domain query, no wrong-skill push).
//
//   run (on a host with the embedded catalog + ollama + the reranker model):
//     CALIB_WS=<workspace-uuid> OLLAMA_URL=http://ollama:11434/api/embeddings \
//       MIGRATION_DATABASE_URL=$SUPERUSER_DATABASE_URL pnpm tsx \
//       src/modules/knowledge/eval/calibrateSkillRerank.ts
//
// Superuser connection + an EXPLICIT workspace_id filter in the candidate SQL gives the same 31-unique
// pool the RLS-scoped read path sees, without depending on the app-role GUC.

import { Database } from '@nomik/platform';
import { EmbeddingService } from '../infrastructure/EmbeddingService';
import { makeReranker } from '../domain/Reranker';
import { selectGoverningByMargin } from '../domain/skillMarginGate';
import { appEnv } from '../../../infrastructure/config/environment';
import type { KnowledgeHit } from '../domain/types';

const log: any = { info() {}, warn() {}, debug() {}, error() {}, child() { return log; } };
const sig = (x: number): number => 1 / (1 + Math.exp(-x));

// Golden set — cross-lingual queries → the baseline-skill title they should select (substring match),
// plus off-domain queries that MUST abstain. Mappings are deliberately unambiguous; a couple of
// collections queries are AR-adjacent (chase-invoices vs who-owes) and tolerate either as "related".
interface Golden { q: string; lang: string; expect: string | null; related?: string[] }
const GOLDEN: Golden[] = [
  // zh
  { q: '追讨逾期未付的发票', lang: 'zh', expect: 'Chase overdue invoices', related: ['Who owes us money'] },
  { q: '查找信用卡和银行账户里的重复扣款', lang: 'zh', expect: 'Find duplicate or double charges', related: ['Dedupe by id'] },
  { q: '为会议做准备，查看日历和客户邮件', lang: 'zh', expect: 'Prep for meetings' },
  { q: '处理 GDPR 数据删除请求', lang: 'zh', expect: 'GDPR right-to-erasure' },
  { q: '创建并向客户发送一张新发票', lang: 'zh', expect: 'Create and send an invoice' },
  { q: '审计我们每月的软件和 SaaS 支出', lang: 'zh', expect: 'Audit our software and SaaS spend' },
  { q: '谁欠我们钱，按未收账款排序', lang: 'zh', expect: 'Who owes us money', related: ['Chase overdue invoices'] },
  // ja
  { q: '会議の準備、カレンダーと顧客メールを確認', lang: 'ja', expect: 'Prep for meetings' },
  { q: 'サポートキューを優先度順に整理する', lang: 'ja', expect: 'Triage the support queue' },
  { q: '受信トレイを整理して返信が必要なもの', lang: 'ja', expect: 'Catch up on the inbox' },
  // ar
  { q: 'إنشاء وإرسال فاتورة جديدة إلى العميل', lang: 'ar', expect: 'Create and send an invoice' },
  { q: 'متابعة الفواتير المتأخرة غير المدفوعة', lang: 'ar', expect: 'Chase overdue invoices', related: ['Who owes us money'] },
  { q: 'فرز قائمة انتظار الدعم حسب الأولوية', lang: 'ar', expect: 'Triage the support queue' },
  // ru
  { q: 'Подготовиться к встречам, проверить календарь', lang: 'ru', expect: 'Prep for meetings' },
  { q: 'Найти дубликаты платежей по картам', lang: 'ru', expect: 'Find duplicate or double charges' },
  { q: 'Запрос на удаление данных по GDPR', lang: 'ru', expect: 'GDPR right-to-erasure' },
  // fr
  { q: 'Relancer les factures impayées en retard', lang: 'fr', expect: 'Chase overdue invoices', related: ['Who owes us money'] },
  { q: 'Préparer les réunions, consulter le calendrier', lang: 'fr', expect: 'Prep for meetings' },
  // abstain (off-domain — ANY push is a precision failure)
  { q: '今天天气怎么样', lang: 'zh', expect: null },
  { q: '猫はかわいい動物です', lang: 'ja', expect: null },
  { q: 'ما هو لون السماء اليوم', lang: 'ar', expect: null },
  { q: 'hello world unrelated gibberish xyz qwerty', lang: 'en', expect: null },
  { q: 'Какой сегодня день недели', lang: 'ru', expect: null },
];

type Cached = { q: string; lang: string; expect: string | null; related: string[];
  cands: Array<{ title: string; cosine: number; rerank: number }> };

async function run(): Promise<void> {
  const ws = process.env.CALIB_WS;
  if (!ws) throw new Error('set CALIB_WS=<workspace-uuid> (a workspace with the full embedded catalog)');
  const url = process.env.MIGRATION_DATABASE_URL || process.env.SUPERUSER_DATABASE_URL || process.env.DATABASE_URL;
  const db = new Database({ url } as any, log);
  const emb = new EmbeddingService(log);
  const reranker = makeReranker({ getSecret: async () => null } as any, log, appEnv.knowledge.rerank);
  console.log(`reranker=${reranker.name} embedder=${appEnv.knowledge.embedder} ws=${ws}`);

  const cached: Cached[] = [];
  for (const g of GOLDEN) {
    const v = await emb.embedQuery(g.q, {});
    if (!v) { console.log(`SKIP (no embed): ${g.q}`); continue; }
    const vec = `[${v.join(',')}]`;
    // Explicit workspace_id filter → the 31 UNIQUE skills of ONE workspace (no cross-ws duplicates).
    const rows = await db.query<{ id: string; title: string; body: string; cosine: number }>(
      `SELECT id, title, body, 1 - (embedding_m3 <=> $1::vector(1024)) AS cosine
         FROM workspace.knowledge_item
        WHERE workspace_id = $2 AND type = 'skill' AND embedding_m3 IS NOT NULL
        ORDER BY embedding_m3 <=> $1::vector(1024) LIMIT 20`,
      [vec, ws]
    );
    const hits: KnowledgeHit[] = rows.rows.map((r) => ({
      item: { id: r.id, title: r.title, body: r.body, type: 'skill' } as any,
      score: Number(r.cosine),
    }));
    const cosByTitle = new Map(hits.map((h) => [h.item.title, h.item ? (h as any).score : 0]));
    // Generous deadline so the rerank fully scores all 20 (no fail-open during calibration).
    const reranked = await reranker.rerank(ws, g.q, hits, 20, { deadlineMs: 30000 });
    const cands = reranked.map((h) => ({
      title: h.item.title ?? '', cosine: cosByTitle.get(h.item.title) ?? 0, rerank: sig(h.score),
    }));
    cached.push({ q: g.q, lang: g.lang, expect: g.expect, related: g.related ?? [], cands });
    const t = cands[0];
    console.log(`cached ${g.lang} "${g.q.slice(0, 22)}" topCosine=${(cands.slice().sort((a,b)=>b.cosine-a.cosine)[0]?.cosine ?? 0).toFixed(3)} topRerank=${t ? t.rerank.toFixed(3) : 'n/a'}:${t ? t.title.slice(0,22) : ''}`);
  }
  await (db as any).close?.();

  // Sweep the knob grid over the cached (pool-independent) rerank scores.
  const FLOORS = [0.25, 0.30, 0.33, 0.36, 0.40];
  const POOLS = [6, 8, 10, 12];
  const MINABS = [0.05, 0.10, 0.15, 0.20];
  const HIGHABS = [0.3, 0.5];
  const RATIOS = [1.5, 2, 3];
  type Res = { floor: number; pool: number; minAbs: number; highAbs: number; ratio: number;
    correct: number; related: number; wrong: number; missed: number; falsePush: number; ok: number };
  const results: Res[] = [];
  const positives = cached.filter((c) => c.expect !== null);
  const abstains = cached.filter((c) => c.expect === null);

  for (const floor of FLOORS) for (const pool of POOLS) for (const minAbs of MINABS)
  for (const highAbs of HIGHABS) for (const ratio of RATIOS) {
    let correct = 0, related = 0, wrong = 0, missed = 0, falsePush = 0;
    const decide = (c: Cached): { push: boolean; title: string } => {
      // pool = candidates with cosine >= floor, top `pool` by cosine, then ranked by rerank score.
      const inPool = c.cands.filter((x) => x.cosine >= floor)
        .sort((a, b) => b.cosine - a.cosine).slice(0, pool)
        .sort((a, b) => b.rerank - a.rerank);
      if (inPool.length < 2) return { push: false, title: '' }; // skillHint requires >=2 to rerank
      const idx = selectGoverningByMargin(inPool.map((x) => x.rerank), { minAbsolute: minAbs, highAbsolute: highAbs, marginRatio: ratio });
      return idx < 0 ? { push: false, title: '' } : { push: true, title: inPool[idx].title };
    };
    for (const c of positives) {
      const d = decide(c);
      if (!d.push) missed++;
      else if (d.title.includes(c.expect!)) correct++;
      else if (c.related.some((r) => d.title.includes(r))) related++;
      else wrong++;
    }
    for (const c of abstains) { if (decide(c).push) falsePush++; }
    results.push({ floor, pool, minAbs, highAbs, ratio, correct, related, wrong, missed, falsePush,
      ok: wrong === 0 && falsePush === 0 ? correct + related : -1 });
  }

  // Current prod config for comparison.
  const cur = results.find((r) => r.floor === 0.40 && r.pool === 12 && r.minAbs === 0.05 && r.highAbs === 0.3 && r.ratio === 2);
  console.log('\n=== CURRENT-ish (floor .40 pool 12 minAbs .05 high .3 ratio 2) ===');
  if (cur) console.log(JSON.stringify(cur));

  // Best = zero bad pushes, then max (correct+related), then prefer higher floor (less rerank cost),
  // then higher minAbs (safer), smaller pool.
  const clean = results.filter((r) => r.wrong === 0 && r.falsePush === 0)
    .sort((a, b) => (b.correct + b.related) - (a.correct + a.related)
      || (b.correct - a.correct) || (b.floor - a.floor) || (b.minAbs - a.minAbs) || (a.pool - b.pool));
  console.log(`\n=== TOP 8 zero-bad-push configs (of ${positives.length} positives + ${abstains.length} abstains) ===`);
  for (const r of clean.slice(0, 8)) console.log(JSON.stringify(r));
  console.log(`\nclean configs: ${clean.length}; best recall(correct+related)=${clean[0] ? clean[0].correct + clean[0].related : 0}/${positives.length}`);
}

run().catch((e) => { console.error('CALIB_FAIL', e?.message, e?.stack); process.exit(1); });
