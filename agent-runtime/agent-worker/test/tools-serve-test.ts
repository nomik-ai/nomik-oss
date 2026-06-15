#!/usr/bin/env tsx
// `serve` tool unit coverage (AGENT-PREVIEW-AND-SERVICE-EXPOSURE). No network/API: the pure helpers
// (URL templating, bind classification) are tested deterministically; the registry + publisher are
// exercised in-process; one real loopback http server proves the end-to-end open path (liveness
// probe → URL → registry → card publish) on any OS.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { ServeTool, urlForPort, classifyBind, classifyProcNetTcp } from '../src/tools/serve';
import { BUILT_IN_TOOLS } from '../src/tools';
import {
  setPreviewPublisher, buildPreviewWidget, publishPreviewCard,
  putPreview, getPreview, listPreviews, removePreview,
  type PreviewCard, type PreviewScope,
} from '../src/tools/previews';

const ctx = (over: Record<string, unknown> = {}) => ({
  agentId: 'agent-abc', threadId: 'thread-1', workspaceId: 'ws-1',
  toolUseId: 'tu-1', cwd: '/tmp', memDir: '/tmp/.memory', ...over,
}) as never;

test('app_serve is registered in BUILT_IN_TOOLS with the canonical name (Phase 12 rename: serve→app_serve)', () => {
  const t = BUILT_IN_TOOLS.find((x) => x.name === 'app_serve');
  assert.ok(t, 'app_serve tool present in BUILT_IN_TOOLS');
  assert.equal(t, ServeTool);
  assert.equal(typeof ServeTool.execute, 'function');
});

test('urlForPort honors PREVIEW_URL_TEMPLATE, then PREVIEW_BASE, then localhost', () => {
  const save = { tmpl: process.env.PREVIEW_URL_TEMPLATE, base: process.env.PREVIEW_BASE };
  try {
    process.env.PREVIEW_URL_TEMPLATE = 'https://preview-{port}-agent-abc.nomik.ai';
    delete process.env.PREVIEW_BASE;
    assert.equal(urlForPort(5173), 'https://preview-5173-agent-abc.nomik.ai');

    delete process.env.PREVIEW_URL_TEMPLATE;
    process.env.PREVIEW_BASE = 'agent-abc.localhost:8088';
    assert.equal(urlForPort(3000), 'http://3000.agent-abc.localhost:8088');

    delete process.env.PREVIEW_BASE;
    assert.equal(urlForPort(8080), 'http://localhost:8080');
  } finally {
    if (save.tmpl === undefined) delete process.env.PREVIEW_URL_TEMPLATE; else process.env.PREVIEW_URL_TEMPLATE = save.tmpl;
    if (save.base === undefined) delete process.env.PREVIEW_BASE; else process.env.PREVIEW_BASE = save.base;
  }
});

test('classifyBind: any wildcard listener => all; only-loopback => loopback; none => null', () => {
  assert.equal(classifyBind(['0.0.0.0:5173']), 'all');
  assert.equal(classifyBind(['*:5173']), 'all');
  assert.equal(classifyBind(['[::]:5173']), 'all');
  assert.equal(classifyBind([':::5173']), 'all');
  assert.equal(classifyBind(['127.0.0.1:5173']), 'loopback');
  assert.equal(classifyBind(['[::1]:5173']), 'loopback');
  assert.equal(classifyBind(['127.0.0.1:5173', '0.0.0.0:5173']), 'all'); // mixed → reachable
  assert.equal(classifyBind([]), null);
});

test('classifyProcNetTcp: /proc/net/tcp fallback when ss is missing (port 5173 = 0x1435)', () => {
  // Real /proc/net/tcp header + LISTEN row formats (state 0A).
  // 5173 dec = 0x1435; only the row with port 1435 + state 0A counts.
  const ipv4WildcardListen =
    '  sl  local_address rem_address   st\n' +
    '   0: 00000000:1435 00000000:0000 0A 00000000:00000000 00:00000000 00000000\n';
  const ipv4LoopbackListen =
    '  sl  local_address rem_address   st\n' +
    '   0: 0100007F:1435 00000000:0000 0A 00000000:00000000 00:00000000 00000000\n';
  const ipv6WildcardListen =
    '  sl  local_address rem_address   st\n' +
    '   0: 00000000000000000000000000000000:1435 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000\n';
  const wrongPort =
    '  sl  local_address rem_address   st\n' +
    '   0: 0100007F:1F40 00000000:0000 0A 00000000:00000000 00:00000000 00000000\n'; // port 8000 not 5173
  const notListening =
    '  sl  local_address rem_address   st\n' +
    '   0: 00000000:1435 0100007F:9999 01 00000000:00000000 00:00000000 00000000\n'; // ESTABLISHED, not LISTEN

  assert.equal(classifyProcNetTcp(ipv4WildcardListen, '', 5173), 'all');
  assert.equal(classifyProcNetTcp(ipv4LoopbackListen, '', 5173), 'loopback');
  assert.equal(classifyProcNetTcp('', ipv6WildcardListen, 5173), 'all');
  assert.equal(classifyProcNetTcp(wrongPort, '', 5173), null);
  assert.equal(classifyProcNetTcp(notListening, '', 5173), null);
  // Mixed: loopback IPv4 + wildcard IPv6 = reachable.
  assert.equal(classifyProcNetTcp(ipv4LoopbackListen, ipv6WildcardListen, 5173), 'all');
});

test('buildPreviewWidget produces a valid card.preview BlockKitDoc shape', () => {
  const doc = buildPreviewWidget({ port: 5173, url: 'http://5173.x.localhost:8088', name: 'App', status: 'ready' }) as Record<string, any>;
  assert.equal(doc.schema, 'nomik.widget.v1');
  assert.equal(doc.source.app, 'preview');
  assert.equal(doc.blocks.length, 1);
  assert.equal(doc.blocks[0].type, 'card.preview');
  assert.equal(doc.blocks[0].url, 'http://5173.x.localhost:8088');
  assert.equal(doc.blocks[0].port, 5173);
  assert.equal(doc.blocks[0].name, 'App');
  assert.equal(doc.blocks[0].status, 'ready');
  assert.equal(doc.actions, undefined, 'open is a client navigation — no doc.actions');
});

test('preview registry: put / get / list / remove', () => {
  removePreview(4101); removePreview(4102);
  putPreview({ port: 4101, url: 'http://x', status: 'ready', startedAt: Date.now() });
  putPreview({ port: 4102, url: 'http://y', status: 'ready', startedAt: Date.now() });
  assert.equal(getPreview(4101)?.url, 'http://x');
  assert.ok(listPreviews().some((p) => p.port === 4102));
  assert.equal(removePreview(4101), true);
  assert.equal(getPreview(4101), undefined);
  removePreview(4102);
});

test('publishPreviewCard routes to the injected publisher; soft-fails when none/throws', () => {
  const seen: Array<{ card: PreviewCard; scope: PreviewScope }> = [];
  setPreviewPublisher((card, scope) => seen.push({ card, scope }));
  publishPreviewCard({ port: 5173, url: 'http://u', status: 'ready' }, { workspaceId: 'ws', agentId: 'a', channelId: 'c1' });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].card.port, 5173);
  assert.equal(seen[0].scope.channelId, 'c1');

  setPreviewPublisher(() => { throw new Error('boom'); });
  assert.doesNotThrow(() => publishPreviewCard({ port: 1, url: 'x', status: 'ready' }, { workspaceId: 'w', agentId: 'a' }));

  setPreviewPublisher(null);
  assert.doesNotThrow(() => publishPreviewCard({ port: 1, url: 'x', status: 'ready' }, { workspaceId: 'w', agentId: 'a' }));
});

test('serve open: live 0.0.0.0 server → success result + registry entry + card published', async () => {
  const server = createServer((_req, res) => { res.writeHead(200); res.end('ok'); });
  await new Promise<void>((resolve) => server.listen(0, '0.0.0.0', () => resolve()));
  const port = (server.address() as { port: number }).port;

  const save = process.env.PREVIEW_URL_TEMPLATE;
  process.env.PREVIEW_URL_TEMPLATE = 'https://preview-{port}-agent-abc.nomik.ai';
  const cards: PreviewCard[] = [];
  setPreviewPublisher((card) => cards.push(card));
  try {
    const res = await ServeTool.execute({ action: 'open', port, name: 'Demo', wait_ms: 5000 }, ctx());
    assert.notEqual(res.isError, true, JSON.stringify(res));
    const text = JSON.stringify(res.content);
    assert.match(text, new RegExp(`preview-${port}-agent-abc\\.nomik\\.ai`));
    assert.equal(getPreview(port)?.name, 'Demo');
    assert.equal(cards.length, 1);
    assert.equal(cards[0].status, 'ready');
  } finally {
    setPreviewPublisher(null);
    removePreview(port);
    if (save === undefined) delete process.env.PREVIEW_URL_TEMPLATE; else process.env.PREVIEW_URL_TEMPLATE = save;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('serve open: nothing listening → isError with bind/start guidance', async () => {
  const res = await ServeTool.execute({ action: 'open', port: 59999, wait_ms: 1200 }, ctx());
  assert.equal(res.isError, true);
  assert.match(JSON.stringify(res.content), /nothing is listening/i);
});

test('serve: missing/invalid port → actionable error for open and stop', async () => {
  const open = await ServeTool.execute({ action: 'open' }, ctx());
  assert.equal(open.isError, true);
  const stop = await ServeTool.execute({ action: 'stop' }, ctx());
  assert.equal(stop.isError, true);
});

test('serve open: port ALREADY listening → re-announce (no double-spawn, EADDRINUSE avoided)', async () => {
  // First server bound to 0.0.0.0 — simulates an agent that started a server earlier OR
  // bootstrap.sh relaunched it after a container restart (D-PREVIEW-10 re-announce path).
  const server = createServer((_req, res) => { res.writeHead(200); res.end('original'); });
  await new Promise<void>((resolve) => server.listen(0, '0.0.0.0', () => resolve()));
  const port = (server.address() as { port: number }).port;

  const cards: PreviewCard[] = [];
  setPreviewPublisher((card) => cards.push(card));
  try {
    // serve called a SECOND time on the same port — with a command. The previous design would
    // spawn a duplicate process (which immediately fails with EADDRINUSE) AND orphan the runId
    // in the registry. The re-announce semantic should skip the spawn entirely and re-publish.
    const res = await ServeTool.execute(
      { action: 'open', port, name: 'Adopted', command: 'echo "this would EADDRINUSE if spawned"', wait_ms: 3000 },
      ctx(),
    );
    assert.notEqual(res.isError, true, JSON.stringify(res));
    assert.match(JSON.stringify(res.content), /already listening|adopting existing process|skipped spawn/i);
    assert.equal(getPreview(port)?.name, 'Adopted');
    // Card published with status:'ready' — the operator sees the live URL.
    assert.equal(cards.at(-1)?.status, 'ready');
  } finally {
    setPreviewPublisher(null);
    removePreview(port);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('serve stop: emits status:closed card so the channel UI flips from Open to Closed', async () => {
  putPreview({ port: 4200, url: 'https://preview-4200-x.nomik.ai', name: 'Demo', status: 'ready', startedAt: Date.now() });
  const cards: PreviewCard[] = [];
  setPreviewPublisher((card) => cards.push(card));
  try {
    const res = await ServeTool.execute({ action: 'stop', port: 4200 }, ctx());
    assert.notEqual(res.isError, true);
    assert.equal(cards.length, 1);
    assert.equal(cards[0].port, 4200);
    assert.equal(cards[0].status, 'closed');
    assert.equal(cards[0].url, 'https://preview-4200-x.nomik.ai', 'closed card preserves URL so it matches the original');
    assert.equal(cards[0].name, 'Demo');
    assert.equal(getPreview(4200), undefined, 'registry cleared after stop');
  } finally {
    setPreviewPublisher(null);
    removePreview(4200);
  }
});
