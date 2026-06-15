// Tests for the agnostic web module — SSRF guard (the spec's "critical" suite), sentence-precise
// citation extraction, and the SearXNG response mapping. Run via `tsx --test` (node:test): jest's vm
// breaks undici, which ssrf.ts imports. See docs/specs/AGNOSTIC-WEB-TOOLS-SPEC.md §12.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isBlockedIp, assertPublicUrl, isMetadataOrLoopbackIp, assertNotMetadataOrLoopback } from '../../src/modules/web/ssrf';
import { extract } from '../../src/modules/web/extract';
import { WebError } from '../../src/modules/web/types';

// ---- SSRF: IP-range classification (hermetic) ----
test('ssrf: blocks private/reserved/metadata IPs', () => {
  for (const ip of ['127.0.0.1', '10.0.0.5', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fc00::1', 'fe80::1', '::ffff:127.0.0.1']) {
    assert.equal(isBlockedIp(ip), true, `${ip} must be blocked`);
  }
});
test('ssrf: allows public IPs', () => {
  for (const ip of ['1.1.1.1', '8.8.8.8', '93.184.216.34', '2606:4700:4700::1111']) {
    assert.equal(isBlockedIp(ip), false, `${ip} must be allowed`);
  }
});

// ---- Narrow guard for editable LLM baseURLs: metadata+loopback ONLY (RFC1918 allowed) ----
test('ssrf: isMetadataOrLoopbackIp blocks metadata + loopback', () => {
  for (const ip of ['169.254.169.254', '169.254.0.1', '127.0.0.1', '127.1.2.3', '0.0.0.0', '::1', 'fe80::1']) {
    assert.equal(isMetadataOrLoopbackIp(ip), true, `${ip} must be blocked (metadata/loopback)`);
  }
});
test('ssrf: isMetadataOrLoopbackIp ALLOWS RFC1918 (on-prem self-hosted) + public', () => {
  // The key difference from isBlockedIp: private LAN ranges stay usable for self-hosted LLMs.
  for (const ip of ['10.0.0.5', '172.16.0.1', '192.168.1.1', '1.1.1.1', '8.8.8.8']) {
    assert.equal(isMetadataOrLoopbackIp(ip), false, `${ip} must be allowed`);
  }
});
test('ssrf: assertNotMetadataOrLoopback rejects the cloud-metadata IP literal', async () => {
  await assert.rejects(() => assertNotMetadataOrLoopback('http://169.254.169.254/latest/meta-data/'), (e: WebError) => e.code === 'blocked_ssrf');
});
test('ssrf: assertNotMetadataOrLoopback rejects loopback + bad scheme', async () => {
  await assert.rejects(() => assertNotMetadataOrLoopback('http://127.0.0.1:11434/v1'), (e: WebError) => e.code === 'blocked_ssrf');
  await assert.rejects(() => assertNotMetadataOrLoopback('file:///etc/passwd'), (e: WebError) => e.code === 'blocked_scheme');
});
test('ssrf: assertNotMetadataOrLoopback ALLOWS an on-prem RFC1918 literal (self-hosted LLM)', async () => {
  const u = await assertNotMetadataOrLoopback('http://10.1.2.3:8000/v1');
  assert.equal(u.hostname, '10.1.2.3');
});

// ---- SSRF: assertPublicUrl (IP-literal + scheme cases are hermetic; no DNS) ----
test('ssrf: assertPublicUrl rejects the cloud-metadata IP', async () => {
  await assert.rejects(() => assertPublicUrl('http://169.254.169.254/latest/meta-data/'), (e: WebError) => e.code === 'blocked_ssrf');
});
test('ssrf: assertPublicUrl rejects a private IP literal', async () => {
  await assert.rejects(() => assertPublicUrl('http://10.0.0.5/'), (e: WebError) => e.code === 'blocked_ssrf');
});
test('ssrf: assertPublicUrl rejects non-http(s) schemes', async () => {
  for (const u of ['file:///etc/passwd', 'gopher://x/', 'ftp://x/']) {
    await assert.rejects(() => assertPublicUrl(u), (e: WebError) => e.code === 'blocked_scheme');
  }
});
test('ssrf: assertPublicUrl rejects a malformed URL', async () => {
  await assert.rejects(() => assertPublicUrl('not a url'), (e: WebError) => e.code === 'invalid_url');
});

// ---- Extraction: boilerplate stripping + sentence-precise cited spans (hermetic) ----
const HTML = `<!doctype html><html><head><title>Acme Corp</title></head><body>
  <nav>Home About Contact</nav>
  <article>
    <h1>About Acme</h1>
    <p>Acme Corporation was founded in 1985 by Jane Doe in Springfield. It builds industrial widgets.</p>
    <p>The company employs 4,200 people across twelve countries and reported record revenue last year.</p>
    <p>Acme's flagship product is the Model X widget, used in aerospace and automotive manufacturing.</p>
  </article>
  <footer>Copyright 2026 Acme. All rights reserved. Privacy policy. Terms of service.</footer>
</body></html>`;

test('extract: strips boilerplate, returns clean markdown (no query)', async () => {
  const out = await extract('https://acme.example/about', Buffer.from(HTML), 'text/html', { maxTokens: 2000 });
  assert.equal(out.title, 'Acme Corp');
  assert.match(out.content, /Acme Corporation was founded in 1985/);
  assert.doesNotMatch(out.content, /Privacy policy|Terms of service/); // footer boilerplate gone
  assert.equal(out.citations, undefined); // no query → no spans
});

test('extract: query → sentence-precise cited span answering the query', async () => {
  const out = await extract('https://acme.example/about', Buffer.from(HTML), 'text/html', { query: 'who founded acme and when', maxTokens: 800 });
  assert.ok(out.citations && out.citations.length >= 1, 'expected at least one cited span');
  const top = out.citations[0].text;
  // The most relevant SENTENCE — names the founder + year — not a 150-char chunk prefix or md noise.
  assert.match(top, /founded in 1985 by Jane Doe/);
  assert.doesNotMatch(top, /[#*`]|\]\(/); // no markdown punctuation / link syntax in the quote
  assert.equal(typeof out.citations[0].startChar, 'number');
});

test('extract: cited spans strip wikipedia-style footnote refs', async () => {
  // Feed as markdown (bypasses Turndown's bracket-escaping) — this is the real shape Wikipedia
  // extraction produces: an escaped footnote ref [\[1\]](cite note-…) inside a sentence.
  const md = 'The Eiffel Tower was completed in 1889 [\\[1\\]](cite note-1) in Paris and remains a global landmark today.';
  const out = await extract('https://x.example', Buffer.from(md), 'text/markdown', { query: 'when was the eiffel tower completed', maxTokens: 500 });
  assert.ok(out.citations?.[0]);
  assert.match(out.citations[0].text, /completed in 1889/);
  assert.doesNotMatch(out.citations[0].text, /cite note|\]\(/); // footnote residue gone
});

test('extract: ranks the multi-term answering sentence above a short single-term distractor', async () => {
  // A short sentence hits one query term; a longer sentence answers the whole query. Coverage wins.
  const md = 'Acme news roundup.\n\nThe Acme report is out.\n\nAcme Corporation was founded in 1985 by Jane Doe and Bob Smith in Springfield, Ohio.';
  const out = await extract('https://x.example', Buffer.from(md), 'text/markdown', { query: 'who founded acme and when', maxTokens: 600 });
  assert.match(out.citations![0].text, /founded in 1985 by Jane Doe/);
});

test('extract: cited spans strip plain-text footnote numbers', async () => {
  const md = 'The bridge opened in 1932[12][13] after eight years of construction, becoming a famous landmark.';
  const out = await extract('https://x.example', Buffer.from(md), 'text/markdown', { query: 'when did the bridge open', maxTokens: 400 });
  assert.doesNotMatch(out.citations![0].text, /\[\d+\]/);
});

test('extract: markdown content-type passes through untouched (Jina path)', async () => {
  const md = '# Title\n\nSome already-clean markdown body.';
  const out = await extract('https://x.example', Buffer.from(md), 'text/markdown', { maxTokens: 500 });
  assert.match(out.content, /already-clean markdown body/);
});
