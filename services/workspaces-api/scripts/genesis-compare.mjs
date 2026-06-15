// Context Genesis — v1 vs v2 COMPARISON, over the SAME real cached mailbox (no Gmail calls).
// v1 = the shipped POC: regex `readBody` + name-equality `mergeEntities`.
// v2 = the SOTA front-end: talon (clean+signature) · GLiNER (typed entities) · Splink (probabilistic ER),
//      served by the Python extractor at :8077. This harness is the Node orchestrator calling it.
//
//   node --experimental-sqlite scripts/genesis-compare.mjs            # full report
//   (the extractor must be up: poc/context-genesis/extractor/.venv/bin/uvicorn app:app --port 8077)

import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import os from 'node:os';
import { headersOf, readBody } from '../../../poc/context-genesis/gmail.mjs';
import { parseAddr, splitAddrs, domainOf } from '../../../poc/context-genesis/classify.mjs';
import { PERSONAL_PROVIDERS } from '../../../poc/context-genesis/dict.mjs';

const EXTRACTOR = process.env.EXTRACTOR_URL || 'http://127.0.0.1:8077';
const C = { dim: (s) => `\x1b[2m${s}\x1b[0m`, b: (s) => `\x1b[1m${s}\x1b[0m`, g: (s) => `\x1b[32m${s}\x1b[0m`, y: (s) => `\x1b[33m${s}\x1b[0m`, c: (s) => `\x1b[36m${s}\x1b[0m`, r: (s) => `\x1b[31m${s}\x1b[0m` };
const h = (t) => console.log(`\n${C.b(C.c('── ' + t + ' ' + '─'.repeat(Math.max(2, 58 - t.length))))}`);

const post = async (p, body) => {
  const r = await fetch(EXTRACTOR + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`${p} → ${r.status} ${(await r.text()).slice(0, 120)}`);
  return r.json();
};

async function waitHealth() {
  for (let i = 0; i < 90; i++) {
    try { const r = await fetch(EXTRACTOR + '/health'); if (r.ok) return (await r.json()); } catch { /* booting */ }
    if (i === 0) process.stderr.write(C.dim('  waiting for extractor (GLiNER load)…\n'));
    await new Promise((res) => setTimeout(res, 2000));
  }
  throw new Error('extractor /health never came up on ' + EXTRACTOR);
}

// ── raw text body (newlines preserved — talon needs line structure) ──
function rawBody(m) {
  const plain = []; const html = [];
  const walk = (p) => { if (!p) return; if (p.body?.data) (p.mimeType === 'text/plain' ? plain : html).push(Buffer.from(p.body.data, 'base64').toString('utf8')); (p.parts || []).forEach(walk); };
  walk(m.payload);
  return { text: plain.join('\n'), html: html.join('\n') };
}

// ── v1 resolution: a faithful port of genesis-engine.mjs `mergeEntities` keying ──
const ROLE_LOCAL = ['noreply', 'no-reply', 'no_reply', 'donotreply', 'do-not-reply', 'notifications', 'notification', 'team', 'billing', 'support', 'hello', 'info', 'contact', 'admin', 'mailer', 'mailer-daemon', 'news', 'newsletter', 'account', 'accounts', 'help', 'service', 'sales', 'marketing', 'bonjour'];
function v1Key(s) {
  const nm = (s.name || '').toLowerCase().replace(/\(via[^)]*\)/g, '').replace(/\s+/g, ' ').trim();
  const root = (s.domain || '').split('.').slice(-2).join('.');
  const brand = root.split('.')[0];
  const pp = PERSONAL_PROVIDERS.has(s.domain);
  const local = (s.email.split('@')[0] || '').toLowerCase();
  const roleAddr = ROLE_LOCAL.some((rl) => local === rl || local.startsWith(rl));
  const nameIsBrand = brand.length > 2 && nm.replace(/\s+/g, '').includes(brand);
  const looksPerson = nm.split(' ').length >= 2 && nm.split(' ').length <= 4 && !s.bulk && !roleAddr && !nameIsBrand;
  return (pp || looksPerson) ? (nm.length > 2 ? 'p:' + nm : 'e:' + s.email) : 'd:' + root;
}

// entity KIND for v2's type-aware resolver (Node's classifier is the authority; the engine
// will own this — here we compute the same structural signals: personal-provider / role-addr /
// human-name / first.last@corp). Orgs resolve by domain, people by Splink — never crossed.
function kindOf(s) {
  const local = (s.email.split('@')[0] || '').toLowerCase();
  const root = (s.domain || '').split('.').slice(-2).join('.');
  const brand = root.split('.')[0];
  const nm = (s.name || '').toLowerCase();
  if (PERSONAL_PROVIDERS.has(s.domain)) return 'person';
  if (ROLE_LOCAL.some((rl) => local === rl || local.startsWith(rl))) return 'org';
  const nameIsBrand = brand.length > 2 && nm.replace(/\s+/g, '').includes(brand);
  if (nm.split(/\s+/).filter(Boolean).length >= 2 && !nameIsBrand) return 'person';
  if (/^[a-z]+[._][a-z]+$/.test(local)) return 'person';
  return 'org';
}

async function main() {
  const home = os.homedir();
  const cache = new DatabaseSync(path.join(home, '.context-genesis', 'cache.db'));
  let account = '';
  try { account = new DatabaseSync(path.join(home, '.context-genesis', 'genesis.db')).prepare('SELECT account FROM sweep LIMIT 1').get()?.account || ''; } catch { /* ok */ }
  const owner = account.toLowerCase();
  const msgs = cache.prepare('SELECT json FROM msg').all().map((r) => JSON.parse(r.json));

  const health = await waitHealth();
  console.log(C.dim(`\n  extractor: ${EXTRACTOR}  ·  GLiNER: ${health.gliner}`));
  console.log(C.dim(`  mailbox: ${account || '(unknown)'}  ·  cached messages: ${msgs.length}`));

  // ── build the v1 sender set (distinct emails) exactly as the engine does ──
  const senders = new Map(); let myName = '';
  const get = (a) => { let s = senders.get(a.email); if (!s) { s = { email: a.email, domain: domainOf(a.email), name: a.name || '', inbound: 0, outbound: 0, bulk: false }; senders.set(a.email, s); } if (!s.name && a.name) s.name = a.name; return s; };
  for (const m of msgs) {
    const H = headersOf(m);
    const from = parseAddr(H.from || ''); if (!from.email.includes('@')) continue;
    const bulk = !!(H['list-unsubscribe'] || H['list-id']);
    if (from.email === owner) { if (!myName && from.name) myName = from.name; for (const rr of splitAddrs((H.to || '') + ',' + (H.cc || ''))) { if (rr.email !== owner) { const s = get(rr); s.outbound++; } } continue; }
    const s = get(from); s.inbound++; if (bulk) s.bulk = true;
  }
  const ot = new Set([...(owner.split('@')[0] || '').toLowerCase().split(/[._\-0-9]+/), ...myName.toLowerCase().split(/\s+/)].filter((t) => t.length > 2));
  const isOwner = (s) => s.email === owner || (s.name || '').toLowerCase().split(/\s+/).filter((t) => ot.has(t)).length >= 2;
  const kept = [...senders.values()].filter((s) => (s.inbound >= 1 || s.outbound >= 2) && !isOwner(s));

  // ── RESOLUTION: v1 name-equality vs v2 Splink hybrid (same input) ──
  const v1 = new Map();
  kept.forEach((s, i) => { const k = v1Key(s); (v1.get(k) || v1.set(k, []).get(k)).push(i); });
  const v1clusters = [...v1.values()];

  // KIND authority = the MODEL (GLiNER), not the _infer_kind regex — fixes ant.wilson (person)
  // vs medical.imaging (org/service). Falls back to the structural kindOf if the call fails.
  let modelKinds = {};
  try { modelKinds = (await post('/classify_kind', { records: kept.map((s, i) => ({ id: String(i), name: s.name, email: s.email, sample: (s.subjects || s.snippets || [])[0] || '' })) })).kinds || {}; } catch { /* fall back below */ }
  const records = kept.map((s, i) => ({ id: String(i), name: s.name, email: s.email, kind: modelKinds[String(i)] || kindOf(s) }));
  const kindSrc = Object.keys(modelKinds).length ? C.g('GLiNER model') : C.y('regex fallback');
  const v2 = await post('/resolve', { records });
  const v2clusters = v2.clusters.map((c) => c.map(Number));

  const lbl = (i) => `${kept[i].name || '∅'} <${kept[i].email}>`;
  const groupKeyOf = (clusters) => { const m = new Map(); clusters.forEach((c, gi) => c.forEach((i) => m.set(i, gi))); return m; };
  const v1g = groupKeyOf(v1clusters); const v2g = groupKeyOf(v2clusters);

  h(`RESOLUTION  (${kept.length} distinct senders → entities)`);
  console.log(`  v1  name-equality merge : ${C.y(v1clusters.length)} entities`);
  console.log(`  v2  type-aware ER       : ${C.g(v2clusters.length)} entities   ${C.dim(`(${v2.kinds?.person || 0} people via Splink+email · ${v2.kinds?.org || 0} orgs via domain · kind=`)}${kindSrc}${C.dim(')')}`);

  // v2 MERGED what v1 SPLIT → variant catches (one v2 cluster spans ≥2 v1 clusters)
  const variantCatches = v2clusters.filter((c) => c.length > 1 && new Set(c.map((i) => v1g.get(i))).size > 1);
  h('v2 MERGED what v1 left SPLIT  (name-variant / cross-address — v1 misses these)');
  if (!variantCatches.length) console.log(C.dim('  (none in this cache)'));
  for (const c of variantCatches.slice(0, 12)) console.log('  ' + C.g('⊕ ') + c.map(lbl).join(C.dim('  =  ')));

  // v1 MERGED what v2 SPLIT → namesake fixes (one v1 cluster spans ≥2 v2 clusters)
  const namesakeFixes = v1clusters.filter((c) => c.length > 1 && new Set(c.map((i) => v2g.get(i))).size > 1);
  h('v1 OVER-MERGED, v2 kept SEPARATE  (namesakes / different people, same name)');
  if (!namesakeFixes.length) console.log(C.dim('  (none in this cache)'));
  for (const c of namesakeFixes.slice(0, 12)) {
    console.log('  ' + C.r('✗ v1 fused: ') + c.map(lbl).join(C.dim('  +  ')));
    const sub = new Map(); c.forEach((i) => { const g = v2g.get(i); (sub.get(g) || sub.set(g, []).get(g)).push(i); });
    [...sub.values()].forEach((s) => console.log('      ' + C.g('→ v2: ') + s.map(lbl).join(', ')));
  }

  // a few Splink probabilistic pairs (the SOTA fuzzy matches)
  const splinkPairs = (v2.pairs || []).filter((p) => p.rule === 'splink');
  if (splinkPairs.length) {
    h('Splink probabilistic matches  (fuzzy — beyond exact email)');
    for (const p of splinkPairs.slice(0, 10)) console.log(`  ${C.c('p=' + p.p)}  ${p.name_a} <${p.email_a}>  ${C.dim('≈')}  ${p.name_b} <${p.email_b}>`);
  }

  // ── CLEANING + ENTITIES: pick messages with real quoted replies ──
  const cands = msgs.map((m) => ({ m, ...rawBody(m) }))
    .filter((x) => x.text && x.text.length > 600 && /(^|\n)\s*>|wrote:|a écrit|-----Original|De\s*:/i.test(x.text))
    .sort((a, b) => b.text.length - a.text.length).slice(0, 4);

  h('CLEANING  (v1 readBody vs v2 talon — quoted-reply + signature removal)');
  for (const { m, text } of cands) {
    const H = headersOf(m);
    const v1clean = readBody(m);
    const cl = await post('/clean', { text });
    const from = (H.from || '').slice(0, 46);
    console.log(`\n  ${C.b(from)}  ${C.dim(String(H.subject || '').slice(0, 40))}`);
    console.log(`    v1 readBody : ${C.y(v1clean.length + ' chars')}  ${C.dim('(keeps the whole quoted thread + signature)')}`);
    console.log(`    v2 talon    : ${C.g(cl.reply_chars + ' chars')}  ${C.dim('reply only — stripped ' + cl.removed_chars + ' chars of quotes/sig')}`);
    if (cl.signature) console.log(`    ${C.c('signature')}  : ${C.dim(cl.signature.replace(/\n/g, ' ⏎ ').slice(0, 150))}`);
  }

  h('ENTITIES  (v2 GLiNER typed extraction — v1 produces NONE)');
  for (const { m, text } of cands.slice(0, 3)) {
    const H = headersOf(m);
    const cl = await post('/clean', { text });
    const ex = await post('/extract', { text: cl.reply || text });
    const ents = ex.entities.filter((e) => e.score >= 0.5).slice(0, 10);
    console.log(`\n  ${C.b((H.from || '').slice(0, 46))}`);
    if (!ents.length) { console.log(C.dim('    (no entities ≥0.5)')); continue; }
    for (const e of ents) console.log(`    ${C.g(e.label.padEnd(16))} ${C.b(e.text.slice(0, 48))} ${C.dim('· ' + e.score)}`);
  }

  console.log('');
}

main().catch((e) => { console.error(C.r('\nFATAL: ' + (e?.stack || e))); process.exit(1); });
