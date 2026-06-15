// Context Genesis — local dev server for the interactive POC UI.
//   cd services/workspaces-api && node --env-file=.env scripts/genesis-server.mjs
// Serves the standalone web app (poc/context-genesis/web/index.html) and an SSE
// endpoint /api/sweep that streams the live sweep against the connected mailbox.

import http from 'node:http';
import { promises as fs, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runSweep, digSender } from './genesis-engine.mjs';
import { embed } from './genesis-ml.mjs';
import { DEPTH } from '../../../poc/context-genesis/depth.mjs';

// Lazy SQLite+sqlite-vec store (needs --experimental-sqlite; loaded on first /api/search).
let _store, _db;
async function getStore() { if (!_db) { _store = await import('../../../poc/context-genesis/store.mjs'); _db = _store.openStore(); } return { s: _store, db: _db }; }

const dir = path.dirname(fileURLToPath(import.meta.url));
const UI = path.resolve(dir, '../../../poc/context-genesis/web/index.html');
const PORT = Number(process.env.GENESIS_PORT || 4505);
const DEFAULT_WS = process.env.GENESIS_WS || '41ffd4c0-abba-4f70-8fad-467cc8059449';

// ── WIKI BUILD MANAGER — the build is heavy (PDF parsing blocks the event loop), so it runs in its
// OWN CHILD PROCESS. The server only spawns it + reads a tiny status file → it stays responsive to
// the page's polls even while a build runs. The child writes the wiki cache on completion. ──
const WIKI_SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'genesis-wiki.mjs');
const wikiStatusFile = (ws) => path.join(os.homedir(), '.context-genesis', `wiki-status-${ws}.json`);
let wikiChild = null;
function spawnWikiBuild(workspace) {
  if (wikiChild && wikiChild.exitCode === null && !wikiChild.killed) return false; // already running
  try { mkdirSync(path.dirname(wikiStatusFile(workspace)), { recursive: true }); writeFileSync(wikiStatusFile(workspace), JSON.stringify({ running: true, phase: 'start', startedAt: Date.now() })); } catch { /* */ }
  wikiChild = spawn(process.execPath, ['--experimental-sqlite', WIKI_SCRIPT, workspace], { env: process.env, stdio: 'ignore' });
  wikiChild.on('exit', () => { wikiChild = null; });
  return true;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  res.setHeader('Access-Control-Allow-Origin', '*'); // allow the wiki page to call us even when opened as a file://

  if (url.pathname === '/api/sweep') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    req.setTimeout(0); res.setTimeout(0); // the full sweep runs minutes — don't let Node's default request timeout cut the stream
    const workspace = url.searchParams.get('workspace') || DEFAULT_WS;
    const max = Number(url.searchParams.get('max') || DEPTH.maxMessages);
    const window = url.searchParams.get('window') || DEPTH.window;
    const bodyBudget = Number(url.searchParams.get('bodies') || DEPTH.bodies); // how many human senders get a full-body read
    // STOP/RESET in the UI close the EventSource → 'close' fires → abort → the sweep
    // halts (stops paging + launching batches) so we don't keep hitting Gmail.
    const controller = new AbortController();
    req.on('close', () => controller.abort());
    const send = (o) => { if (!controller.signal.aborted) res.write(`data: ${JSON.stringify(o)}\n\n`); };
    const hb = setInterval(() => { if (!controller.signal.aborted) res.write(': hb\n\n'); }, 12000); // keep-alive through silent deep phases
    try { await runSweep({ workspace, max, window, bodyBudget, onEvent: send, signal: controller.signal }); }
    catch (e) { if (!controller.signal.aborted) send({ type: 'error', message: String(e?.message || e) }); }
    clearInterval(hb);
    res.end();
    return;
  }

  if (url.pathname === '/api/investigate') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    const workspace = url.searchParams.get('workspace') || DEFAULT_WS;
    try {
      const { loadGmailClient } = await import('./genesis-engine.mjs');
      const { investigate } = await import('../../../poc/context-genesis/investigate.mjs');
      const { db } = await getStore();
      const { gmail } = await loadGmailClient(workspace);
      res.end(JSON.stringify(await investigate(gmail, { workspace, db, readN: Number(url.searchParams.get('n') || 6) })));
    } catch (e) { res.end(JSON.stringify({ error: String(e?.message || e) })); }
    return;
  }

  if (url.pathname === '/api/documents') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    const workspace = url.searchParams.get('workspace') || DEFAULT_WS;
    const limit = Number(url.searchParams.get('n') || 20);
    try {
      const { loadGmailClient } = await import('./genesis-engine.mjs');
      const { scanDocuments } = await import('../../../poc/context-genesis/attachments.mjs');
      const { gmail } = await loadGmailClient(workspace);
      res.end(JSON.stringify(await scanDocuments(gmail, { limit })));
    } catch (e) { res.end(JSON.stringify({ error: String(e?.message || e) })); }
    return;
  }

  if (url.pathname === '/api/deepen') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    const workspace = url.searchParams.get('workspace') || DEFAULT_WS;
    const topN = Number(url.searchParams.get('n') || 24);          // how many contacts to deep-read
    const perContact = Number(url.searchParams.get('depth') || 3);  // how many emails per contact
    try {
      const { s, db } = await getStore();
      const ctx = s.latest(db, workspace);
      if (!ctx || !ctx.senders?.length) { res.end(JSON.stringify({ error: 'no sweep yet — run a sweep first' })); return; }
      const { loadGmailClient } = await import('./genesis-engine.mjs');
      const { deepenContext } = await import('./genesis-deep.mjs');
      const { gmail } = await loadGmailClient(workspace);
      res.end(JSON.stringify(await deepenContext({ gmail, senders: ctx.senders, topN, perContact })));
    } catch (e) { res.end(JSON.stringify({ error: String(e?.message || e) })); }
    return;
  }

  if (url.pathname === '/api/search') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    const workspace = url.searchParams.get('workspace') || DEFAULT_WS;
    const q = url.searchParams.get('q') || '';
    try { const { s, db } = await getStore(); const [v] = await embed([q]); res.end(JSON.stringify({ results: s.search(db, workspace, v, 12) })); }
    catch (e) { res.end(JSON.stringify({ error: String(e?.message || e), results: [] })); }
    return;
  }
  if (url.pathname === '/api/latest') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    try { const { s, db } = await getStore(); res.end(JSON.stringify(s.latest(db, url.searchParams.get('workspace') || DEFAULT_WS) || {})); }
    catch (e) { res.end(JSON.stringify({ error: String(e?.message || e) })); }
    return;
  }

  // ── the "what needs you" inbox, read live from the persisted identity graph ──
  if (url.pathname === '/api/inbox') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    try {
      const gs = await import('../../../poc/context-genesis/graphstore.mjs');
      const g = gs.openGraph();
      const all = gs.waitingOnYou(g);
      const out = {
        stats: gs.graphStats(g),
        people: all.filter((w) => w.counterparty_kind === 'person'),
        admin: all.filter((w) => w.counterparty_kind !== 'person'),
        entities: gs.topEntities(g, 12),
      };
      g.close();
      res.end(JSON.stringify(out));
    } catch (e) { res.end(JSON.stringify({ error: String(e?.message || e) })); }
    return;
  }
  if (url.pathname === '/inbox') {
    try {
      const html = await fs.readFile(path.resolve(dir, '../../../poc/context-genesis/web/inbox.html'), 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(html);
    } catch (e) { res.writeHead(500); res.end('inbox.html not found: ' + e.message); }
    return;
  }

  // last built wiki, served instantly (no rebuild)
  if (url.pathname === '/api/wiki/cached') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    try { const { readCachedWiki } = await import('./genesis-wiki.mjs'); res.end(JSON.stringify({ wiki: readCachedWiki(url.searchParams.get('workspace') || DEFAULT_WS) })); }
    catch (e) { res.end(JSON.stringify({ error: String(e?.message || e) })); }
    return;
  }
  // poll-based controls: rebuild (spawns a child process) · status (reads the file) · stop (kills it)
  if (url.pathname === '/api/wiki/rebuild') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    const started = spawnWikiBuild(url.searchParams.get('workspace') || DEFAULT_WS);
    res.end(JSON.stringify({ started }));
    return;
  }
  if (url.pathname === '/api/wiki/status') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    let st = { running: false, phase: null };
    try { st = JSON.parse(readFileSync(wikiStatusFile(url.searchParams.get('workspace') || DEFAULT_WS), 'utf8')); } catch { /* no build yet */ }
    res.end(JSON.stringify(st));
    return;
  }
  if (url.pathname === '/api/wiki/stop') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    const ws = url.searchParams.get('workspace') || DEFAULT_WS;
    try { wikiChild?.kill('SIGTERM'); } catch { /* */ }
    try { writeFileSync(wikiStatusFile(ws), JSON.stringify({ running: false, phase: 'stopped' })); } catch { /* */ }
    res.end(JSON.stringify({ stopped: true }));
    return;
  }
  // ── the WIKI: stream the full consolidated Wikipedia-style page as it builds ──
  if (url.pathname === '/api/wiki') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    req.setTimeout(0); res.setTimeout(0); // long build — never cut by Node's default request timeout
    const workspace = url.searchParams.get('workspace') || DEFAULT_WS;
    const controller = new AbortController();
    req.on('close', () => controller.abort());
    const send = (o) => { if (!controller.signal.aborted) res.write(`data: ${JSON.stringify(o)}\n\n`); };
    const hb = setInterval(() => { if (!controller.signal.aborted) res.write(': hb\n\n'); }, 12000); // keep the stream alive through the slow (silent) phases
    try { const { buildWiki } = await import('./genesis-wiki.mjs'); await buildWiki({ workspace, onEvent: send, signal: controller.signal }); }
    catch (e) { if (!controller.signal.aborted) send({ type: 'error', message: String(e?.message || e) }); }
    clearInterval(hb);
    res.end();
    return;
  }
  if (url.pathname === '/wiki') {
    try {
      const html = await fs.readFile(path.resolve(dir, '../../../poc/context-genesis/web/wiki.html'), 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(html);
    } catch (e) { res.writeHead(500); res.end('wiki.html not found: ' + e.message); }
    return;
  }

  if (url.pathname === '/api/dig') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    const workspace = url.searchParams.get('workspace') || DEFAULT_WS;
    const sender = url.searchParams.get('sender') || '';
    try { res.end(JSON.stringify(await digSender(workspace, sender, { limit: Number(url.searchParams.get('limit') || 8) }))); }
    catch (e) { res.end(JSON.stringify({ error: String(e?.message || e) })); }
    return;
  }

  try {
    const html = await fs.readFile(UI, 'utf8');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  } catch (e) {
    res.writeHead(500); res.end('UI file not found: ' + e.message);
  }
});
server.requestTimeout = 0; server.headersTimeout = 0; server.timeout = 0; // long SSE builds (sweep · wiki) must not hit Node's 5-min default
server.listen(PORT, () => {
  console.log(`\n  Context Genesis — interactive POC`);
  console.log(`  → http://localhost:${PORT}   (workspace ${DEFAULT_WS})  ·  /wiki  /inbox\n`);
});
