#!/usr/bin/env -S npx tsx --test
// runtime-api external-brain SSRF egress guard (next-UX P4 frame 22 hardening). The provision-time
// re-check (CreateSessionUseCase, before injecting EXTERNAL_AGENT_URL) closes the bind→provision
// DNS-rebind window — the sandbox network is Internal:false (outbound NAT), so a rebound endpoint
// could otherwise reach a private/metadata target. This locks the block-decision: every
// private/reserved/loopback/link-local/CGNAT/metadata range is denied; public addresses pass.
// Deterministic — literal IPs only (no external DNS; dnsLookup of an IP literal resolves locally).
// Usage: pnpm --filter @agentworkspace/runtime-api run test:external-ssrf-recheck
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isBlockedIp, assertPublicUrl, SsrfBlockedError } from '../src/infrastructure/http/ssrf';

test('isBlockedIp denies every private/reserved/loopback/link-local/CGNAT/metadata range', () => {
  for (const ip of ['127.0.0.1', '10.0.0.1', '172.16.5.4', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '198.18.0.1']) {
    assert.equal(isBlockedIp(ip), true, `${ip} must be blocked`);
  }
  for (const ip of ['::1', '::', 'fc00::1', 'fd12:3456::1', 'fe80::1']) {
    assert.equal(isBlockedIp(ip), true, `${ip} must be blocked`);
  }
});

test('isBlockedIp allows public addresses', () => {
  for (const ip of ['8.8.8.8', '1.1.1.1', '203.0.113.10', '2606:4700:4700::1111']) {
    assert.equal(isBlockedIp(ip), false, `${ip} must be allowed`);
  }
});

test('assertPublicUrl rejects non-http(s) schemes + malformed URLs', async () => {
  await assert.rejects(() => assertPublicUrl('ftp://8.8.8.8'), SsrfBlockedError);
  await assert.rejects(() => assertPublicUrl('file:///etc/passwd'), SsrfBlockedError);
  await assert.rejects(() => assertPublicUrl('not a url'), SsrfBlockedError);
});

test('assertPublicUrl rejects a literal private/metadata IP host (no DNS needed)', async () => {
  await assert.rejects(() => assertPublicUrl('http://127.0.0.1'), /private\/internal/);
  await assert.rejects(() => assertPublicUrl('http://169.254.169.254/latest/meta-data/'), /private\/internal/);
  await assert.rejects(() => assertPublicUrl('http://10.0.0.5:8080/v1'), /private\/internal/);
  await assert.rejects(() => assertPublicUrl('https://[::1]/'), SsrfBlockedError);
});

test('assertPublicUrl accepts a literal public IP endpoint', async () => {
  const u = await assertPublicUrl('https://8.8.8.8/v1');
  assert.equal(u.hostname, '8.8.8.8');
  assert.equal(u.protocol, 'https:');
});
