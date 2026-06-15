// Eval env preamble — MUST be the first import in runRetrievalEval.ts.
//
// `environment.ts` resolves the per-space SIM_FLOOR at MODULE LOAD (and `KNOWLEDGE_SIM_FLOOR_1024`
// auto-defaults to the calibrated 0.62 only when `KNOWLEDGE_EMBEDDER=bge-m3`). A static import in the
// runner (`composeItemText` → EmbeddingService → environment) loads that module before `main()` runs,
// so setting the env inside `main()` is too late. This preamble runs at import time — before any of
// that — so the vector floor reflects PRODUCTION.
//
// Why: a `replay` run IS the bge-m3 cutover-gate path. Without the floor the vector leg returns top-k
// regardless of cosine, so abstention/precision read BETTER than production (abstention 0/2 vs the
// real 1/2). Defaulting the embedder to bge-m3 here makes the informational abstention number honest.
// Harmless for non-1024 fixtures (the 1024 floor only gates 1024-d vectors). Operator env always wins.

if ((process.env.EVAL_EMBED || '') === 'replay' && !process.env.KNOWLEDGE_EMBEDDER) {
  process.env.KNOWLEDGE_EMBEDDER = 'bge-m3';
}
