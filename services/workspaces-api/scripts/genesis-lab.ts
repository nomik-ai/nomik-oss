#!/usr/bin/env tsx
/* eslint-disable no-console */
// ───────────────────────────────────────────────────────────────────────────────────────────────
// genesis-lab — run the PRODUCTION Context Genesis engine over a cached mailbox and print, so the
// heuristics can be iterated on WITHOUT the live stack, the DB, OAuth, or the web UI.
//
// The engine (modules/context/{domain,application}) is pure TS. RECORD your real mailbox ONCE
// (`fetch`, below), then REPLAY the cached snapshot through each stage offline — zero Gmail calls,
// no rate limits, deterministic. A "mock system" backed by your own inbox. Edit a heuristic, re-run,
// see the diff. Stages: classify senders → dual-world tree → discovered contexts → entities →
// thread intent / needs-you → SaaS tools.  Full pipeline reference: docs/specs/CONTEXT-GENESIS-PIPELINE.md
//
//   pnpm --filter @agentworkspace/workspaces-api genesis:lab [stage] [opts]
//
//   RECORD (needs the service env — DATABASE_URL + the vault key). Gentle + RESUMABLE: it throttles,
//   checkpoints every batch, and on a Gmail quota wall it saves + tells you to re-run (it skips what's
//   already cached). Gmail bills quota PER MESSAGE even inside a batch — batching cuts round-trips, not
//   quota — so the only real defense against the per-minute limit is throttle + resume.
//     genesis:lab fetch --ws <id> [--window 1y] [--max 8000] [--batch 50] [--delay 1500] [--out <file>]
//       → pulls your real Gmail HEADERS via the connected binding → ~/.context-genesis/snapshot.json
//       --batch  ids per HTTP round-trip (≤50)   --delay  starting ms between batches (auto-eases on pressure)
//
//   REPLAY (offline, the default snapshot is picked up automatically):
//   stages: all (default) · senders · worlds · contexts · entities · intent · saas
//   opts:   --snapshot <f>   JSON array of Gmail messages OR MessageMeta[] (default ~/.context-genesis/snapshot.json)
//           --cache <path>   sqlite cache (legacy POC, table `msg`; default ~/.context-genesis/cache.db)
//           --owner <email>  the mailbox owner (else inferred / read from ~/.context-genesis/genesis.db)
//           --limit <n>      cap messages (faster iteration on a slice)
//           --json           machine output (for diffing / piping to an inspector UI)
// ───────────────────────────────────────────────────────────────────────────────────────────────

import os from 'node:os';
import path from 'node:path';
import { readFileSync, writeFileSync, mkdirSync, existsSync, unlinkSync } from 'node:fs';
import { createRequire } from 'node:module';

const nodeRequire = createRequire(import.meta.url);

import { buildSenderGraph } from '../src/modules/context/domain/SenderGraph';
import { DiscoverContexts } from '../src/modules/context/application/DiscoverContexts';
import { toThreadMetas } from '../src/modules/context/application/threadMetas';
import { classifyThreadIntents, rankNeedsYou, type ThreadInput } from '../src/modules/context/application/ThreadIntent';
import { discoverSaasTools } from '../src/modules/context/application/SaasDiscovery';
import { deriveEntities } from '../src/modules/context/application/GenesisGraphPersistence';
import type { MessageMeta, SenderProfile } from '../src/modules/context/domain/sweep';

// ── tiny ANSI (no deps) ──────────────────────────────────────────────────────
const C = {
  b: (s: string) => `\x1b[1m${s}\x1b[0m`, dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
  g: (s: string) => `\x1b[32m${s}\x1b[0m`, y: (s: string) => `\x1b[33m${s}\x1b[0m`,
  c: (s: string) => `\x1b[36m${s}\x1b[0m`, m: (s: string) => `\x1b[35m${s}\x1b[0m`, r: (s: string) => `\x1b[31m${s}\x1b[0m`,
};
const h = (t: string): void => console.log('\n' + C.b(C.c('── ' + t + ' ' + '─'.repeat(Math.max(2, 58 - t.length)))));

// ── args ─────────────────────────────────────────────────────────────────────
const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const has = (name: string): boolean => argv.includes(name);
const STAGES = ['all', 'senders', 'worlds', 'contexts', 'entities', 'intent', 'saas', 'fetch'] as const;
type Stage = (typeof STAGES)[number];
const stage = (argv.find((a) => !a.startsWith('--') && STAGES.includes(a as Stage)) as Stage) ?? 'all';
const HOME = path.join(os.homedir(), '.context-genesis');
const DEFAULT_SNAPSHOT = path.join(HOME, 'snapshot.json'); // `fetch` writes here; the stages replay it
const cachePath = flag('--cache') ?? path.join(HOME, 'cache.db');
const snapshotPath = flag('--snapshot') ?? (existsSync(DEFAULT_SNAPSHOT) ? DEFAULT_SNAPSHOT : undefined);
const limit = flag('--limit') ? Number(flag('--limit')) : Infinity;
const asJson = has('--json');

// ── load the mailbox snapshot (sqlite cache OR a JSON file) ──────────────────
function gmailToMeta(m: any): MessageMeta {
  if (m.headers && !m.payload) return m as MessageMeta; // already a MessageMeta
  const headers: Record<string, string> = {};
  for (const hd of m.payload?.headers ?? []) if (hd?.name) headers[String(hd.name).toLowerCase()] = String(hd.value ?? '');
  return { id: m.id, threadId: m.threadId, internalDate: Number(m.internalDate || 0), headers, snippet: m.snippet || '' };
}

function loadMetas(): { metas: MessageMeta[]; owner: string } {
  if (snapshotPath) {
    const raw = JSON.parse(readFileSync(snapshotPath, 'utf8'));
    // `fetch` records the authoritative account on the snapshot, so the replay never guesses the owner
    // (a github-notification-heavy slice would otherwise infer the loudest sender as "you").
    const recorded = Array.isArray(raw) ? undefined : raw.account;
    const metas = (Array.isArray(raw) ? raw : raw.messages ?? []).map(gmailToMeta);
    return { metas, owner: (flag('--owner') ?? recorded ?? inferOwner(metas)).toLowerCase() };
  }
  // sqlite — the POC's `msg` table holds full Gmail messages (= metas: have threadId/snippet/internalDate)
  let DatabaseSync: any;
  try { ({ DatabaseSync } = nodeRequire('node:sqlite')); }
  catch { fail('node:sqlite unavailable — pass --snapshot <messages.json> instead (export your cache to JSON).'); }
  let db: any;
  try { db = new DatabaseSync(cachePath); }
  catch { fail(`no mailbox cache at ${cachePath}. Run a POC deep sweep first, or pass --snapshot <messages.json>.`); }
  const rows = (() => {
    try { return db.prepare('SELECT json FROM msg').all(); }
    catch { try { return db.prepare('SELECT json FROM thread').all().flatMap((r: any) => JSON.parse(r.json).messages ?? []); } catch { return []; } }
  })();
  const metas = rows.map((r: any) => gmailToMeta(typeof r === 'string' ? JSON.parse(r) : (r.json ? JSON.parse(r.json) : r)));
  let owner = flag('--owner') ?? '';
  if (!owner) { try { owner = new DatabaseSync(path.join(HOME, 'genesis.db')).prepare('SELECT account FROM sweep LIMIT 1').get()?.account ?? ''; } catch { /* ok */ } }
  return { metas, owner: (owner || inferOwner(metas)).toLowerCase() };
}

// owner = the address that most often SENT (the `from` you appear as) — best-effort when not provided.
function inferOwner(metas: MessageMeta[]): string {
  const tally = new Map<string, number>();
  for (const m of metas) { const e = parseEmail(m.headers?.from || ''); if (e) tally.set(e, (tally.get(e) ?? 0) + 1); }
  return [...tally.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? '';
}
function parseEmail(s: string): string {
  const m = s.match(/<([^>]+)>/); return (m ? m[1] : s).trim().toLowerCase();
}
function fail(msg: string): never { console.error(C.r('✗ ' + msg)); process.exit(1); }

// ── stages ───────────────────────────────────────────────────────────────────
function run(): void {
  let { metas, owner } = loadMetas();
  if (!metas.length) fail('no messages loaded.');
  if (Number.isFinite(limit)) metas = metas.slice(0, limit);
  if (!owner) fail('could not determine the mailbox owner — pass --owner <email>.');

  const now = Date.now();
  const graph = buildSenderGraph(metas, owner);
  const senders = graph.senders;
  const out: Record<string, unknown> = {};

  console.log(C.dim(`\n  owner: ${owner}  ·  messages: ${metas.length}  ·  senders: ${senders.length}  ·  stage: ${stage}`));

  if (stage === 'all' || stage === 'senders') out.senders = printSenders(senders);
  if (stage === 'all' || stage === 'worlds') out.worlds = printWorlds(senders);
  if (stage === 'all' || stage === 'contexts') out.contexts = printContexts(metas, senders, owner, graph.myName);
  if (stage === 'all' || stage === 'entities') out.entities = printEntities(senders, owner);
  if (stage === 'all' || stage === 'intent') out.intent = printIntent(metas, owner, senders);
  if (stage === 'all' || stage === 'saas') out.saas = printSaas(senders, now);

  if (asJson) console.log(JSON.stringify(out, null, 2));
}

function printSenders(senders: SenderProfile[]) {
  h('CLASSIFY — one verdict per sender (the 50–100× collapse)');
  const top = [...senders].sort((a, b) => b.priority - a.priority).slice(0, 30);
  for (const s of top) {
    const tags = [s.bucket, s.role, s.sensitivity !== 'normal' ? C.y(s.sensitivity) : '', s.bulk ? C.dim('bulk') : '', s.noise ? C.dim('noise') : '', s.replied ? C.g('↔') : ''].filter(Boolean).join(' ');
    console.log(`  ${C.b((s.name || s.email).slice(0, 28).padEnd(28))} ${C.dim(s.email.slice(0, 30).padEnd(30))} ${tags}`);
  }
  const c = { total: senders.length, personal: senders.filter((s) => s.bucket === 'personal').length, business: senders.filter((s) => s.bucket === 'business').length, noise: senders.filter((s) => s.noise).length };
  console.log(C.dim(`  → ${c.total} senders · ${c.personal} personal · ${c.business} business · ${c.noise} noise`));
  return c;
}

const branchOf = (s: SenderProfile): string =>
  s.sensitivity === 'sensitive' ? 'Private' : s.bulk ? 'Subscriptions' : s.sensitivity === 'financial' ? 'Finance' : s.role === 'person' ? 'People' : s.role === 'organization' ? 'Providers' : 'Other';

function printWorlds(senders: SenderProfile[]) {
  h('DUAL WORLD — Personal | Professional (the colouring of the same graph)');
  const worlds: Record<string, Record<string, string[]>> = { Personal: {}, Professional: {} };
  for (const s of senders.filter((x) => !x.noise)) {
    const w = s.bucket === 'personal' ? 'Personal' : 'Professional';
    (worlds[w][branchOf(s)] ??= []).push(s.name || s.domain || s.email);
  }
  for (const [w, branches] of Object.entries(worlds)) {
    console.log('  ' + C.b(w === 'Personal' ? C.m(w) : C.c(w)) + C.dim(`  (${Object.values(branches).flat().length})`));
    for (const [name, members] of Object.entries(branches).sort((a, b) => b[1].length - a[1].length))
      console.log(`    ${C.b(name.padEnd(16))} ${C.dim(String(members.length).padStart(3))}  ${members.slice(0, 5).join(' · ')}${members.length > 5 ? C.dim(` …+${members.length - 5}`) : ''}`);
  }
  return Object.fromEntries(Object.entries(worlds).map(([w, b]) => [w, Object.fromEntries(Object.entries(b).map(([k, v]) => [k, v.length]))]));
}

function printContexts(metas: MessageMeta[], senders: SenderProfile[], owner: string, myName: string) {
  h('DISCOVER CONTEXTS — communities from co-participation (no keywords, no LLM)');
  const summary = new DiscoverContexts().discover({
    metas: toThreadMetas(metas), myEmail: owner, myName,
    senders: senders.map((s) => ({ name: s.name, email: s.email, emails: s.emails })),
  });
  if (!summary.contexts.length) console.log(C.dim('  (no communities — try a wider --limit or window)'));
  for (const c of summary.contexts)
    console.log(`  ${C.b(c.label.slice(0, 24).padEnd(24))} ${C.dim(c.kind.padEnd(12))} ${C.dim('size')} ${String(c.size).padStart(3)}  ${C.dim('conf')} ${c.confidence.toFixed(2)}  ${C.dim(c.people.map((p) => p.name).slice(0, 4).join(' · '))}`);
  return summary.contexts.map((c) => ({ label: c.label, kind: c.kind, size: c.size, confidence: c.confidence }));
}

function printEntities(senders: SenderProfile[], owner: string) {
  h('ENTITIES — what the sweep persists as records (top by priority)');
  const drafts = deriveEntities(senders, owner);
  for (const d of drafts.slice(0, 25)) console.log(`  ${C.b(d.name.slice(0, 28).padEnd(28))} ${C.dim(d.objectType.padEnd(13))} ${C.dim(d.email)}  ${d.trust === 'known' ? C.g(d.trust) : C.dim(d.trust)}`);
  console.log(C.dim(`  → ${drafts.length} entities (${drafts.filter((d) => d.objectType === 'person').length} people · ${drafts.filter((d) => d.objectType === 'organization').length} orgs)`));
  return drafts.length;
}

function buildThreads(metas: MessageMeta[]): ThreadInput[] {
  const byThread = new Map<string, ThreadInput>();
  for (const m of metas) {
    const tid = m.threadId || m.id; const H = m.headers || {};
    const fromEmail = parseEmail(H.from || ''); if (!fromEmail) continue;
    let t = byThread.get(tid); if (!t) { t = { threadId: tid, messages: [] }; byThread.set(tid, t); }
    t.messages.push({ fromEmail, when: Number(m.internalDate || 0), subject: H.subject || '', snippet: m.snippet || '', bulk: !!(H['list-id'] || H['list-unsubscribe']) });
  }
  return [...byThread.values()];
}

function printIntent(metas: MessageMeta[], owner: string, senders: SenderProfile[]) {
  h('THREAD INTENT — what needs you, ranked (human reach-ins first, F5)');
  const human = new Set(senders.filter((s) => s.human).map((s) => s.email.toLowerCase()));
  const intents = classifyThreadIntents(buildThreads(metas), owner, Date.now(), { isHuman: (e) => human.has(e.toLowerCase()) });
  const r = rankNeedsYou(intents);
  const row = (t: { counterpartName: string; subject: string; idleDays: number; priority: number }) =>
    `  ${C.b((t.counterpartName || '?').slice(0, 22).padEnd(22))} ${(t.subject || '').slice(0, 46).padEnd(46)} ${C.dim(t.idleDays + 'd')}  ${C.dim('p' + t.priority.toFixed(1))}`;
  console.log(C.b('  ⏳ needs you — people'));
  r.needsYou.slice(0, 10).forEach((t) => console.log(row(t))); if (!r.needsYou.length) console.log(C.dim('    (none)'));
  console.log(C.b('  🤖 admin — automated'));
  r.admin.slice(0, 6).forEach((t) => console.log(row(t))); if (!r.admin.length) console.log(C.dim('    (none)'));
  return { needsYou: r.needsYou.length, admin: r.admin.length, waitingOnThem: r.waitingOnThem.length };
}

// ── fetch (record): pull the REAL mailbox metadata through the connected binding → cache to a file ──
// Run once with the service env (DATABASE_URL + the vault key); every later run replays the cache with
// ZERO Gmail calls — a "recorded mailbox" fixture of your own inbox. The cache lives under your home
// dir (never committed — it's your personal data).
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** First email-looking value across the binding's label / installed_for — the connected account. */
function pickEmail(...vals: unknown[]): string {
  for (const v of vals) {
    const s = typeof v === 'string' ? v : JSON.stringify(v ?? '');
    const m = s.match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i);
    if (m) return m[0].toLowerCase();
  }
  return '';
}

/** A Gmail quota / rate-limit signal. `listMessageIds` (googleapis) THROWS one of these; the batch
 *  metadata endpoint instead silently returns fewer messages — both are handled below. */
function isQuotaError(e: unknown): boolean {
  const err = e as { response?: { status?: number }; status?: number; code?: number; message?: string };
  const status = err?.response?.status ?? err?.status ?? err?.code;
  return status === 429 || status === 403 || /quota|rate.?limit|userRateLimit/i.test(String(err?.message ?? ''));
}
/** Honor a server `Retry-After` (seconds) when present — the provider knows when the window resets. */
function retryAfterMs(e: unknown): number | null {
  const h = (e as { response?: { headers?: Record<string, string> } })?.response?.headers?.['retry-after'];
  const s = Number(h);
  return Number.isFinite(s) && s > 0 ? s * 1000 : null;
}
/** Run a quota-throwing call (the LIST) with exponential backoff that honors Retry-After. Checkpoints
 *  via `onWait` before each sleep so a kill mid-backoff never loses progress. */
async function withBackoff<T>(fn: () => Promise<T>, label: string, onWait?: () => void): Promise<T> {
  let delay = 3000;
  for (let attempt = 0; ; attempt++) {
    try { return await fn(); }
    catch (e) {
      if (!isQuotaError(e) || attempt >= 6) throw e;
      const wait = retryAfterMs(e) ?? delay;
      console.log(C.y(`  ${label} rate-limited — waiting ${Math.round(wait / 1000)}s, retry ${attempt + 1}/6`));
      onWait?.();
      await sleep(wait);
      delay = Math.min(delay * 2, 90_000);
    }
  }
}

async function fetchAndCache(): Promise<void> {
  const wsId = flag('--ws');
  if (!wsId) fail('fetch needs --ws <workspaceId> — the workspace whose connected Gmail to record.');
  if (!process.env.DATABASE_URL) fail('fetch needs the service env — run e.g. `tsx --env-file=.env scripts/genesis-lab.ts fetch --ws <id>` from services/workspaces-api (DATABASE_URL + the vault key).');
  const window = flag('--window') ?? '1y';
  const max = flag('--max') ? Number(flag('--max')) : 8000;
  const out = flag('--out') ?? DEFAULT_SNAPSHOT;
  const batch = flag('--batch') ? Math.max(1, Number(flag('--batch'))) : 50;   // ids per HTTP batch (≤50 = one round-trip)
  const maxDelay = 8000;
  // Gmail's ceiling is ~50 messages/sec (250 quota units/s ÷ 5 per messages.get). A 50-id batch every
  // ~1.2s ≈ 42/s sits just under it. We HOLD this fast pace and only slow down on an ACTUAL rate-limit —
  // a partial batch (45/50) is normal (deleted/un-fetchable messages) and must NOT be read as pressure.
  let delay = flag('--delay') ? Math.max(0, Number(flag('--delay'))) : 1200;

  // RESUME — load whatever's already cached for this mailbox; we only fetch ids we don't have. A quota
  // hit therefore costs nothing on the next run: it picks up exactly where it stopped. The snapshot is a
  // wrapper {account, fetchedAt, count, messages} so the replay knows the real owner (not a guess).
  const prior = existsSync(out) ? JSON.parse(readFileSync(out, 'utf8')) : null;
  const metas: MessageMeta[] = (Array.isArray(prior) ? prior : prior?.messages ?? []) as MessageMeta[];
  const seen = new Set(metas.map((m) => m.id));
  const startCount = metas.length;
  let account = (Array.isArray(prior) ? '' : prior?.account) ?? '';
  mkdirSync(path.dirname(out), { recursive: true });

  // LOCK — refuse to run if another fetch is already writing this snapshot (concurrent runs race the
  // file + waste quota — that's how the count corrupted earlier). A stale lock (dead PID) is ignored.
  const lockPath = out + '.lock';
  if (existsSync(lockPath)) {
    const held = Number(readFileSync(lockPath, 'utf8').trim());
    let alive = false;
    try { process.kill(held, 0); alive = true; } catch { alive = false; }
    if (alive) fail(`another fetch is already writing ${out} (PID ${held}) — wait for it, or stop it first.`);
  }
  writeFileSync(lockPath, String(process.pid));
  process.on('exit', () => { // released on ANY exit (incl. fail()/quota wall), but only if it's ours
    try { if (existsSync(lockPath) && readFileSync(lockPath, 'utf8').trim() === String(process.pid)) unlinkSync(lockPath); } catch { /* ok */ }
  });

  const checkpoint = (): void => writeFileSync(out, JSON.stringify({ account, fetchedAt: new Date().toISOString(), count: metas.length, messages: metas }));

  const { Database } = await import('@nomik/platform');
  const { createGmailConnectorSource } = await import('../src/modules/context/infrastructure/GmailConnectorSource');
  const logger = { info() {}, warn() {}, error() {}, debug() {} } as any;
  const db = new Database(undefined, logger);

  console.log(C.dim(`  recording ${window} (target ${max}) of ws ${wsId}'s Gmail → ${out}`));
  if (startCount) console.log(C.dim(`  resuming — ${startCount} already cached`));
  console.log(C.dim(`  NOTE: Gmail bills quota PER MESSAGE even in a batch — batching cuts round-trips, not quota.`));
  console.log(C.dim(`        so we throttle (~${batch}/batch, adaptive pause) + checkpoint every batch + resume on a quota wall.`));

  let hitWall = false;
  await db.runInWorkspace({ workspaceId: wsId }, async () => {
    const b = await db.query<{ id: string; label: string | null; installed_for: Record<string, unknown> | null }>(
      `SELECT id, label, installed_for FROM workspace.connector_binding WHERE kind = 'google_workspace' AND status = 'active'
        AND workspace_id = current_setting('app.current_workspace', true)::uuid ORDER BY created_at DESC LIMIT 1`,
    );
    if (!b.rows[0]) fail('no active google_workspace binding in this workspace — connect Gmail on the /genesis page first.');
    // The mailbox owner — from the binding (the connected account email), so the replay never guesses it.
    account = pickEmail(b.rows[0].label, b.rows[0].installed_for) || account;
    if (account) console.log(C.dim(`  owner: ${account}`));
    const source = await createGmailConnectorSource(db, wsId, b.rows[0].id, logger);

    try {
      // ── 1. LIST the ids we still need (cheap — ~1 quota unit/page; throws on quota → backoff) ──
      const todo: string[] = [];
      const queued = new Set<string>();
      let pageToken: string | undefined;
      do {
        const page = await withBackoff(() => source.listMessageIds({ query: `newer_than:${window}`, pageSize: 500, pageToken }), 'list', checkpoint);
        for (const id of page.ids) if (!seen.has(id) && !queued.has(id)) { queued.add(id); todo.push(id); }
        pageToken = page.nextPageToken;
      } while (pageToken && seen.size + todo.length < max);
      const work = todo.slice(0, Math.max(0, max - seen.size));
      console.log(C.dim(`  ${seen.size} cached · ${work.length} new to fetch\n`));

      // ── 2. FETCH metadata, throttled + adaptive + checkpointed (the expensive part) ──
      for (let i = 0; i < work.length; i += batch) {
        const chunk = work.slice(i, i + batch);
        let got: MessageMeta[] = [];
        let rateLimited = false;
        for (let attempt = 0; attempt < 6; attempt++) {
          try { got = await source.getMetadata(chunk); }
          catch (e) { if (!isQuotaError(e)) throw e; got = []; }
          if (got.length) break;                       // got SOMETHING → not a wall (a partial batch is normal, not pressure)
          rateLimited = true;                          // ONLY an empty batch (or a thrown 429) is real rate pressure
          const wait = Math.min(90_000, 4000 * 2 ** attempt);
          console.log(C.y(`  rate-limited — waiting ${Math.round(wait / 1000)}s, retry ${attempt + 1}/6`));
          await sleep(wait);
        }
        if (!got.length) { hitWall = true; break; }    // gave up this batch → its ids stay un-cached → resume next run
        for (const m of got) if (!seen.has(m.id)) { metas.push(m); seen.add(m.id); }
        checkpoint();                                   // durable after EVERY batch
        if (rateLimited) delay = Math.min(maxDelay, delay + 500); // ease only after a REAL rate-limit; else hold the fast pace
        process.stderr.write(C.dim(`  ${metas.length} cached  (+${metas.length - startCount})  pace ${delay}ms      \r`));
        if (i + batch < work.length) await sleep(delay);
      }
    } catch (e) {
      // Any non-recoverable error AFTER progress → checkpoint + treat as a resumable wall, never a data-loss crash.
      hitWall = true;
      console.log(C.y(`\n  stopped: ${(e as Error)?.message ?? e}`));
    }
  });

  checkpoint();
  try { await (db as any).close?.(); } catch { /* ok */ }
  const added = metas.length - startCount;
  if (hitWall) {
    console.log(C.y(`\n  ⏸ hit the Gmail quota wall — saved ${metas.length} (+${added}) → ${out}`));
    console.log(C.dim(`  re-run the SAME command in ~a minute; it resumes from the cache (skips the ${metas.length} already fetched).`));
  } else {
    console.log(C.g(`\n  ✓ cached ${metas.length} messages (+${added}) → ${out}`));
  }
  console.log(C.dim('  now: pnpm genesis:lab            (replays this snapshot — zero Gmail calls, no rate limits)'));
}

function printSaas(senders: SenderProfile[], now: number) {
  h('SAAS — the tools you pay for (active vs dormant · connectable)');
  const tools = discoverSaasTools(senders, now);
  for (const t of tools.slice(0, 25))
    console.log(`  ${C.b(t.name.slice(0, 22).padEnd(22))} ${t.status === 'active' ? C.g('active ') : C.y('dormant')}  ${t.connectorKind ? C.c('→ ' + t.connectorKind) : C.dim('no connector')}  ${C.dim(t.lastSeenDays + 'd')}`);
  console.log(C.dim(`  → ${tools.length} tools · ${tools.filter((t) => t.status === 'dormant').length} dormant ("still charging you?") · ${tools.filter((t) => t.connectorKind).length} connectable`));
  return tools.map((t) => ({ name: t.name, status: t.status, connectorKind: t.connectorKind }));
}

async function main(): Promise<void> {
  if (stage === 'fetch') { await fetchAndCache(); return; } // record the real mailbox → cache
  run(); // replay the cache through the engine — zero Gmail calls
}
main().catch((e) => fail(e instanceof Error ? e.message : String(e)));
