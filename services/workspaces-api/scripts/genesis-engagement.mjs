// Context Genesis — THREAD-REASONING stage (the intent / state / "who owes a reply" layer).
// Identity tells you WHO someone is; this tells you WHAT IS LIVE and WHO OWES WHOM — the layer
// that actually drives prioritization. It runs over THREADS (the unit of a "matter"), not senders:
//   • CHEAP structural signals (free, for every thread): direction (reach-out/in), who spoke last,
//     ball-in-court, idle days — these tier the cost and ground the model.
//   • ONE LLM pass per ACTIVE human thread (talon-cleaned) emits the ENGAGEMENT node
//     {direction, acts, state, next_action_owner, the_ask, valence, urgency} AND relation triples.
//   • Output: "⏳ waiting on you" ranked, "📤 waiting on them", and relations → identity-graph edges.
//
//   node --experimental-sqlite --env-file=.env --env-file=../runtime-api/.env scripts/genesis-engagement.mjs
//   (DeepSeek via runtime-api/.env; falls back to local Ollama. talon-clean via the extractor at :8077.)

import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import os from 'node:os';
import { headersOf, readBody } from '../../../poc/context-genesis/gmail.mjs';
import { parseAddr } from '../../../poc/context-genesis/classify.mjs';
import { chat, activeModel } from '../../../poc/context-genesis/llm.mjs';
import { openGraph, upsertNode, addRelation, upsertEngagement, graphStats, topEntities, waitingOnYou, relationsOf, norm } from '../../../poc/context-genesis/graphstore.mjs';

const EXTRACTOR = process.env.EXTRACTOR_URL || 'http://127.0.0.1:8077';
const MAX_THREADS = Number(process.env.GENESIS_MAX_THREADS || 18);
const C = { dim: (s) => `\x1b[2m${s}\x1b[0m`, b: (s) => `\x1b[1m${s}\x1b[0m`, g: (s) => `\x1b[32m${s}\x1b[0m`, y: (s) => `\x1b[33m${s}\x1b[0m`, c: (s) => `\x1b[36m${s}\x1b[0m`, r: (s) => `\x1b[31m${s}\x1b[0m`, m: (s) => `\x1b[35m${s}\x1b[0m` };
const h = (t) => console.log(`\n${C.b(C.c('── ' + t + ' ' + '─'.repeat(Math.max(2, 56 - t.length))))}`);
const DAY = 864e5;

export async function clean(text) {
  try {
    const r = await fetch(EXTRACTOR + '/clean', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: text.slice(0, 8000) }) });
    if (r.ok) return (await r.json()).reply || text;
  } catch { /* extractor down → raw */ }
  return text;
}

// counterparty KIND via the Part-A model authority (GLiNER) — so a human reach-in outranks an
// automated/transactional org notice in the priority view.
export async function classifyKinds(records) {
  try {
    const r = await fetch(EXTRACTOR + '/classify_kind', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ records }) });
    if (r.ok) return (await r.json()).kinds || {};
  } catch { /* extractor down */ }
  return {};
}

// messages of a cached thread → normalized {from,email,date,subject,body}
export function threadMessages(th) {
  return (th.messages || []).map((m) => {
    const H = headersOf(m);
    const a = parseAddr(H.from || '');
    return { from: a.name || a.email, email: a.email, date: Number(m.internalDate || 0), subject: H.subject || '', bulk: !!(H['list-unsubscribe'] || H['list-id']), raw: readBody(m) };
  }).filter((m) => m.email).sort((a, b) => a.date - b.date);
}

// CHEAP structural signals — free, computed for every thread; they ground the LLM + tier the cost.
export function structural(msgs, owner) {
  const first = msgs[0]; const last = msgs[msgs.length - 1];
  // primary counterparty = the non-owner who sent the most messages in the thread
  const freq = new Map();
  for (const m of msgs) { if (m.email === owner) continue; const e = freq.get(m.email) || { email: m.email, name: m.from, n: 0 }; e.n++; if (m.from && !e.name) e.name = m.from; freq.set(m.email, e); }
  const ranked = [...freq.values()].sort((a, b) => b.n - a.n);
  const cp = ranked[0] || { email: '', name: '' };
  return {
    direction: first.email === owner ? 'reach-out' : 'reach-in',
    lastSpeaker: last.email === owner ? 'you' : 'them',
    ballHint: last.email === owner ? 'awaiting-them' : 'awaiting-you', // refined by the LLM
    idleDays: Math.max(0, Math.round((Date.now() - last.date) / DAY)),
    nMsgs: msgs.length, others: ranked.map((x) => x.name || x.email),
    counterparty: cp.name || cp.email, counterpartyEmail: cp.email,
    matter: (first.subject || last.subject || '').replace(/^(re|fwd|tr)\s*:\s*/gi, '').trim(),
  };
}

export async function reason(msgs, st, owner, ownerName) {
  // feed the last ≤4 messages, talon-cleaned, oldest→newest
  const tail = msgs.slice(-4);
  const cleaned = await Promise.all(tail.map(async (m) => `[${m.email === owner ? 'OWNER' : m.from}] ${(await clean(m.raw)).replace(/\s+/g, ' ').slice(0, 700)}`));
  const prompt = `You are analyzing one email THREAD from the perspective of the mailbox owner "${ownerName || owner}" (English or French).\n`
    + `STRUCTURAL FACTS (ground truth — use them): the owner ${st.direction === 'reach-out' ? 'STARTED this thread' : 'was CONTACTED'}; `
    + `the LAST message is from ${st.lastSpeaker === 'you' ? 'the OWNER' : 'the OTHER party'}; ${st.idleDays} days idle; ${st.nMsgs} messages; matter "${st.matter}".\n`
    + 'Decide, ONLY from the conversation:\n'
    + '{"direction":"reach-out|reach-in",'
    + '"acts":["subset of: request, question, inform, commit, schedule, complaint, deliver, acknowledge"],'
    + '"state":"awaiting-you|awaiting-them|blocked|scheduled|resolved|stale|open",'
    + '"next_action_owner":"you|them|none",'
    + '"the_ask":"<one concise line: the matter / what is actually wanted>",'
    + '"valence":"positive|neutral|negative","urgency":"low|medium|high",'
    + '"relations":[{"head":"<person/org>","relation":"<works at|founded|invests in|client of|advises|landlord of|treats|spouse|colleague>","tail":"<person/org>"}]}\n'
    + 'Rules: a thread where the LAST message is an inbound question/request the owner has not answered → state "awaiting-you", next_action_owner "you". '
    + 'If the owner sent the last message and awaits a reply → "awaiting-them","them". A closed/"thanks"/"done" exchange → "resolved","none". '
    + 'Only relations actually supported by the text; [] if none.\n\n'
    + `CONVERSATION (oldest→newest):\n${cleaned.join('\n---\n')}`;
  try {
    const o = JSON.parse(await chat(prompt, { json: true, timeout: 30000 }));
    return {
      direction: o.direction || st.direction,
      acts: Array.isArray(o.acts) ? o.acts.slice(0, 5) : [],
      state: o.state || st.ballHint,
      next: o.next_action_owner || (st.ballHint === 'awaiting-you' ? 'you' : 'them'),
      ask: String(o.the_ask || st.matter || '').slice(0, 140),
      valence: o.valence || 'neutral',
      urgency: o.urgency || 'low',
      relations: Array.isArray(o.relations) ? o.relations.filter((r) => r && r.head && r.tail && r.relation) : [],
    };
  } catch { return { direction: st.direction, acts: [], state: st.ballHint, next: st.ballHint === 'awaiting-you' ? 'you' : 'them', ask: st.matter, valence: 'neutral', urgency: 'low', relations: [] }; }
}

const URG = { high: 3, medium: 2, low: 1 };
const stColor = (s) => ({ 'awaiting-you': C.r, 'awaiting-them': C.y, blocked: C.m, scheduled: C.c, resolved: C.dim, stale: C.dim, open: C.b }[s] || C.b);

async function main() {
  const home = os.homedir();
  const cache = new DatabaseSync(path.join(home, '.context-genesis', 'cache.db'));
  let account = '';
  try { account = new DatabaseSync(path.join(home, '.context-genesis', 'genesis.db')).prepare('SELECT account FROM sweep LIMIT 1').get()?.account || ''; } catch { /* ok */ }
  const owner = account.toLowerCase();

  let rows = [];
  try { rows = cache.prepare('SELECT json FROM thread').all().map((r) => JSON.parse(r.json)); } catch { console.error(C.r('no cached threads (run a deep sweep first)')); process.exit(1); }

  // build + filter: real human threads (a non-owner, non-bulk participant), most recent first
  let ownerName = '';
  const threads = rows.map((th) => ({ threadId: th.id, msgs: threadMessages(th) }))
    .filter((t) => t.msgs.length && t.threadId)
    .map((t) => { for (const m of t.msgs) if (m.email === owner && m.from && !ownerName) ownerName = m.from; return { ...t, st: structural(t.msgs, owner) }; })
    .filter((t) => t.msgs.some((m) => m.email !== owner && !m.bulk))
    .sort((a, b) => b.msgs[b.msgs.length - 1].date - a.msgs[a.msgs.length - 1].date)
    .slice(0, MAX_THREADS);

  console.log(C.dim(`\n  mailbox: ${account}  ·  cached threads: ${rows.length}  ·  reasoning over ${threads.length} active human threads`));
  console.log(C.dim(`  model: ${activeModel()}  ·  cleaner: talon @ ${EXTRACTOR}\n`));

  // counterparty kind (people vs automated orgs) for the kind-fused ranking
  const cpRecords = [...new Map(threads.map((t) => [t.st.counterpartyEmail, { id: t.st.counterpartyEmail, name: t.st.counterparty, email: t.st.counterpartyEmail }])).values()].filter((r) => r.email);
  const kindByEmail = await classifyKinds(cpRecords);
  const kindOfCp = (st) => kindByEmail[st.counterpartyEmail] || (/@(gmail|googlemail|icloud|me|hotmail|outlook|live|yahoo|free\.fr|orange\.fr|proton)/.test(st.counterpartyEmail) ? 'person' : 'org');

  const engaged = []; let done = 0;
  for (const t of threads) {
    const e = await reason(t.msgs, t.st, owner, ownerName);
    engaged.push({ ...t, e, cpKind: kindOfCp(t.st) });
    process.stderr.write(C.dim(`  reasoned ${++done}/${threads.length}\r`));
  }
  process.stderr.write('                                   \r');

  // ── PERSIST into the temporal identity graph ──
  const g = openGraph();
  upsertNode(g, { key: 'e:' + norm(ownerName || owner), kind: 'person', name: ownerName || owner, email: owner });
  for (const x of engaged) {
    upsertNode(g, { key: 'e:' + norm(x.st.counterparty || x.st.counterpartyEmail), kind: x.cpKind, name: x.st.counterparty, email: x.st.counterpartyEmail });
    upsertEngagement(g, { threadId: x.threadId, matter: x.st.matter, direction: x.e.direction, state: x.e.state, nextOwner: x.e.next, urgency: x.e.urgency, valence: x.e.valence, ask: x.e.ask, counterparty: x.st.counterparty, counterpartyKind: x.cpKind, participants: x.st.others, lastActivity: x.msgs[x.msgs.length - 1].date, idleDays: x.st.idleDays });
    for (const r of x.e.relations) addRelation(g, { head: r.head, rel: r.relation, tail: r.tail, source: 'thread:' + x.threadId, confidence: 0.75 });
  }
  g.close();

  const fmtAsk = (x) => `${stColor(x.e.state)(('[' + x.e.state + ']').padEnd(16))} ${C.dim(x.e.urgency[0].toUpperCase())} ${C.b((x.st.counterparty || '?').slice(0, 22).padEnd(22))} ${x.e.ask.slice(0, 56)} ${C.dim('· ' + x.st.idleDays + 'd')}`;
  const rank = (a, b) => (URG[b.e.urgency] - URG[a.e.urgency]) || (b.st.idleDays - a.st.idleDays);

  // ── ⏳ WAITING ON YOU — PEOPLE first (kind-fused: human asks outrank automated notices) ──
  const needsYou = engaged.filter((x) => x.e.next === 'you' || x.e.state === 'awaiting-you');
  const people = needsYou.filter((x) => x.cpKind === 'person').sort(rank);
  const admin = needsYou.filter((x) => x.cpKind !== 'person').sort(rank);
  h('⏳ WAITING ON YOU — PEOPLE   (human reach-ins, ranked)');
  if (!people.length) console.log(C.dim('  (none)'));
  for (const x of people) console.log('  ' + fmtAsk(x));
  h('🤖 ADMIN / TRANSACTIONAL   (automated — actionable, lower priority)');
  if (!admin.length) console.log(C.dim('  (none)'));
  for (const x of admin) console.log('  ' + fmtAsk(x));

  // ── 📤 WAITING ON THEM · 🚧 BLOCKED / 🗓 SCHEDULED ──
  h('📤 WAITING ON THEM   (you replied; ball in their court)');
  const onThem = engaged.filter((x) => x.e.state === 'awaiting-them' && x.e.next !== 'you').sort((a, b) => b.st.idleDays - a.st.idleDays);
  if (!onThem.length) console.log(C.dim('  (none)'));
  for (const x of onThem.slice(0, 8)) console.log('  ' + fmtAsk(x));
  const special = engaged.filter((x) => x.e.state === 'blocked' || x.e.state === 'scheduled');
  if (special.length) { h('🚧 BLOCKED / 🗓 SCHEDULED'); for (const x of special) console.log('  ' + fmtAsk(x)); }

  // ── READ BACK FROM THE PERSISTED GRAPH (reopened from disk — proves it's real, queryable) ──
  const g2 = openGraph();
  const st = graphStats(g2);
  h('🗄  PERSISTED IDENTITY GRAPH   (reopened from disk)');
  console.log(`  ${C.g(st.nodes)} nodes ${C.dim(`(${st.people} people · ${st.orgs} orgs)`)} · ${C.g(st.edges)} relation edges · ${C.g(st.engagements)} engagements`);
  console.log(C.dim(`  file: ${g2.location}`));
  h('🔗 RELATIONS in the graph   (degree-ranked entities + edges)');
  for (const n of topEntities(g2, 8)) {
    const rels = relationsOf(g2, n.name).filter((r) => r.valid_to == null).map((r) => r.head === n.name ? `${r.rel}▶ ${r.tail}` : `◀${r.rel} ${r.head}`).slice(0, 3);
    console.log(`  ${C.b((n.name || '?').slice(0, 24).padEnd(24))} ${C.dim('deg ' + n.degree)}  ${C.g(rels.join(C.dim('  ·  ')))}`);
  }
  h('⏳ WAITING ON YOU — from the graph   (the query a UI would run)');
  for (const w of waitingOnYou(g2).filter((w) => w.counterparty_kind === 'person').slice(0, 6)) {
    console.log(`  ${C.r(('[' + w.urgency + ']').padEnd(9))} ${C.b((w.counterparty || '?').slice(0, 22).padEnd(22))} ${String(w.ask).slice(0, 52)}`);
  }
  g2.close();

  const dist = {}; for (const x of engaged) dist[x.e.state] = (dist[x.e.state] || 0) + 1;
  console.log(C.dim(`\n  state distribution: ${Object.entries(dist).map(([k, v]) => `${k}:${v}`).join('  ')}\n`));
}

// run only when invoked directly (so genesis-graph.mjs can import the helpers above)
if (import.meta.url === pathToFileURL(process.argv[1]).href) main().catch((e) => { console.error(C.r('\nFATAL: ' + (e?.stack || e))); process.exit(1); });
