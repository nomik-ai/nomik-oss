// Context Genesis — UNIFIED identity-graph builder (the capstone). One graph.db that fuses every
// layer v2 produced, all sharing node keys:
//   1. ENTITIES   — type-aware resolution (Splink + GLiNER kind) over the senders → person/org nodes
//   2. ENGAGEMENTS+RELATIONS — DeepSeek thread reasoning → state + relation edges, endpoints linked
//      to the SAME entity nodes (by normalized name)
//   3. BACK-FILL  — any relation-derived node still missing a kind → one GLiNER pass
//   4. TEMPORAL   — bi-temporal supersession: when a single-valued fact (current home/employer)
//      changes, the old edge is CLOSED and the new becomes current — data-driven, no fixed values.
//
//   node --experimental-sqlite --env-file=.env --env-file=../runtime-api/.env scripts/genesis-graph.mjs

import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import os from 'node:os';
import { headersOf, pLimit } from '../../../poc/context-genesis/gmail.mjs';
import { parseAddr, splitAddrs, domainOf } from '../../../poc/context-genesis/classify.mjs';
import { PERSONAL_PROVIDERS } from '../../../poc/context-genesis/dict.mjs';
import { openGraph, upsertNode, addRelation, upsertEngagement, graphStats, topEntities, waitingOnYou, relationsOf, nodesMissingKind, setNodeKind, norm } from '../../../poc/context-genesis/graphstore.mjs';
import { threadMessages, structural, reason, classifyKinds } from './genesis-engagement.mjs';

const EXTRACTOR = process.env.EXTRACTOR_URL || 'http://127.0.0.1:8077';
const THREADS = Number(process.env.GENESIS_MAX_THREADS || 18);
const C = { dim: (s) => `\x1b[2m${s}\x1b[0m`, b: (s) => `\x1b[1m${s}\x1b[0m`, g: (s) => `\x1b[32m${s}\x1b[0m`, y: (s) => `\x1b[33m${s}\x1b[0m`, c: (s) => `\x1b[36m${s}\x1b[0m`, r: (s) => `\x1b[31m${s}\x1b[0m`, m: (s) => `\x1b[35m${s}\x1b[0m` };
const h = (t) => console.log(`\n${C.b(C.c('━━ ' + t + ' ' + '━'.repeat(Math.max(2, 54 - t.length))))}`);
const post = async (p, body) => { const r = await fetch(EXTRACTOR + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); if (!r.ok) throw new Error(`${p} ${r.status}`); return r.json(); };

async function main() {
  const home = os.homedir();
  const cache = new DatabaseSync(path.join(home, '.context-genesis', 'cache.db'));
  let account = '';
  try { account = new DatabaseSync(path.join(home, '.context-genesis', 'genesis.db')).prepare('SELECT account FROM sweep LIMIT 1').get()?.account || ''; } catch { /* ok */ }
  const owner = account.toLowerCase();
  const msgs = cache.prepare('SELECT json FROM msg').all().map((r) => JSON.parse(r.json));
  const threadRows = cache.prepare('SELECT json FROM thread').all().map((r) => JSON.parse(r.json));

  const g = openGraph(path.join(home, '.context-genesis', 'graph.db'));
  // start clean so the unified counts are unambiguous
  for (const t of ['edge', 'engagement', 'node']) g.exec(`DELETE FROM ${t}`);

  // ── 1. ENTITIES: build senders → type-aware resolve → persist nodes ──
  const senders = new Map(); let myName = '';
  const get = (a) => { let s = senders.get(a.email); if (!s) { s = { email: a.email, domain: domainOf(a.email), name: a.name || '', inbound: 0, outbound: 0, bulk: false }; senders.set(a.email, s); } if (!s.name && a.name) s.name = a.name; return s; };
  for (const mm of msgs) {
    const H = headersOf(mm); const from = parseAddr(H.from || ''); if (!from.email.includes('@')) continue;
    const bulk = !!(H['list-unsubscribe'] || H['list-id']);
    if (from.email === owner) { if (!myName && from.name) myName = from.name; for (const rr of splitAddrs((H.to || '') + ',' + (H.cc || ''))) if (rr.email !== owner) { const s = get(rr); s.outbound++; } continue; }
    const s = get(from); s.inbound++; if (bulk) s.bulk = true;
  }
  const ot = new Set([...(owner.split('@')[0] || '').toLowerCase().split(/[._\-0-9]+/), ...myName.toLowerCase().split(/\s+/)].filter((t) => t.length > 2));
  const isOwner = (s) => s.email === owner || (s.name || '').toLowerCase().split(/\s+/).filter((t) => ot.has(t)).length >= 2;
  const kept = [...senders.values()].filter((s) => (s.inbound >= 1 || s.outbound >= 2) && !isOwner(s));

  process.stderr.write(C.dim(`  classifying + resolving ${kept.length} senders…\n`));
  const kindByEmail = await classifyKinds(kept.map((s, i) => ({ id: String(i), name: s.name, email: s.email, sample: (s.subjects || [])[0] || '' })));
  const records = kept.map((s, i) => ({ id: String(i), name: s.name, email: s.email, kind: kindByEmail[s.email] || (PERSONAL_PROVIDERS.has(s.domain) ? 'person' : 'org') }));
  const res = await post('/resolve', { records });

  // persist one node per resolved cluster; map every member email → that node's key
  const emailToKey = new Map(); let entityCount = 0;
  for (const cl of res.clusters) {
    const members = cl.map((i) => kept[Number(i)]);
    const rep = [...members].sort((a, b) => (b.inbound + b.outbound) - (a.inbound + a.outbound)).find((m) => m.name) || members[0];
    const kind = kindByEmail[rep.email] || (PERSONAL_PROVIDERS.has(rep.domain) ? 'person' : 'org');
    const key = 'e:' + norm(rep.name || rep.email);
    upsertNode(g, { key, kind, name: rep.name || rep.email, email: rep.email, data: { emails: members.map((m) => m.email), msgs: members.reduce((n, m) => n + m.inbound + m.outbound, 0) } });
    for (const m of members) emailToKey.set(m.email, key);
    entityCount++;
  }
  // owner node
  upsertNode(g, { key: 'e:' + norm(myName || owner), kind: 'person', name: myName || owner, email: owner });
  console.log(C.dim(`  resolved ${kept.length} senders → ${entityCount} entities`));

  // ── 2. ENGAGEMENTS + RELATIONS: reason the active human threads ──
  let ownerName = myName;
  const threads = threadRows.map((th) => ({ threadId: th.id, msgs: threadMessages(th) }))
    .filter((t) => t.msgs.length && t.threadId)
    .map((t) => { for (const m of t.msgs) if (m.email === owner && m.from && !ownerName) ownerName = m.from; return { ...t, st: structural(t.msgs, owner) }; })
    .filter((t) => t.msgs.some((m) => m.email !== owner && !m.bulk))
    .sort((a, b) => b.msgs[b.msgs.length - 1].date - a.msgs[a.msgs.length - 1].date)
    .slice(0, THREADS);

  process.stderr.write(C.dim(`  reasoning ${threads.length} threads…\n`));
  let rel = 0;
  for (const t of threads) {
    const e = await reason(t.msgs, t.st, owner, ownerName);
    const cpKind = kindByEmail[t.st.counterpartyEmail] || (/@(gmail|googlemail|icloud|me|hotmail|outlook|live|yahoo|free\.fr|orange\.fr|proton)/.test(t.st.counterpartyEmail) ? 'person' : 'org');
    upsertEngagement(g, { threadId: t.threadId, matter: t.st.matter, direction: e.direction, state: e.state, nextOwner: e.next, urgency: e.urgency, valence: e.valence, ask: e.ask, counterparty: t.st.counterparty, counterpartyKind: cpKind, participants: t.st.others, lastActivity: t.msgs[t.msgs.length - 1].date, idleDays: t.st.idleDays });
    for (const r of e.relations) { addRelation(g, { head: r.head, rel: r.relation, tail: r.tail, source: 'thread:' + t.threadId, confidence: 0.75 }); rel++; }
  }
  console.log(C.dim(`  reasoned ${threads.length} threads → ${rel} relation observations`));

  // ── 3. BACK-FILL kinds for relation-derived nodes (GLiNER) ──
  const missing = nodesMissingKind(g);
  if (missing.length) {
    const kinds = await classifyKinds(missing.map((n, i) => ({ id: String(i), name: n.name, email: n.email || '' })));
    missing.forEach((n, i) => setNodeKind(g, n.key, kinds[String(i)] || 'org'));
    console.log(C.dim(`  back-filled kind for ${missing.length} relation-derived nodes`));
  }

  // ── 4. TEMPORAL: bi-temporal supersession is data-driven. When a newer observation of a single-
  // valued fact (current home / employer) arrives via addRelation, graphstore CLOSES the prior edge
  // and makes the new one current — residence/career history comes from the OWNER'S OWN extracted
  // data, never hardcoded values. ──

  // ── REPORT: the unified graph ──
  const st = graphStats(g);
  h('UNIFIED IDENTITY GRAPH');
  console.log(`  ${C.g(st.nodes)} nodes ${C.dim(`(${st.people} people · ${st.orgs} orgs)`)} · ${C.g(st.edges)} current edges · ${C.g(st.engagements)} engagements`);
  console.log(C.dim(`  file: ${g.location}  (all nodes typed: relations + resolution share keys)`));

  h('WHO MATTERS  (degree centrality over the graph)');
  for (const n of topEntities(g, 10)) {
    const rels = relationsOf(g, n.name).filter((r) => r.valid_to == null).map((r) => r.head === n.name ? `${r.rel}▶ ${r.tail}` : `◀${r.rel} ${r.head}`).slice(0, 3);
    console.log(`  ${C.b((n.name || '?').slice(0, 22).padEnd(22))} ${C.dim((n.kind || '?').padEnd(6))} ${C.dim('deg ' + n.degree)}  ${C.g(rels.join(C.dim('  ·  ')))}`);
  }

  const homes = relationsOf(g, ownerName).filter((r) => r.rel === 'lives at');
  if (homes.length) {
    h('TEMPORAL  (residence history — bi-temporal supersession)');
    for (const r of homes) console.log(`  lives at ${C.b(r.tail.padEnd(24))} ${r.valid_to ? C.dim('superseded (was current)') : C.g('● current')}`);
  }

  h('WHAT NEEDS YOU  (top, from the graph — people first)');
  for (const w of waitingOnYou(g).filter((w) => w.counterparty_kind === 'person').slice(0, 6)) {
    console.log(`  ${C.r(('[' + w.urgency + ']').padEnd(9))} ${C.b((w.counterparty || '?').slice(0, 22).padEnd(22))} ${String(w.ask).slice(0, 50)}`);
  }
  g.close();
  console.log(C.dim(`\n  ✓ unified graph persisted → ${path.join(home, '.context-genesis', 'graph.db')}\n`));
}

main().catch((e) => { console.error(C.r('\nFATAL: ' + (e?.stack || e))); process.exit(1); });
