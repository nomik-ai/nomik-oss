#!/usr/bin/env node
// WS6 acceptance — "both hosted and local embedding paths exercise", post-redesign.
// EmbeddingService is SINGLE-COMPUTE, local-first (see its header): ONE vector per
// call — hosted (OpenAI, native 1536) only when the workspace key is present,
// otherwise the free local leg (Ollama, native 768). Hosted failure falls back to
// local; both failing → null (the write/query degrades to FTS). D-BUG-2: vectors
// return at NATIVE dims — never zero-padded — and the repo routes by length.
// (The prior dual-write contract — both providers per call — was retired as wasted
// compute; this file replaced embedding-dual-write-test.mjs when that landed.)
//
// Imports the COMPILED EmbeddingService from workspaces-api/dist (the same artifact
// CI builds). Two tiny in-process HTTP servers mock OpenAI /v1/embeddings + Ollama
// /api/embeddings — no real provider keys, no network.
//
// Run order in CI: build workspaces-api (the step above this gate does it) so the
// dist exists. Locally the same.
//
// Usage: pnpm --filter @nomik/platform run test:embedding-single-compute

import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..', '..', '..');
const DIST = `${REPO}/services/workspaces-api/dist/modules/knowledge/infrastructure/EmbeddingService.js`;

const { EmbeddingService, composeItemText } = await import(DIST);

const silentLogger = { warn() {}, debug() {}, info() {}, error() {} };

let failures = 0;
function check(name, cond, extra) {
  if (cond) console.log(`  ✅ ${name}`);
  else { console.error(`  ❌ ${name}`, extra ?? ''); failures++; }
}

// Mock HTTP server recording each request. `mode`:
//   'ok'        → 200 with `payloadOk`
//   'error'     → 500 with no body (provider outage)
//   'malformed' → 200 but no vector (catch-all guard)
function mockServer(mode, payloadOk) {
  const hits = [];
  let lastAuth = null;
  const server = createServer((req, res) => {
    let buf = '';
    req.on('data', (c) => { buf += c; });
    req.on('end', () => {
      lastAuth = req.headers['authorization'] || null;
      hits.push({ method: req.method, path: req.url, body: buf });
      if (mode === 'error') { res.writeHead(500); res.end(); return; }
      if (mode === 'malformed') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); return; }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payloadOk));
    });
  });
  return new Promise((res) => server.listen(0, '127.0.0.1', () => {
    const port = server.address().port;
    res({ url: `http://127.0.0.1:${port}`, hits, getLastAuth: () => lastAuth, close: () => new Promise((r) => server.close(r)) });
  }));
}

// Native-dim vectors with distinguishing first-element signatures.
const HOSTED_DIMS = 1536; // OpenAI text-embedding-3-small
const LOCAL_DIMS = 768;   // Ollama nomic-embed-text
const OPENAI_VEC = Array.from({ length: HOSTED_DIMS }, (_, i) => (i === 0 ? 0.42 : 0));
const OLLAMA_VEC = Array.from({ length: LOCAL_DIMS }, (_, i) => (i === 0 ? 0.99 : 0));

function makeSvc(openai, ollama) {
  return new EmbeddingService(silentLogger, {
    openaiUrl: `${openai.url}/v1/embeddings`,
    ollamaUrl: `${ollama.url}/api/embeddings`,
  });
}

console.log('▶ 1) Keyed workspace — hosted leg ONLY (single-compute, native 1536)');
{
  const openai = await mockServer('ok', { data: [{ embedding: OPENAI_VEC }] });
  const ollama = await mockServer('ok', { embedding: OLLAMA_VEC });
  const vec = await makeSvc(openai, ollama).embedItem('hello world', 'title', { openaiApiKey: 'sk-test' });

  check('returned the hosted vector at NATIVE 1536 dims (no padding)', Array.isArray(vec) && vec.length === HOSTED_DIMS, vec?.length);
  check('hosted vector signature (0.42 at index 0)', vec?.[0] === 0.42, vec?.[0]);
  check('hosted leg was called exactly once', openai.hits.length === 1, openai.hits.length);
  check('local leg was NOT called (single-compute, not dual-write)', ollama.hits.length === 0, ollama.hits.length);
  check('hosted leg forwarded Bearer auth header', openai.getLastAuth() === 'Bearer sk-test', openai.getLastAuth());
  check('hosted leg POSTed to /v1/embeddings', openai.hits[0]?.method === 'POST' && openai.hits[0]?.path === '/v1/embeddings');
  await openai.close(); await ollama.close();
}

console.log('▶ 2) Keyless workspace — local leg ONLY (free path, native 768)');
{
  const openai = await mockServer('ok', { data: [{ embedding: OPENAI_VEC }] });
  const ollama = await mockServer('ok', { embedding: OLLAMA_VEC });
  const vec = await makeSvc(openai, ollama).embedItem('hello world', 'title', {});

  check('returned the local vector at NATIVE 768 dims (no padding to 1536)', Array.isArray(vec) && vec.length === LOCAL_DIMS, vec?.length);
  check('local vector signature (0.99 at index 0)', vec?.[0] === 0.99, vec?.[0]);
  check('hosted leg was NOT called (no key → no hosted)', openai.hits.length === 0, openai.hits.length);
  check('local leg was called exactly once', ollama.hits.length === 1, ollama.hits.length);
  check('local leg POSTed to /api/embeddings', ollama.hits[0]?.method === 'POST' && ollama.hits[0]?.path === '/api/embeddings');
  check('local leg sent NO auth header (key-less)', ollama.getLastAuth() === null, ollama.getLastAuth());
  await openai.close(); await ollama.close();
}

console.log('▶ 3) Hosted 500 — falls back to local (write never lost)');
{
  const openai = await mockServer('error');
  const ollama = await mockServer('ok', { embedding: OLLAMA_VEC });
  const vec = await makeSvc(openai, ollama).embedItem('hello world', null, { openaiApiKey: 'sk-test' });

  check('hosted leg was attempted', openai.hits.length === 1, openai.hits.length);
  check('fallback hit the local leg', ollama.hits.length === 1, ollama.hits.length);
  check('returned the LOCAL vector (768, signature 0.99)', Array.isArray(vec) && vec.length === LOCAL_DIMS && vec[0] === 0.99, vec?.length);
  await openai.close(); await ollama.close();
}

console.log('▶ 4) Hosted malformed 200 (no vector) — treated as failure, falls back to local');
{
  const openai = await mockServer('malformed');
  const ollama = await mockServer('ok', { embedding: OLLAMA_VEC });
  const vec = await makeSvc(openai, ollama).embedItem('hello world', null, { openaiApiKey: 'sk-test' });

  check('malformed hosted response fell back to local', ollama.hits.length === 1, ollama.hits.length);
  check('returned the LOCAL vector', Array.isArray(vec) && vec.length === LOCAL_DIMS, vec?.length);
  await openai.close(); await ollama.close();
}

console.log('▶ 5) Both legs down — null (write degrades to FTS, never throws)');
{
  const openai = await mockServer('error');
  const ollama = await mockServer('error');
  const vec = await makeSvc(openai, ollama).embedItem('hello world', null, { openaiApiKey: 'sk-test' });

  check('both-down returns null (no throw)', vec === null, vec);
  check('hosted was attempted', openai.hits.length === 1);
  check('local was attempted', ollama.hits.length === 1);
  await openai.close(); await ollama.close();
}

console.log('▶ 6) Keyless + local down — null (no hosted attempt without a key)');
{
  const openai = await mockServer('ok', { data: [{ embedding: OPENAI_VEC }] });
  const ollama = await mockServer('error');
  const vec = await makeSvc(openai, ollama).embedItem('hello world', null, {});

  check('returns null', vec === null, vec);
  check('hosted leg never attempted without a key', openai.hits.length === 0, openai.hits.length);
  await openai.close(); await ollama.close();
}

console.log('▶ 7) Empty input short-circuits — no leg called');
{
  const openai = await mockServer('ok', { data: [{ embedding: OPENAI_VEC }] });
  const ollama = await mockServer('ok', { embedding: OLLAMA_VEC });
  const svc = makeSvc(openai, ollama);

  check('embedItem("") → null', (await svc.embedItem('', null, { openaiApiKey: 'sk-test' })) === null);
  check('embedQuery("   ") → null', (await svc.embedQuery('   ', { openaiApiKey: 'sk-test' })) === null);
  check('no provider was called for empty input', openai.hits.length === 0 && ollama.hits.length === 0,
    { openai: openai.hits.length, ollama: ollama.hits.length });
  await openai.close(); await ollama.close();
}

console.log('▶ 8) composeItemText — canonical embed-input composition (fixture-replay contract)');
{
  check("title + body join with blank line", composeItemText('body text', 'A Title') === 'A Title\n\nbody text');
  check('body-only passes through', composeItemText('body text') === 'body text');
  check('whitespace trims to empty', composeItemText('  ', null) === '');
}

if (failures > 0) {
  console.error(`\n❌ embedding-single-compute FAILED: ${failures} check(s) did not hold`);
  process.exit(1);
}
console.log('\n✅ EmbeddingService single-compute contract holds (keyed→hosted, keyless→local, fallback, null-degrade, native dims)');
