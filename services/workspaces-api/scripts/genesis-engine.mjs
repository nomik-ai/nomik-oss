// Context Genesis — streaming sweep engine. Reuses the platform vault + the
// connector's registered Google client (no new OAuth), fetches headers via the
// Gmail BATCH endpoint, and emits progressive snapshots as senders classify.
// READ-ONLY. Used by genesis-server.mjs (SSE) and the CLI.

import pg from 'pg';
import { google } from 'googleapis';
import { decryptSecret } from '@nomik/platform';
import { parseAddr, splitAddrs, domainOf, classifySender } from '../../../poc/context-genesis/classify.mjs';
import { PERSONAL_PROVIDERS } from '../../../poc/context-genesis/dict.mjs';
import { cachedFull } from '../../../poc/context-genesis/cache.mjs';
import { headersOf, readBody, pLimit } from '../../../poc/context-genesis/gmail.mjs';
import { DEPTH } from '../../../poc/context-genesis/depth.mjs';
import { refineSenders } from './genesis-ml.mjs';

const HDRS = ['From', 'To', 'Cc', 'Subject', 'Date', 'List-Id', 'List-Unsubscribe', 'In-Reply-To', 'References'];

// ── reuse the already-connected binding: vault → decrypt → authed Gmail client ──
export async function loadGmailClient(workspace) {
  const pool = new pg.Pool({ connectionString: process.env.SUPERUSER_DATABASE_URL });
  try {
    const b = (await pool.query(
      `SELECT id, credentials_vault_ref, bound_principal_id, auth_mode, status
         FROM workspace.connector_binding
        WHERE workspace_id = $1 AND kind = 'google_workspace'
        ORDER BY (status='active') DESC, created_at DESC LIMIT 1`, [workspace])).rows[0];
    if (!b?.credentials_vault_ref) throw new Error(`No usable google_workspace binding for workspace ${workspace}`);
    const v = (await pool.query(
      `SELECT ciphertext FROM workspace.vault_secrets WHERE workspace_id = $1 AND key_name = $2`,
      [workspace, b.credentials_vault_ref])).rows[0];
    if (!v) throw new Error(`vault row ${b.credentials_vault_ref} missing`);
    const aads = b.bound_principal_id ? [`v2:${workspace}:${b.id}:${b.bound_principal_id}`, workspace] : [workspace];
    let pt; for (const a of aads) { try { pt = decryptSecret(v.ciphertext, a); break; } catch { /* next */ } }
    if (!pt) throw new Error('vault decrypt failed for all AAD candidates');
    const cred = JSON.parse(pt);
    let auth;
    if (cred.sa_key) {
      auth = new google.auth.JWT({ email: cred.sa_key.client_email, key: cred.sa_key.private_key,
        scopes: ['https://www.googleapis.com/auth/gmail.modify'], subject: cred.default_subject });
    } else {
      auth = new google.auth.OAuth2(process.env.GOOGLE_WORKSPACE_OAUTH_CLIENT_ID, process.env.GOOGLE_WORKSPACE_OAUTH_CLIENT_SECRET);
      auth.setCredentials({ access_token: cred.access_token, refresh_token: cred.refresh_token });
    }
    return { auth, gmail: google.gmail({ version: 'v1', auth }), authMode: b.auth_mode, status: b.status };
  } finally { await pool.end(); }
}

async function accessToken(auth) { const t = await auth.getAccessToken(); return typeof t === 'string' ? t : t.token; }

const sleep = (n) => new Promise((r) => setTimeout(r, n));

// One Gmail batch request = up to 50 metadata gets in a single HTTP round-trip.
// Retries the whole batch on 429/5xx (Gmail caps a mailbox at ~50 concurrent
// sub-requests, so bursts get throttled — back off and re-send).
async function batchGetChunk(auth, ids, tries = 5) {
  const boundary = 'genesis_batch';
  const qs = HDRS.map((h) => 'metadataHeaders=' + h).join('&');
  const body = ids.map((id, j) =>
    `--${boundary}\r\nContent-Type: application/http\r\nContent-ID: ${j}\r\n\r\n` +
    `GET /gmail/v1/users/me/messages/${id}?format=metadata&${qs}\r\n`).join('') + `--${boundary}--`;
  for (let attempt = 0; attempt < tries; attempt++) {
    const token = await accessToken(auth);
    const res = await fetch('https://gmail.googleapis.com/batch/gmail/v1', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': `multipart/mixed; boundary=${boundary}` },
      body,
    });
    if ((res.status === 429 || res.status >= 500) && attempt < tries - 1) { await sleep(500 * 2 ** attempt); continue; }
    const text = await res.text();
    const mb = (res.headers.get('content-type') || '').match(/boundary=([^;]+)/);
    const parts = mb ? text.split('--' + mb[1].trim()) : [text];
    const out = [];
    for (const part of parts) {
      const k = part.indexOf('{'); if (k < 0) continue;
      const e = part.lastIndexOf('}'); if (e < k) continue;
      try { const o = JSON.parse(part.slice(k, e + 1)); if (o.payload || o.id) out.push(o); } catch { /* error sub-part */ }
    }
    return out;
  }
  return [];
}

// Entity resolution / DEDUP — collapse senders that are the SAME person (same display name)
// across multiple email addresses into ONE entity: counts summed, all emails kept, content
// merged. This is what stops "Jean de La Rochebrochard" appearing 3× under 3 addresses.
const ROLE_LOCAL = ['noreply', 'no-reply', 'no_reply', 'donotreply', 'do-not-reply', 'notifications', 'notification', 'team', 'billing', 'support', 'hello', 'info', 'contact', 'admin', 'mailer', 'mailer-daemon', 'news', 'newsletter', 'account', 'accounts', 'help', 'service', 'sales', 'marketing', 'bonjour'];
function mergeEntities(senders) {
  const groups = new Map();
  for (const s of senders) {
    const nm = (s.name || '').toLowerCase().replace(/\(via[^)]*\)/g, '').replace(/\s+/g, ' ').trim(); // strip "(via X)"
    const root = (s.domain || '').split('.').slice(-2).join('.');
    const brand = root.split('.')[0]; // google.com → "google"
    const personalProvider = PERSONAL_PROVIDERS.has(s.domain);
    const local = (s.email.split('@')[0] || '').toLowerCase();
    const roleAddr = ROLE_LOCAL.some((r) => local === r || local.startsWith(r));
    const nameIsBrand = brand.length > 2 && nm.replace(/\s+/g, '').includes(brand); // "Google Payments"@google.com → a service, not a person
    const looksPerson = nm.split(' ').length >= 2 && nm.split(' ').length <= 4 && !s.bulk && !roleAddr && !nameIsBrand;
    // A PERSON is ONE person across companies → dedup people GLOBALLY by name. SERVICES /
    // notifications / sub-brands collapse by domain. `company` = the org domain (for grouping).
    const key = (personalProvider || looksPerson) ? (nm.length > 2 ? 'p:' + nm : 'e:' + s.email) : 'd:' + root;
    const g = groups.get(key);
    if (!g) { groups.set(key, { ...s, emails: [s.email], company: personalProvider ? null : root, isPerson: personalProvider || looksPerson }); continue; }
    g.inbound = (g.inbound || 0) + (s.inbound || 0);
    g.outbound = (g.outbound || 0) + (s.outbound || 0);
    g.directOut = (g.directOut || 0) + (s.directOut || 0);
    g.replied = g.replied || s.replied;
    g.bulk = g.bulk && s.bulk;
    g.emails.push(s.email);
    g.subjects = (g.subjects || []).concat(s.subjects || []).slice(0, 12);
    g.snippets = (g.snippets || []).concat(s.snippets || []).slice(0, 8);
    if (s.bodies) g.bodies = (g.bodies || []).concat(s.bodies).slice(0, 4);
    g.lastSeen = Math.max(g.lastSeen || 0, s.lastSeen || 0);
    g.firstSeen = Math.min(g.firstSeen ?? Infinity, s.firstSeen ?? Infinity);
  }
  return [...groups.values()];
}

// Build the sender graph from accumulated metadata + classify. Filters SELF
// (own address or own display name) so the owner never shows up as a sender.
function buildAndClassify(metas, myEmail) {
  const senders = new Map(); let myName = '';
  const get = (a) => { let s = senders.get(a.email); if (!s) { s = { email: a.email, domain: domainOf(a.email), name: a.name || '', inbound: 0, outbound: 0, directOut: 0, replied: false, subjects: [], snippets: [], bulk: false, firstSeen: Infinity, lastSeen: 0 }; senders.set(a.email, s); } if (!s.name && a.name) s.name = a.name; return s; };
  for (const m of metas) {
    const H = headersOf(m);
    const from = parseAddr(H.from || ''); if (!from.email.includes('@')) continue;
    const when = Number(m.internalDate || 0); const bulk = !!(H['list-unsubscribe'] || H['list-id']);
    if (from.email === myEmail) {
      if (!myName && from.name) myName = from.name;
      // direct (To) = who you actually reach out to; Cc counts as outbound but NOT direct — so a VC
      // you only ever CC doesn't masquerade as "most contacted".
      for (const r of splitAddrs(H.to || '')) { if (r.email !== myEmail) { const s = get(r); s.outbound++; s.directOut++; s.replied = true; } }
      for (const r of splitAddrs(H.cc || '')) { if (r.email !== myEmail) { const s = get(r); s.outbound++; s.replied = true; } }
      continue;
    }
    const s = get(from); s.inbound++; if (bulk) s.bulk = true; if (s.subjects.length < 12 && H.subject) s.subjects.push(H.subject); if (s.snippets.length < 8 && m.snippet) s.snippets.push(m.snippet); if (when) { s.firstSeen = Math.min(s.firstSeen, when); s.lastSeen = Math.max(s.lastSeen, when); }
  }
  const ctx = { myEmail, myName, mySurname: (myName.split(/\s+/).pop() || '').toLowerCase() };
  // Robust owner exclusion: tokens from BOTH the display name and the email local part
  // (gabriel.klein.fr → gabriel, klein) — an entity matching ≥2 owner tokens is the owner.
  const ownerTokens = new Set([...myEmail.split('@')[0].toLowerCase().split(/[._\-0-9]+/), ...myName.toLowerCase().split(/\s+/)].filter((t) => t.length > 2));
  const isOwner = (s) => s.email === myEmail || (s.name || '').toLowerCase().split(/\s+/).filter((t) => ownerTokens.has(t)).length >= 2;
  const kept = [...senders.values()].filter((s) => (s.inbound >= 1 || s.outbound >= 2) && !isOwner(s));
  const classified = mergeEntities(kept)                       // DEDUP people + orgs before classifying
    .map((s) => classifySender(s, ctx))
    .sort((a, b) => (b.inbound + b.outbound) - (a.inbound + a.outbound));
  return { classified, myName, totalSenders: senders.size };
}


// DIG (Phase 3, on demand) — deep-read the most recent messages from ONE sender and
// pull out attachment NAMES (never the bytes) + any money amounts. This is the
// "look deeper on this node" action; cost is bounded to `limit` full reads.
export async function digSender(workspace, email, opts = {}) {
  const limit = opts.limit || 8;
  const { gmail } = await loadGmailClient(workspace);
  const list = await gmail.users.messages.list({ userId: 'me', q: `from:${email}`, maxResults: limit });
  const ids = (list.data.messages || []).map((m) => m.id);
  const documents = []; const amounts = []; const subjects = []; let scanned = 0;
  for (const id of ids) {
    const full = await cachedFull(gmail, id);
    scanned++;
    const H = headersOf(full);
    const date = Number(full.internalDate || 0);
    if (H.subject) subjects.push(H.subject);
    const walk = (p) => { if (!p) return; if (p.filename && p.filename.trim()) documents.push({ name: p.filename, mime: p.mimeType || '', size: p.body?.size || 0, date, subject: H.subject || '' }); (p.parts || []).forEach(walk); };
    walk(full.payload);
    const text = (full.snippet || '') + ' ' + readBody(full).slice(0, 3000);
    const a = text.match(/(?:[$€£]\s?\d[\d.,]{1,12})|(?:\d[\d.,]{1,12}\s?(?:eur|usd|€|\$))/i);
    if (a) amounts.push(a[0].trim());
  }
  // de-dup documents by name+size
  const seen = new Set(); const docs = documents.filter((d) => { const k = d.name + ':' + d.size; if (seen.has(k)) return false; seen.add(k); return true; });
  return { email, scanned, documents: docs, amounts: [...new Set(amounts)].slice(0, 6), subjects: subjects.slice(0, 6) };
}

// Prioritized FULL-BODY read. A queue ordered human-first: emails you replied to / from real
// people / not bulk go to the FRONT and get their full body read for content classification;
// automated + bulk senders stay snippet-only. Budget-bounded so it's affordable on 91k msgs.
async function deepBodyPass(gmail, senders, { budget = 60, perSender = 2, onProgress } = {}) {
  const score = (s) => (s.replied ? 100 : 0) + (s.human ? 60 : 0) + Math.log2(1 + (s.inbound || 0) + (s.outbound || 0)) - ((s.bulk || s.role === 'bulk') ? 90 : 0);
  const queue = senders.filter((s) => (s.inbound || 0) >= 1).sort((a, b) => score(b) - score(a)).slice(0, budget);
  let done = 0; const lim = pLimit(4);
  await Promise.all(queue.map((s) => lim(async () => {
    try {
      const list = await gmail.users.messages.list({ userId: 'me', q: `from:${s.email}`, maxResults: perSender });
      const bodies = [];
      for (const m of (list.data.messages || [])) bodies.push(readBody(await cachedFull(gmail, m.id)).slice(0, 1500));
      if (bodies.length) s.bodies = bodies;
    } catch { /* keep snippet */ }
    if (onProgress) onProgress(++done, queue.length);
  })));
  return queue.length;
}

// Run the sweep, calling onEvent(obj) with {type:'shape'|'listing'|'snapshot'|'done'|'error'}.
// `signal` (an AbortSignal) lets the caller STOP: pagination + new batches halt at the
// next check (in-flight batches drain), so a disconnected client stops burning Gmail quota.
// `window`: a Gmail relative time ('90d','1y','5y') or 'all' for the entire mailbox.
// `max` caps how many messages are fetched (the real bound on a 15-year, 91k-msg mailbox).
export async function runSweep({ workspace, max = DEPTH.maxMessages, window = DEPTH.window, bodyBudget = DEPTH.bodies, onEvent, signal }) {
  const stopped = () => !!signal?.aborted;
  const q = window && window !== 'all' ? `newer_than:${window}` : undefined;
  const t0 = Date.now(); const ms = () => Date.now() - t0;
  const { gmail, auth } = await loadGmailClient(workspace);
  if (stopped()) return;
  const prof = (await gmail.users.getProfile({ userId: 'me' })).data;
  const myEmail = prof.emailAddress.toLowerCase();
  onEvent({ type: 'shape', email: prof.emailAddress, messages: +prof.messagesTotal, threads: +prof.threadsTotal, ms: ms() });

  const metas = []; const ids = []; let firstSnap = 0;
  const limit = pLimit(3); const tasks = []; let page;
  const emit = () => {
    if (stopped()) return;
    const { classified, myName, totalSenders } = buildAndClassify(metas, myEmail);
    if (!firstSnap) firstSnap = ms();
    onEvent({ type: 'snapshot', fetched: metas.length, total: ids.length, totalSenders, senders: classified, myName, ttfr: firstSnap, ms: ms() });
  };
  do {
    if (stopped()) break;
    const r = await gmail.users.messages.list({ userId: 'me', q, maxResults: DEPTH.pageSize, pageToken: page });
    const pageIds = (r.data.messages || []).map((m) => m.id);
    for (const id of pageIds) ids.push(id);
    onEvent({ type: 'listing', listed: ids.length, ms: ms() });
    for (let i = 0; i < pageIds.length; i += 50) {
      if (stopped()) break;
      const chunk = pageIds.slice(i, i + 50);
      tasks.push(limit(() => (stopped() ? null : batchGetChunk(auth, chunk).then((got) => { metas.push(...got); emit(); }).catch(() => {}))));
    }
    page = r.data.nextPageToken;
  } while (page && ids.length < max && !stopped());
  await Promise.all(tasks);
  if (stopped()) return; // client disconnected — stop silently, no 'done'

  const { classified, myName, totalSenders } = buildAndClassify(metas, myEmail);
  onEvent({ type: 'done', email: prof.emailAddress, messages: +prof.messagesTotal, fetched: metas.length, total: ids.length, totalSenders, senders: classified, saas: classified.filter((s) => s.saas), myName, ttfr: firstSnap, ms: ms() });

  // ── Prioritized full-body read (human-first queue) → content classification. ──
  if (stopped()) return;
  onEvent({ type: 'reading_bodies', budget: bodyBudget, ms: ms() });
  await deepBodyPass(gmail, classified, { budget: bodyBudget, onProgress: (d, t) => { if (d === t || d % 15 === 0) onEvent({ type: 'bodies', done: d, total: t, ms: ms() }); } });

  // ── MODEL entity-typing (replaces the static DOMAIN_TYPE/SAAS dicts). The model classifies each
  // sender's kind/company-type/saas/personal-provider ONCE; a learned cache persists it forever, so
  // the "dictionary" is model-populated + snowballs instead of being hardcoded — and it knows the
  // long tail no fixed list could (BoursoBank → bank). Bounded to the senders we actually display. ──
  if (!stopped()) {
    onEvent({ type: 'typing', ms: ms() });
    try {
      const { classifyEntities, applyEntityTypes } = await import('../../../poc/context-genesis/entityType.mjs');
      const toType = [...classified].sort((a, b) => (b.inbound + b.outbound) - (a.inbound + a.outbound)).slice(0, DEPTH.typeTopN);
      const types = await classifyEntities(toType, { onProgress: (d, t) => { if (d === t || d % 30 === 0) onEvent({ type: 'typed', done: d, total: t, ms: ms() }); } });
      applyEntityTypes(classified, types);
    } catch (e) { onEvent({ type: 'typing_skipped', message: String(e?.message || e), ms: ms() }); }
  }

  // ── Tier 2: real ML refinement (embeddings) — now on FULL BODY content for the human
  // senders, snippet for the rest. Re-classify, flag dead-ends, cluster merges. ──
  if (stopped()) return;
  let finalSenders = classified; // survives even if refinement degrades → deep passes still run
  let identityResult = {};       // fed into the final synthesis
  onEvent({ type: 'refining', ms: ms() });
  try {
    const { senders: refined, clusters, topics, bucketDefs, vectors, ml } = await refineSenders(classified);
    if (ml && !stopped()) {
      // Area = emergent topic; bucket/badges/noise = facts on the node.
      const final = refined.map((s) => ({ ...s, bucket: s.mlBucket || s.bucket, area: s.mlArea || s.area }));
      finalSenders = final;
      onEvent({ type: 'refined', senders: final, clusters, topics, bucketDefs, saas: final.filter((x) => x.saas), deadEnds: final.filter((x) => x.deadEnd).length, ms: ms() });
      // Persist the Context Object → local SQLite + sqlite-vec (entities + 768-d vectors + topics).
      try {
        const { openStore, persistContext } = await import('../../../poc/context-genesis/store.mjs');
        const db = openStore();
        const res = persistContext(db, workspace, final, vectors, topics, { account: prof.emailAddress, messages: +prof.messagesTotal });
        db.close();
        onEvent({ type: 'persisted', entities: res.entities, vectors: res.vectors, db: res.db, ms: ms() });
      } catch (e) { onEvent({ type: 'persist_skipped', message: String(e?.message || e), ms: ms() }); }

      // Owner identity ("model of you") — needs MORE than headers: digital footprint from the
      // senders + job/employer/location reasoned from the owner's own SENT-mail bodies.
      try {
        const { extractIdentity } = await import('./genesis-identity.mjs');
        const identity = await extractIdentity({ gmail, senders: final, saas: final.filter((x) => x.saas), myEmail, myName });
        identityResult = identity;
        if (!stopped()) onEvent({ type: 'identity', identity, ms: ms() });
      } catch (e) { onEvent({ type: 'identity_skipped', message: String(e?.message || e), ms: ms() }); }
    }
  } catch (e) {
    onEvent({ type: 'refine_skipped', message: String(e?.message || e), ms: ms() });
  }

  // ── DEEP RESEARCH — now part of the DEFAULT sequence, streamed progressively. ──
  // The header pass alone is shallow; the real context comes from these passes, which used to
  // be optional buttons. They run server-side IN SEQUENCE (no client-side parallel fan-out that
  // hammers Gmail), fastest-win first so panels fill live: relationships (who each contact is to
  // you) → documents (your PDFs) → investigation (companies · clients · landlord via targeted
  // searches + evidence chaining + the snowball facts store). Cached reads make this cheap.
  let store; let deepen = {}; let investigation = { facts: [], findings: [] }; let documents = {}; let threadIntents = [];
  try { const { openStore } = await import('../../../poc/context-genesis/store.mjs'); store = openStore(); } catch { /* investigation degrades to no-persistence */ }

  if (!stopped()) {
    onEvent({ type: 'deepening', ms: ms() });
    try {
      const { deepenContext } = await import('./genesis-deep.mjs');
      deepen = await deepenContext({ gmail, senders: finalSenders, myName, topN: DEPTH.relationshipContacts, perContact: DEPTH.threadsPerContact });
      if (!stopped()) onEvent({ type: 'relationships', ...deepen, ms: ms() });
    } catch (e) { onEvent({ type: 'relationships_skipped', message: String(e?.message || e), ms: ms() }); }
  }

  // ── THREAD INTENT — direction/act/state/valence/waiting-on per recent thread → the "needs your
  // attention" read. Structural axes are free (from the metas we already have); one batched model
  // read does act/state/valence. Becomes interaction edges in the graph. ──
  if (!stopped()) {
    onEvent({ type: 'reading_intent', ms: ms() });
    try {
      const { classifyThreadIntents } = await import('../../../poc/context-genesis/intent.mjs');
      // human-vs-service from the MODEL's typing (role 'person' / .human), so automated "action
      // required" notifications rank below a person waiting on you — no static no-reply list.
      const humans = new Set(classified.filter((s) => s.role === 'person' || s.human).flatMap((s) => [s.email, ...(s.emails || [])]).filter(Boolean));
      threadIntents = await classifyThreadIntents({ metas, myEmail, now: Date.now(), isHuman: (e) => humans.has(e) });
      if (!stopped()) onEvent({ type: 'thread_intent', threads: threadIntents.slice(0, 30), ms: ms() });
    } catch (e) { onEvent({ type: 'thread_intent_skipped', message: String(e?.message || e), ms: ms() }); }
  }

  if (!stopped()) {
    onEvent({ type: 'scanning_docs', ms: ms() });
    try {
      const { scanDocuments } = await import('../../../poc/context-genesis/attachments.mjs');
      documents = await scanDocuments(gmail, { limit: DEPTH.documents });
      if (!stopped()) onEvent({ type: 'documents', ...documents, ms: ms() });
    } catch (e) { onEvent({ type: 'documents_skipped', message: String(e?.message || e), ms: ms() }); }
  }

  if (!stopped()) {
    onEvent({ type: 'investigating', ms: ms() });
    try {
      const { investigate } = await import('../../../poc/context-genesis/investigate.mjs');
      investigation = await investigate(gmail, { workspace, db: store, readN: DEPTH.investigateReadN });
      if (!stopped()) onEvent({ type: 'investigation', ...investigation, ms: ms() });
    } catch (e) { onEvent({ type: 'investigation_skipped', message: String(e?.message || e), ms: ms() }); }
  }

  // ── COMPANIES — a founder has MORE THAN ONE. Gather every signal (send-as identities · pitch
  // decks · bank holders · co-founders' orgs) and enumerate ALL the owner's ventures, not just the
  // one the bank chase happened to find. ──
  let companies = { companies: [] };
  if (!stopped()) {
    onEvent({ type: 'detecting_companies', ms: ms() });
    try {
      const { detectCompanies } = await import('../../../poc/context-genesis/companies.mjs');
      companies = await detectCompanies({ gmail, myEmail, myName, documents, deepen, facts: investigation.facts || [] });
      if (!stopped()) onEvent({ type: 'companies', ...companies, ms: ms() });
    } catch (e) { onEvent({ type: 'companies_skipped', message: String(e?.message || e), ms: ms() }); }
  }

  // ── GROUPS — cluster the co-participation graph (who appears on threads together) into emergent,
  // TYPED groups (household/school · venture · client · vendor). Pure metadata already fetched — no
  // API. This is the layer that turns "I classified each sender" into "I see the groups in your life". ──
  let groups = { groups: [] };
  if (!stopped()) {
    try {
      const { buildGroups, nameGroups } = await import('../../../poc/context-genesis/graph.mjs');
      groups = buildGroups({ metas, senders: finalSenders, myEmail, myName, ownDomains: companies.ownDomains || [] });
      groups.groups = await nameGroups({ groups: groups.groups, deepen, companies: companies.companies });
      if (!stopped()) onEvent({ type: 'groups', ...groups, ms: ms() });
    } catch (e) { onEvent({ type: 'groups_skipped', message: String(e?.message || e), ms: ms() }); }
  }

  // ── PROFILE — projected from the resolved graph (entities + bi-temporal edges + edge-buckets) and
  // narrated. ONE source of truth, ONE read, ONE thin prose pass. The synthesis-reconcile layer that
  // re-reasoned the profile from 9 scattered conclusions is GONE. ──
  if (!stopped()) {
    try {
      const { projectProfile } = await import('../../../poc/context-genesis/graph-build.mjs');
      const profile = await projectProfile({ owner: { email: myEmail, name: myName }, senders: finalSenders, deepen, companies: companies.companies, investigation, identity: identityResult, groups: groups.groups, documents, threadIntents });
      if (profile && !stopped()) onEvent({ type: 'profile', profile, ms: ms() });
    } catch (e) { onEvent({ type: 'profile_skipped', message: String(e?.message || e), ms: ms() }); }
  }

  try { store?.close(); } catch { /* ignore */ }
  if (!stopped()) onEvent({ type: 'complete', ms: ms() });
}
