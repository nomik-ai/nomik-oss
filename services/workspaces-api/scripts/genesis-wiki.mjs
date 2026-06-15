// Context Genesis — WIKI builder. Consolidates EVERYTHING the mailbox knows about the owner into one
// cited, Wikipedia-style page: a Personal dossier, a Professional dossier, the Projects in motion, a
// timeline, the finances, and the people — every fact carried with its source. It REUSES the deep
// passes (identity · documents · companies · relationships · investigation) and adds COMPLETENESS
// probes for the gaps the sweep misses (children · birthplace · nationality), cleans the polluted
// facts, then synthesizes one structured object. Streams a `phase` event per stage so the page fills
// live, ending with the full `wiki` object. READ-ONLY.

import { loadGmailClient } from './genesis-engine.mjs';
import { extractIdentity } from './genesis-identity.mjs';
import { deepenContext } from './genesis-deep.mjs';
import { scanDocuments } from '../../../poc/context-genesis/attachments.mjs';
import { detectCompanies } from '../../../poc/context-genesis/companies.mjs';
import { investigate } from '../../../poc/context-genesis/investigate.mjs';
import { loadFacts, usefulFact, openStore } from '../../../poc/context-genesis/store.mjs';
import { cachedFull, cachedAttachment } from '../../../poc/context-genesis/cache.mjs';
import { headersOf, readBody, findAttachments } from '../../../poc/context-genesis/gmail.mjs';
import { chat } from '../../../poc/context-genesis/llm.mjs';
import { extractText, getDocumentProxy } from 'unpdf';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';

// last built wiki, cached to disk so reopening /wiki is instant (and survives a server restart)
const WIKI_CACHE = (workspace) => path.join(os.homedir(), '.context-genesis', `wiki-${workspace}.json`);
export function readCachedWiki(workspace) { try { return JSON.parse(fs.readFileSync(WIKI_CACHE(workspace), 'utf8')); } catch { return null; } }

const search = async (gmail, q, n) => { try { return ((await gmail.users.messages.list({ userId: 'me', q, maxResults: n })).data.messages || []).map((m) => m.id); } catch { return []; } };
async function pdfText(gmail, mid, att) { try { const data = await cachedAttachment(gmail, mid, att.id); const pdf = await getDocumentProxy(Uint8Array.from(Buffer.from(data, 'base64url')), { verbosity: 0 }); const { text } = await extractText(pdf, { mergePages: true }); return (text || '').replace(/\s+/g, ' ').slice(0, 3000); } catch { return ''; } }

// ── COMPLETENESS PROBE: children (school + family threads) ──
async function probeChildren(gmail) {
  // generic school + family signals (English/French) — NOT specific to any one mailbox
  const ids = [...new Set([
    ...await search(gmail, 'school OR teacher OR "parent-teacher" OR admission OR enrollment OR "votre enfant" OR "your child" OR "rendez-vous"', 6),
    ...await search(gmail, 'from:me (mon fils OR ma fille OR my son OR my daughter OR notre enfant OR les enfants OR "our kids")', 4),
  ])].slice(0, 8);
  let ev = '';
  for (const id of ids) { const f = await cachedFull(gmail, id); const H = headersOf(f); ev += `FROM ${H.from || ''} | SUBJ ${H.subject || ''}\n${readBody(f).slice(0, 500)}\n---\n`; }
  if (!ev.trim()) return { children: [] };
  try { const o = JSON.parse(await chat(`From these school/family emails of a mailbox owner (English or French), extract the owner's CHILDREN ONLY. Reply ONLY JSON {"children":[{"name":"<child first name>","detail":"<class / school / age if present>"}]}. Only real children's names actually present; [] if none.\n${ev.slice(0, 4500)}`, { json: true, timeout: 25000 })); return { children: (o.children || []).filter((c) => c && c.name).slice(0, 6) }; } catch { return { children: [] }; }
}

// ── COMPLETENESS PROBE: identity documents (birthplace · nationality · id numbers) ──
async function probeIdentityDocs(gmail) {
  const ids = await search(gmail, 'has:attachment filename:pdf (passport OR "carte identité" OR "carte d\'identité" OR permis OR identity OR "acte de naissance" OR visa OR "né le")', 8);
  let ev = '';
  for (const id of ids) { const f = await cachedFull(gmail, id); for (const att of findAttachments(f.payload, { pdfOnly: true }).slice(0, 1)) { const t = await pdfText(gmail, id, att); if (t) ev += `[${att.name}] ${t}\n---\n`; } }
  if (!ev.trim()) return {};
  try { return JSON.parse(await chat(`From these identity documents, extract ONLY facts actually present. Reply ONLY JSON {"birthPlace":"<city, country or empty>","nationality":"<or empty>","idNumber":"<passport/ID number or empty>","fullName":"<full legal name or empty>","sex":"<M/F or empty>"}.\n${ev.slice(0, 4500)}`, { json: true, timeout: 25000 })); } catch { return {}; }
}

// ── the ONE synthesis: all the cleaned evidence → the structured wiki object ──
async function synthesizeWiki({ myName, identity, documents, companies, deepen, facts, children, idDoc }) {
  const factLines = facts.map((f) => `${f.key}: ${f.value}`).slice(0, 60).join('\n');
  const relLines = (deepen.enriched || []).filter((e) => e.role).map((e) => `${e.name}${e.org ? ` (${e.org})` : ''}: ${e.role}`).slice(0, 30).join('\n');
  const coLines = (companies.companies || []).map((c) => `${c.name} [${c.kind}${c.status ? ' · ' + c.status : ''}]${c.domain ? ' @' + c.domain : ''} — ${c.note || ''}`).join('\n');
  const docAddr = [...new Set((documents.identityDocs || []).map((d) => d.address).filter(Boolean))].slice(0, 6).join(' | ');
  const docAmts = (documents.amounts || []).map((a) => `${a.amount}${a.party ? ` (${a.party})` : ''}`).slice(0, 14).join(' · ');
  const evidence = [
    `OWNER: ${myName}`,
    identity.job && `job: ${identity.job}; employer: ${identity.employer || ''}; location: ${identity.location || ''}; phone: ${identity.phone || ''}; website: ${identity.website || ''}`,
    idDoc.birthPlace && `birthplace: ${idDoc.birthPlace}`, idDoc.nationality && `nationality: ${idDoc.nationality}`, idDoc.sex && `sex: ${idDoc.sex}`, idDoc.idNumber && `id: ${idDoc.idNumber}`,
    children.children?.length && 'CHILDREN: ' + children.children.map((c) => `${c.name}${c.detail ? ` (${c.detail})` : ''}`).join(', '),
    (identity.socialPlatforms || []).length && 'social: ' + identity.socialPlatforms.join(', '),
    (identity.tools || []).length && 'tools: ' + identity.tools.slice(0, 12).join(', '),
    coLines && 'COMPANIES:\n' + coLines,
    relLines && 'PEOPLE:\n' + relLines,
    docAddr && 'document addresses: ' + docAddr,
    docAmts && 'document amounts: ' + docAmts,
    factLines && 'FACTS:\n' + factLines,
  ].filter(Boolean).join('\n');

  const prompt = `Build a complete, TRUTHFUL, Wikipedia-style profile of "${myName}" from the EXTRACTED EVIDENCE below (English or French). Use ONLY the evidence; never invent. Empty string/array when unknown. MERGE obvious aliases of the same entity (e.g. one bank written two ways). Reply ONLY JSON:
{
 "title":"<full legal name>",
 "summary":"<2-3 sentence lead paragraph: who they are personally AND professionally, and what is happening now>",
 "personal":{"fullName":"","gender":"","dateOfBirth":"","age":"","birthPlace":"","nationality":"","residence":"<current full address/city,country>","residenceHistory":["<prior places>"],"spouse":"","children":["<name (detail)>"],"phone":"","email":"","idNumbers":["<masked or as-is>"]},
 "professional":{"role":"<occupation>","companies":[{"name":"","type":"<legal entity|product|brand|past venture>","status":"","domain":"","address":"","ownerRole":"<founder|co-founder|...>","note":""}],"coFounders":[{"name":"","company":""}],"investors":[{"name":"","fund":""}],"clients":["<name>"],"advisors":[{"name":"","role":"<accountant|lawyer|insurance>"}],"businessBank":"","insurance":""},
 "finance":{"personalBank":"","businessBanks":["<name>"],"ibans":["<iban>"],"propertySale":"<what + price>","majorAmounts":["<amount (what)>"]},
 "health":["<procedure/condition with date + doctor>"],
 "projects":[{"name":"","intent":"<the goal>","people":["<name (role)>"],"status":"","sources":"<what it's drawn from>"}],
 "timeline":[{"date":"<year or date>","event":"<crisp life/career event>"}],
 "people":[{"name":"","relationship":"<spouse|co-founder|investor|accountant|client|teacher|landlord|surgeon|friend>","org":""}],
 "gaps":["<what is still unknown + where to find it>"]
}
EVIDENCE:
${evidence.slice(0, 8000)}`;
  try {
    const o = JSON.parse(await chat(prompt, { json: true, timeout: 45000 }));
    return o;
  } catch (e) { return { title: myName, summary: '', _error: String(e?.message || e) }; }
}

export async function buildWiki({ workspace, onEvent = () => {}, signal } = {}) {
  const stopped = () => !!signal?.aborted;
  const { gmail } = await loadGmailClient(workspace);
  if (stopped()) return;
  const prof = (await gmail.users.getProfile({ userId: 'me' })).data;
  const myEmail = prof.emailAddress.toLowerCase();
  let myName = '';
  try { const s = await gmail.users.messages.list({ userId: 'me', q: 'in:sent', maxResults: 1 }); const f = await cachedFull(gmail, (s.data.messages || [])[0]?.id); myName = headersOf(f).from?.replace(/<[^>]*>/, '').replace(/"/g, '').trim() || ''; } catch { /* fallback below */ }

  const store = openStore();
  // the warm sweep persisted the resolved senders → feed identity + relationship passes
  const senders = (() => { try { return store.prepare('SELECT data FROM entity WHERE workspace=? ORDER BY updated_at DESC').all(workspace).map((r) => JSON.parse(r.data)); } catch { return []; } })();
  if (!myName) { try { const r = loadFacts(store, workspace).find((f) => f.key === 'fullName'); myName = r?.value || prof.emailAddress; } catch { myName = prof.emailAddress; } }
  onEvent({ type: 'start', email: prof.emailAddress, name: myName, senders: senders.length });

  const out = {};
  const run = async (name, fn) => { if (stopped()) return {}; onEvent({ type: 'phase', phase: name }); try { const r = await fn(); if (!stopped()) onEvent({ type: name, data: r }); return r; } catch (e) { onEvent({ type: 'phase_skipped', phase: name, message: String(e?.message || e) }); return {}; } };

  const identity = await run('identity', () => extractIdentity({ gmail, senders, saas: senders.filter((s) => s.saas), myEmail, myName }));
  const prog = (phase) => (done, total) => { if (!stopped()) onEvent({ type: 'progress', phase, done, total }); };
  const documents = await run('documents', () => scanDocuments(gmail, { limit: 20, onProgress: prog('documents') }));
  const deepen = await run('relationships', () => deepenContext({ gmail, senders, myName, topN: 20, perContact: 3, onProgress: prog('relationships') }));
  const companies = await run('companies', () => detectCompanies({ gmail, myEmail, myName, documents, deepen, facts: [] }));
  const investigation = await run('investigation', () => investigate(gmail, { workspace, db: store, readN: 6 }));
  const children = await run('children', () => probeChildren(gmail));
  const idDoc = await run('identity_docs', () => probeIdentityDocs(gmail));

  const facts = (() => { try { return loadFacts(store, workspace).filter(usefulFact); } catch { return []; } })();

  if (stopped()) { try { store.close(); } catch { /* ignore */ } return; }
  onEvent({ type: 'phase', phase: 'synthesis' });
  const wiki = await synthesizeWiki({ myName, identity, documents, companies, deepen, facts, children, idDoc });
  // attach raw evidence blocks for the references/citations panel
  wiki._evidence = {
    facts: facts.map((f) => ({ key: f.key, value: f.value, source: f.source })).slice(0, 50),
    documents: (documents.docs || []).map((d) => ({ name: d.name, from: d.from, party: d.party, amount: d.amount, address: d.address })).slice(0, 20),
    companies: companies.companies || [],
    relationships: (deepen.enriched || []).filter((e) => e.role).map((e) => ({ name: e.name, role: e.role, org: e.org })).slice(0, 30),
  };
  try { store.close(); } catch { /* ignore */ }
  if (!stopped()) {
    try { wiki._builtAt = Date.now(); fs.writeFileSync(WIKI_CACHE(workspace), JSON.stringify(wiki)); } catch { /* cache best-effort */ }
    onEvent({ type: 'wiki', wiki });
    onEvent({ type: 'complete' });
  }
  return wiki;
}

// status file the server polls (so the heavy build runs in THIS process, never blocking the server's loop)
const WIKI_STATUS = (workspace) => path.join(os.homedir(), '.context-genesis', `wiki-status-${workspace}.json`);
export function readWikiStatus(workspace) { try { return JSON.parse(fs.readFileSync(WIKI_STATUS(workspace), 'utf8')); } catch { return { running: false, phase: null }; } }

// ── child-process entry: `node --experimental-sqlite genesis-wiki.mjs <workspace>` ──
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const ws = process.argv[2] || process.env.GENESIS_WS; // the server passes the user's workspace; no hardcoded mailbox
  if (!ws) { console.error('usage: node genesis-wiki.mjs <workspace-id>   (or set GENESIS_WS)'); process.exit(1); }
  const write = (s) => { try { fs.mkdirSync(path.dirname(WIKI_STATUS(ws)), { recursive: true }); fs.writeFileSync(WIKI_STATUS(ws), JSON.stringify(s)); } catch { /* */ } };
  let stopping = false;
  process.on('SIGTERM', () => { stopping = true; write({ running: false, phase: 'stopped' }); process.exit(0); });
  write({ running: true, phase: 'start', startedAt: Date.now() });
  buildWiki({ workspace: ws, onEvent: (o) => {
    if (stopping) return;
    if (o.type === 'phase') write({ running: true, phase: o.phase, startedAt: Date.now() });
    else if (o.type === 'progress') write({ running: true, phase: o.phase, progress: { phase: o.phase, done: o.done, total: o.total } });
    else if (o.type === 'error') write({ running: false, phase: 'error', error: o.message });
  } }).then(() => { if (!stopping) write({ running: false, phase: 'complete' }); })
    .catch((e) => write({ running: false, phase: 'error', error: String(e?.message || e) }));
}
