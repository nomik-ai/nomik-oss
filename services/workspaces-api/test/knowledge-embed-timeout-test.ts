#!/usr/bin/env tsx
// Embedding-fetch timeout contract test — the SOURCE-side fix for the workspaces-api DB pool leak
// (register: TL-workspaces-api-db-pool-leak-on-hung-runInWorkspace).
//
// THE BUG IT LOCKS: GET /knowledge/search runs under workspaceContext(db) (a workspace-scoped DB
// client released only when the response finishes), and its one awaited step embeds the query.
// Both fetch() calls in EmbeddingService had no AbortSignal, so a saturated/hung embedding endpoint
// (Ollama under concurrent fleet load; a hosted provider hanging the socket) left the fetch pending
// forever → search.execute never resolves → the handler never responds → the scoped client is pinned
// until the platform reaper destroys it. Under a live squad probe this fired 184 reaps, all naming
// `GET /workspaces/:id/knowledge/search`.
//
// THE FIX: both fetches now carry `signal: AbortSignal.timeout(cfg.timeoutMs)` (default 10s,
// EMBED_TIMEOUT_MS override). On a hang the fetch aborts → embed() catches → falls back to local or
// returns null → the handler ALWAYS responds → the scoped client ALWAYS releases. The reaper becomes
// a never-fires backstop.
//
// This gate reproduces the hang deterministically with a server that accepts the connection but never
// answers, and asserts embed() settles within the timeout (not the pre-fix forever). No DB, no live
// stack — so it can't be flaked by a sibling restarting the service.
//
// Usage: tsx test/knowledge-embed-timeout-test.ts   (or: pnpm test:embed-timeout)

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { EmbeddingService } from '../src/modules/knowledge/infrastructure/EmbeddingService';

let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) console.log(`  ✅ ${name}`);
  else { console.error(`  ❌ ${name}`, extra ?? ''); failures++; }
};

// Silent logger stub — the service only calls .warn/.debug on a leg failure.
const logger: any = { warn() {}, debug() {}, info() {}, error() {} };

// A server that ACCEPTS the socket and NEVER responds — the exact pre-fix hang (a saturated Ollama
// holding the request open). The held sockets are destroyed in cleanup so the test exits.
function hangServer(): Promise<{ url: string; close: () => void }> {
  const sockets = new Set<import('node:net').Socket>();
  const server = http.createServer((_req, _res) => { /* never write, never end */ });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}/api/embeddings`,
        close: () => { for (const s of sockets) s.destroy(); server.close(); }
      });
    });
  });
}

// A server that responds with a valid Ollama-shaped embedding — the happy path (proves the timeout
// doesn't break normal use) and the fallback target.
function okServer(dims = 768): Promise<{ url: string; close: () => void }> {
  const server = http.createServer((_req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ embedding: Array.from({ length: dims }, () => 0.01) }));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({ url: `http://127.0.0.1:${port}/api/embeddings`, close: () => server.close() });
    });
  });
}

(async () => {
  const TIMEOUT = 300; // ms — short so the test is fast; the prod default is 10s
  const MARGIN = 4000; // generous ceiling: a bounded call must beat this; a hung one never would

  // ── Case 1: local leg hangs (no OpenAI key) — the exact probe scenario ───────────────────────
  {
    const hung = await hangServer();
    const svc = new EmbeddingService(logger, { ollamaUrl: hung.url, timeoutMs: TIMEOUT });
    const t0 = Date.now();
    const vec = await svc.embedQuery('overdue invoices past due'); // no openaiApiKey → local leg only
    const elapsed = Date.now() - t0;
    hung.close();
    check('local hang ABORTS (does not hang forever)', elapsed < MARGIN, `elapsed=${elapsed}ms`);
    check('local hang settles AT/AFTER the timeout', elapsed >= TIMEOUT - 50, `elapsed=${elapsed}ms`);
    check('local hang degrades to null (FTS still works)', vec === null, vec === null ? '' : `len=${(vec as number[])?.length}`);
  }

  // ── Case 2: happy path still works (timeout doesn't break normal embeds) ─────────────────────
  {
    const ok = await okServer(768);
    const svc = new EmbeddingService(logger, { ollamaUrl: ok.url, timeoutMs: TIMEOUT });
    const t0 = Date.now();
    const vec = await svc.embedQuery('overdue invoices past due');
    const elapsed = Date.now() - t0;
    ok.close();
    check('happy path returns a vector', Array.isArray(vec) && vec!.length === 768, `vec=${Array.isArray(vec) ? vec!.length : vec}`);
    check('happy path is fast (well under timeout)', elapsed < TIMEOUT, `elapsed=${elapsed}ms`);
  }

  // ── Case 3: hosted hangs → falls back to a working local, still bounded ──────────────────────
  // The worst realistic case: a keyed workspace whose hosted provider hangs. The fix must bound the
  // hosted leg AND let the fallback produce a vector — so the handler still responds with a result.
  {
    const hungHosted = await hangServer();
    const okLocal = await okServer(768);
    const svc = new EmbeddingService(logger, { openaiUrl: hungHosted.url, ollamaUrl: okLocal.url, timeoutMs: TIMEOUT });
    const t0 = Date.now();
    const vec = await svc.embedQuery('overdue invoices past due', { openaiApiKey: 'sk-test-key' });
    const elapsed = Date.now() - t0;
    hungHosted.close();
    okLocal.close();
    check('hosted hang ABORTS then falls back', elapsed < MARGIN, `elapsed=${elapsed}ms`);
    check('fallback yields the local vector', Array.isArray(vec) && vec!.length === 768, `vec=${Array.isArray(vec) ? vec!.length : vec}`);
  }

  console.log(failures ? `\n❌ ${failures} check(s) failed` : '\n✅ embedding-timeout contract holds — a hung embed can no longer pin a scoped DB client');
  process.exit(failures ? 1 : 0);
})();
