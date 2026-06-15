// Context Genesis — Tier-2 ML: real transformer embeddings (nomic-embed-text, 768d via
// Ollama) → EMERGENT topic clustering (BERTopic-style: embed → spherical k-means →
// c-TF-IDF keywords → optional LLM label), NOT a hand-written category list. The areas
// the user sees are discovered from THEIR mailbox. Outliers + bulk = noise. Spec §4.5.
//
// The only semantic "static" strings left are the two product buckets (Business / Personal)
// — a deliberate axis — surfaced to the UI so they're visible. Everything else emerges.

import { chat } from '../../../poc/context-genesis/llm.mjs';

const EMBED_URL = process.env.OLLAMA_EMBED_URL || 'http://localhost:11434/api/embed';
const EMBED_MODEL = process.env.OLLAMA_EMBED_MODEL || 'bge-m3'; // multilingual (EN+FR+100 langs)

// The two product buckets — the ONLY semantic anchors. Exposed to the UI (`bucketDefs`).
export const BUCKET_DEFS = [
  { bucket: 'business', text: 'professional work — clients, invoices, projects, colleagues, vendors, business' },
  { bucket: 'personal', text: 'personal life — family, friends, home, health, travel, shopping, school' },
];
const NOISE_DEF = 'automated no-reply notification, bulk marketing newsletter, promotional spam, social media digest';

export async function embed(texts, { batch = 64 } = {}) {
  const out = [];
  for (let i = 0; i < texts.length; i += batch) {
    const res = await fetch(EMBED_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: EMBED_MODEL, input: texts.slice(i, i + batch) }), signal: AbortSignal.timeout(20000) });
    if (!res.ok) throw new Error(`embed HTTP ${res.status}`);
    const j = await res.json();
    if (!j.embeddings) throw new Error('embed: no vectors');
    out.push(...j.embeddings);
  }
  return out;
}
const norm = (v) => { let n = 0; for (const x of v) n += x * x; n = Math.sqrt(n) || 1; return v.map((x) => x / n); };
const dot = (a, b) => { let d = 0; for (let i = 0; i < a.length; i++) d += a[i] * b[i]; return d; };

// Spherical k-means on L2-normalised vectors (cosine). Deterministic seeding (spread
// indices) so runs are reproducible — no Math.random.
function sphericalKMeans(V, k, iters = 14) {
  const n = V.length, dim = V[0].length;
  const centroids = [];
  for (let c = 0; c < k; c++) centroids.push(V[Math.floor((c + 0.5) / k * n)].slice());
  const assign = new Array(n).fill(0);
  for (let it = 0; it < iters; it++) {
    let moved = false;
    for (let i = 0; i < n; i++) { let best = -2, bi = 0; for (let c = 0; c < k; c++) { const d = dot(V[i], centroids[c]); if (d > best) { best = d; bi = c; } } if (assign[i] !== bi) { assign[i] = bi; moved = true; } }
    const sum = Array.from({ length: k }, () => new Float64Array(dim)), cnt = new Array(k).fill(0);
    for (let i = 0; i < n; i++) { const c = assign[i]; cnt[c]++; const v = V[i], s = sum[c]; for (let d = 0; d < dim; d++) s[d] += v[d]; }
    for (let c = 0; c < k; c++) { if (!cnt[c]) continue; let nr = 0; for (let d = 0; d < dim; d++) nr += sum[c][d] * sum[c][d]; nr = Math.sqrt(nr) || 1; for (let d = 0; d < dim; d++) centroids[c][d] = sum[c][d] / nr; }
    if (!moved && it > 1) break;
  }
  return { assign, centroids };
}

const STOP = new Set(('re fwd the your you for and a to of is on in with at from this that new please thank hi hello team via your account email message notification update reply de la le les un une des et votre vous pour est sur avec par ne pas plus what').split(' '));
function tokens(s) { return (s || '').toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter((w) => w.length > 2 && !STOP.has(w) && !/^\d+$/.test(w)); }

// c-TF-IDF: terms distinctive to a cluster vs the whole corpus (BERTopic's labeller).
function topKeywords(clusterDocs, k = 6) {
  const tf = clusterDocs.map((docs) => { const m = {}; for (const d of docs) for (const t of tokens(d)) m[t] = (m[t] || 0) + 1; return m; });
  const gf = {}; for (const m of tf) for (const [t, f] of Object.entries(m)) gf[t] = (gf[t] || 0) + f;
  const C = clusterDocs.length;
  return tf.map((m) => Object.entries(m).map(([t, f]) => [t, f * Math.log(1 + C / (gf[t] || 1))]).sort((a, b) => b[1] - a[1]).slice(0, k).map((x) => x[0]));
}

// LLM REASONS the binary bucket for an emergent cluster — multilingual, no keyword lists,
// and a simple enough task to be reliable on a small model. This is where "school" (juin,
// semaine, journée) is reasoned to personal and "facturation/qonto" to business, in any
// language. The cluster LABEL stays c-TF-IDF (real, multilingual). Returns 'business'|'personal'.
// LLM cleans the c-TF-IDF keywords (English OR French) into a short real label. A simple,
// reliable task for a small multilingual model — e.g. "facture · solde · compte" → "finance".
async function llmLabel(keywords, samples) {
  try {
    const prompt = 'Give a clean 1-3 word lowercase English category label for an email cluster. '
      + `Keywords (English or French): ${keywords.join(', ')}. Samples: ${samples.slice(0, 3).map((s) => s.slice(0, 50)).join(' | ')}. Reply ONLY the label.`;
    const out = (await chat(prompt, { timeout: 15000 })).trim().toLowerCase().split('\n')[0].replace(/["'.]/g, '').trim().slice(0, 28);
    return out || null;
  } catch { return null; }
}

// Embed senders, discover emergent topics by clustering, label them, assign each topic a
// bucket, flag noise/outliers, and detect tight entity merges. Returns enriched senders +
// the discovered `topics` + merge `clusters` + the bucket definitions (for UI transparency).
export async function refineSenders(senders, opts = {}) {
  if (senders.length < 4) return { senders, clusters: [], topics: [], bucketDefs: BUCKET_DEFS, ml: false };
  // Profile text classifies on CONTENT: FULL BODY for the human senders (read by the
  // prioritized body pass), snippet preview for the rest. Never header-only.
  const content = (s) => ((s.bodies && s.bodies.length ? s.bodies : (s.snippets || [])).slice(0, 4).join(' '));
  const texts = senders.map((s) => `${s.name} ${s.domain} ${(s.subjects || []).slice(0, 8).join('. ')} ${content(s)}`.slice(0, 1600));
  let V; try { V = (await embed(texts)).map(norm); } catch (e) { return { senders, clusters: [], topics: [], bucketDefs: BUCKET_DEFS, ml: false, error: String(e?.message || e) }; }
  const n = V.length;
  const k = Math.max(4, Math.min(14, Math.round(Math.sqrt(n))));
  const { assign, centroids } = sphericalKMeans(V, k);

  // c-TF-IDF keywords per emergent cluster, then the LLM reasons label + bucket (parallel).
  const idxByC = Array.from({ length: k }, () => []); assign.forEach((a, i) => idxByC[a].push(i));
  const docsByC = idxByC.map((idxs) => idxs.map((i) => `${senders[i].name} ${(senders[i].subjects || []).join(' ')} ${content(senders[i])}`));
  const kw = topKeywords(docsByC);
  // LABEL = LLM-cleaned multilingual label (falls back to c-TF-IDF keywords). BUCKET =
  // per-sender structural fact; the topic's bucket here is its members' majority (display).
  const llmL = await Promise.all(idxByC.map((idxs, c) => idxs.length ? llmLabel(kw[c], docsByC[c]) : Promise.resolve(null)));
  const topics = [];
  for (let c = 0; c < k; c++) {
    const idxs = idxByC[c]; if (!idxs.length) { topics.push(null); continue; }
    const biz = idxs.filter((i) => senders[i].bucket === 'business').length;
    topics.push({ id: c, label: llmL[c] || kw[c].slice(0, 2).join(' · ') || ('topic ' + (c + 1)), keywords: kw[c], bucket: biz >= idxs.length / 2 ? 'business' : 'personal', count: idxs.length });
  }

  // per sender: bucket + area from its (LLM-reasoned) topic; noise stays STRUCTURAL
  // (header-based bulk + never-replied) — reliable + language-agnostic, no LLM over-flagging.
  const refined = senders.map((s, i) => {
    const t = topics[assign[i]];
    // BUCKET stays PER-SENDER (structural fact: a human on a personal provider → personal;
    // org/SaaS → business) so a personal contact isn't swallowed by a business-majority
    // cluster. The emergent topic supplies the AREA only. (Topic-level LLM bucket, when
    // enabled, refines the topics panel, not the per-person bucket.)
    return { ...s, mlBucket: s.bucket, mlArea: t ? t.label : 'other', topicId: assign[i], mlScore: +dot(V[i], centroids[assign[i]]).toFixed(3), deadEnd: !!s.noise };
  });

  // tight entity merges (near-duplicate senders) — high cosine
  const mergeT = opts.mergeThreshold ?? 0.88; const parent = [...Array(n).keys()];
  const find = (x) => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
  for (let a = 0; a < n; a++) for (let b = a + 1; b < n; b++) if (dot(V[a], V[b]) > mergeT) { const ra = find(a), rb = find(b); if (ra !== rb) parent[rb] = ra; }
  const groups = {}; for (let i = 0; i < n; i++) (groups[find(i)] ||= []).push(i);
  const clusters = Object.values(groups).filter((g) => g.length > 1).map((g) => ({ members: g.map((i) => senders[i].email), names: g.map((i) => senders[i].name || senders[i].email), size: g.length })).sort((a, b) => b.size - a.size);
  const cof = {}; clusters.forEach((c, ci) => c.members.forEach((e) => { cof[e] = 'c' + ci; }));
  refined.forEach((s) => { if (cof[s.email]) s.clusterId = cof[s.email]; });

  return { senders: refined, clusters, topics: topics.filter(Boolean).sort((a, b) => b.count - a.count), bucketDefs: BUCKET_DEFS, vectors: V, ml: true };
}
