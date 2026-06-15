import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { EgressPolicy, isBlockedIp } from '../src/egress.js';
import { ForwardProxy } from '../src/proxy.js';

test('isBlockedIp: SSRF/metadata/private ranges are blocked, public is allowed', () => {
  assert.equal(isBlockedIp('169.254.169.254'), true, 'cloud metadata');
  assert.equal(isBlockedIp('10.0.0.5'), true, 'RFC1918');
  assert.equal(isBlockedIp('192.168.1.1'), true, 'RFC1918');
  assert.equal(isBlockedIp('127.0.0.1'), true, 'loopback');
  assert.equal(isBlockedIp('100.64.0.1'), true, 'CGNAT');
  assert.equal(isBlockedIp('::1'), true, 'v6 loopback');
  assert.equal(isBlockedIp('fd00::1'), true, 'v6 ULA');
  assert.equal(isBlockedIp('93.184.216.34'), false, 'public');
});

test('task-taint: OPEN allows any host; lock pins; cannot reopen/widen', () => {
  const p = new EgressPolicy({ allowlist: null });
  assert.equal(p.hostAllowed('anything.example'), true);
  p.lockToAllowlist(['allowed.test']);
  assert.equal(p.hostAllowed('allowed.test'), true);
  assert.equal(p.hostAllowed('evil.test'), false);
  p.lockToAllowlist(['evil.test']); // attempt to widen
  assert.equal(p.hostAllowed('evil.test'), false, 'cannot reopen after lock');
  assert.equal(p.locked, true);
});

test('forced proxy: allowlist enforced + IP-range block beats the allowlist (e2e, no Chrome)', async () => {
  // A local backend the "allowed" host resolves to.
  const backend = http.createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ALLOWED-OK'); });
  await new Promise<void>((r) => backend.listen(0, '127.0.0.1', r));
  const bport = (backend.address() as AddressInfo).port;

  const policy = new EgressPolicy({
    // metadata.test is allowlisted ON PURPOSE — the IP-range block must still win.
    allowlist: ['allowed.test', 'metadata.test'],
    resolver: { 'allowed.test': '127.0.0.1', 'blocked.test': '127.0.0.1', 'metadata.test': '169.254.169.254' },
    testAllowIps: ['127.0.0.1'],
  });
  const proxy = new ForwardProxy(policy);
  const pport = await proxy.start(0);

  const get = (host: string): Promise<{ status: number; body: string }> => new Promise((resolve, reject) => {
    const abs = `http://${host}:${bport}/`;
    const req = http.request({ host: '127.0.0.1', port: pport, method: 'GET', path: abs, headers: { host: `${host}:${bport}` } }, (res) => {
      let body = ''; res.on('data', (c) => { body += c; }); res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject); req.end();
  });

  try {
    const allowed = await get('allowed.test');
    assert.equal(allowed.status, 200);
    assert.match(allowed.body, /ALLOWED-OK/);
    assert.ok(proxy.allows.some((a) => a.host === 'allowed.test'));

    const blocked = await get('blocked.test');
    assert.equal(blocked.status, 403);
    assert.ok(proxy.blocks.some((b) => b.host === 'blocked.test' && /allowlist/.test(b.reason ?? '')));

    const meta = await get('metadata.test');
    assert.equal(meta.status, 403);
    assert.ok(proxy.blocks.some((b) => b.host === 'metadata.test' && /blocked-ip/.test(b.reason ?? '')),
      'metadata IP must be blocked even though the host is allowlisted');
  } finally {
    proxy.close();
    await new Promise<void>((r) => backend.close(() => r()));
  }
});
