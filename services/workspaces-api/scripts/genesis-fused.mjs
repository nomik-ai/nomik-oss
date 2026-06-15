// Context Genesis — FUSED builder. "Reuse the other one, but better." It REUSES the resolved-graph
// architecture another session built — graph-model.mjs (bi-temporal graph, multi-valued edge buckets,
// project()), graph-build.mjs (assemble→project), intent.mjs (thread direction/act/state + priority) —
// and supplies the two upgrades that build's OWN comments name as missing:
//   • "probabilistic ER and Leiden/Splink stay a noted upgrade"  → my Splink /resolve feeds resolved
//     sender clusters (all of a person's addresses as one entity) into their resolveEntity.
//   • intent.priority() ranks via an injected isHuman()           → my GLiNER kind authority IS that
//     isHuman, so an automated "Action Required" notification ranks below a human reach-in (the leak).
// I import their modules read-only and compose; I do not edit their files.
//
//   node --experimental-sqlite --env-file=.env --env-file=../runtime-api/.env scripts/genesis-fused.mjs

import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import os from 'node:os';
import { headersOf } from '../../../poc/context-genesis/gmail.mjs';
import { parseAddr, splitAddrs, domainOf } from '../../../poc/context-genesis/classify.mjs';
import { PERSONAL_PROVIDERS } from '../../../poc/context-genesis/dict.mjs';
import { buildGraph } from '../../../poc/context-genesis/graph-build.mjs';     // REUSE (theirs)
import { project } from '../../../poc/context-genesis/graph-model.mjs';        // REUSE (theirs)
import { classifyThreadIntents } from '../../../poc/context-genesis/intent.mjs'; // REUSE (theirs)
import { classifyKinds } from './genesis-engagement.mjs';                       // mine: GLiNER kind

const EXTRACTOR = process.env.EXTRACTOR_URL || 'http://127.0.0.1:8077';
const C = { dim: (s) => `\x1b[2m${s}\x1b[0m`, b: (s) => `\x1b[1m${s}\x1b[0m`, g: (s) => `\x1b[32m${s}\x1b[0m`, y: (s) => `\x1b[33m${s}\x1b[0m`, c: (s) => `\x1b[36m${s}\x1b[0m`, r: (s) => `\x1b[31m${s}\x1b[0m` };
const h = (t) => console.log(`\n${C.b(C.c('━━ ' + t + ' ' + '━'.repeat(Math.max(2, 52 - t.length))))}`);
const post = async (p, body) => { const r = await fetch(EXTRACTOR + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); if (!r.ok) throw new Error(`${p} ${r.status}`); return r.json(); };

async function main() {
  const home = os.homedir();
  const cache = new DatabaseSync(path.join(home, '.context-genesis', 'cache.db'));
  let account = '';
  try { account = new DatabaseSync(path.join(home, '.context-genesis', 'genesis.db')).prepare('SELECT account FROM sweep LIMIT 1').get()?.account || ''; } catch { /* ok */ }
  const owner = account.toLowerCase();
  const metas = cache.prepare('SELECT json FROM msg').all().map((r) => JSON.parse(r.json)); // cached full msgs = metas (have threadId/snippet/internalDate)

  // ── build the sender set (same as the sweep) ──
  const senders = new Map(); let myName = '';
  const get = (a) => { let s = senders.get(a.email); if (!s) { s = { email: a.email, domain: domainOf(a.email), name: a.name || '', inbound: 0, outbound: 0, bulk: false }; senders.set(a.email, s); } if (!s.name && a.name) s.name = a.name; return s; };
  for (const m of metas) {
    const H = headersOf(m); const from = parseAddr(H.from || ''); if (!from.email.includes('@')) continue;
    const bulk = !!(H['list-unsubscribe'] || H['list-id']);
    if (from.email === owner) { if (!myName && from.name) myName = from.name; for (const rr of splitAddrs((H.to || '') + ',' + (H.cc || ''))) if (rr.email !== owner) { const s = get(rr); s.outbound++; } continue; }
    const s = get(from); s.inbound++; if (bulk) s.bulk = true;
  }
  const ot = new Set([...(owner.split('@')[0] || '').toLowerCase().split(/[._\-0-9]+/), ...myName.toLowerCase().split(/\s+/)].filter((t) => t.length > 2));
  const isOwner = (s) => s.email === owner || (s.name || '').toLowerCase().split(/\s+/).filter((t) => ot.has(t)).length >= 2;
  const kept = [...senders.values()].filter((s) => (s.inbound >= 1 || s.outbound >= 2) && !isOwner(s));

  // ── MY UPGRADE 1: GLiNER kind → the isHuman() the other build's priority ranking consumes ──
  process.stderr.write(C.dim('  GLiNER kind + Splink resolve…\n'));
  const kindByEmail = await classifyKinds(kept.map((s, i) => ({ id: String(i), name: s.name, email: s.email })));
  // close the isHuman COVERAGE GAP: classify the thread COUNTERPARTS too, not just top senders — a
  // teacher/landlord on a school/org domain is a person (GLiNER reads the name signal), and would
  // otherwise fall back to the crude domain check and be mis-tagged automated.
  const byThread = new Map();
  for (const m of metas) { const H = headersOf(m); if (H['list-unsubscribe'] || H['list-id']) continue; const f = parseAddr(H.from || ''); if (!f.email) continue; const tid = m.threadId; if (!tid) continue; (byThread.get(tid) || byThread.set(tid, []).get(tid)).push({ email: f.email, name: f.name, when: Number(m.internalDate || 0) }); }
  const cps = new Map();
  for (const ms of byThread.values()) { ms.sort((a, b) => a.when - b.when); const cp = [...ms].reverse().find((x) => x.email !== owner); if (cp && !(cp.email in kindByEmail)) cps.set(cp.email, cp.name || ''); }
  if (cps.size) { Object.assign(kindByEmail, await classifyKinds([...cps].map(([email, name], i) => ({ id: 'cp' + i, name, email })))); process.stderr.write(C.dim(`  classified ${cps.size} extra thread counterparts\n`)); }
  const isHuman = (email) => { const k = kindByEmail[String(email).toLowerCase()]; return k ? k === 'person' : PERSONAL_PROVIDERS.has(domainOf(String(email).toLowerCase())); };

  // ── MY UPGRADE 2: Splink probabilistic resolution → one entity per person across addresses ──
  const records = kept.map((s, i) => ({ id: String(i), name: s.name, email: s.email, kind: kindByEmail[s.email] || (PERSONAL_PROVIDERS.has(s.domain) ? 'person' : 'org') }));
  const res = await post('/resolve', { records });
  const vol = new Map();
  const resolvedSenders = res.clusters.map((cl) => {
    const ms = cl.map((i) => kept[Number(i)]);
    const rep = [...ms].sort((a, b) => (b.inbound + b.outbound) - (a.inbound + a.outbound)).find((m) => m.name) || ms[0];
    const kind = kindByEmail[rep.email] || (PERSONAL_PROVIDERS.has(rep.domain) ? 'person' : 'org');
    const inbound = ms.reduce((n, m) => n + m.inbound, 0); const outbound = ms.reduce((n, m) => n + m.outbound, 0);
    for (const m of ms) vol.set(m.email, inbound + outbound);
    return { email: rep.email, emails: ms.map((m) => m.email), name: rep.name, domain: rep.domain, role: kind === 'person' ? 'person' : 'org', badges: {}, inbound, outbound, bucket: PERSONAL_PROVIDERS.has(rep.domain) ? 'personal' : 'business', deadEnd: false, noise: false };
  });
  const salienceOf = (email) => Math.min(1, (vol.get(String(email).toLowerCase()) || 0) / 40);

  // ── REUSE their intent.mjs — with MY isHuman + salience → priority that demotes automated notices ──
  process.stderr.write(C.dim('  thread intents (reused intent.mjs + my isHuman)…\n'));
  const threadIntents = await classifyThreadIntents({ metas, myEmail: owner, now: Date.now(), max: 24, isHuman, salienceOf });

  // ── REUSE their buildGraph + project — fed by Splink-resolved senders + intents ──
  const g = buildGraph({ owner: { email: owner, name: myName }, senders: resolvedSenders, threadIntents, deepen: {}, companies: [], investigation: { facts: [], findings: [] }, identity: {}, groups: [], documents: {} });
  const p = project(g);

  // ── REPORT ──
  console.log(C.dim(`\n  mailbox: ${account}  ·  ${metas.length} cached msgs  ·  ${kept.length} senders → ${resolvedSenders.length} Splink entities`));
  console.log(C.dim(`  reusing: graph-model · graph-build · intent  +  my GLiNER isHuman · Splink resolution`));

  h('⏳ WHAT NEEDS YOU  (their intent ranking · my GLiNER isHuman)');
  const top = threadIntents.filter((t) => t.waitingOn === 'you' || t.act === 'issue' || t.state === 'blocked').slice(0, 12);
  for (const t of top) {
    const tag = t.fromHuman ? C.g('●human') : C.dim('○auto ');
    console.log(`  ${tag} ${C.dim('p' + String(t.priority).padStart(4))} ${C.b((t.counterpartName || t.counterpartEmail || '?').slice(0, 20).padEnd(20))} ${C.y((t.act || '?').padEnd(10))} ${String(t.subject || '').slice(0, 40)}`);
  }
  const demoted = threadIntents.filter((t) => !t.fromHuman && (t.act === 'request' || t.act === 'issue'));
  if (demoted.length) console.log(C.dim(`\n  ↓ ${demoted.length} automated "request/issue" notices demoted below humans (the leak, fixed): ${demoted.slice(0, 4).map((t) => t.counterpartName || t.counterpartEmail).join(', ')}`));

  h('🕸 ENTITIES  (Splink-resolved → their graph · salience-ranked)');
  for (const person of p.people.slice(0, 10)) console.log(`  ${C.b((person.name || '?').slice(0, 26).padEnd(26))} ${C.dim('salience ' + (person.score || 0).toFixed(2))} ${person.role ? C.y(person.role) : ''}`);
  console.log(C.dim(`\n  graph: ${p.counts.entities} entities · ${p.counts.edges} edges · ${p.counts.openLoops} open loops · character: ${p.character}`));
  console.log('');
}

main().catch((e) => { console.error(C.r('\nFATAL: ' + (e?.stack || e))); process.exit(1); });
