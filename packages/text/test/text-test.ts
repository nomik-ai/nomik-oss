#!/usr/bin/env tsx
// @nomik/text — unit tests. Two jobs:
//   1. THE NO-REGRESSION CONTRACT: every primitive is byte-identical to the naive code-unit /
//      chars-÷-4 version on ASCII/English input. This is what protects the calibrated English path.
//   2. Multilingual correctness: CJK/Thai/Arabic/emoji behave (no mojibake, no under-count),
//      backed by an adversarial fuzz over random Unicode.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  graphemes, words, countWords, sentences, sliceGraphemes, truncateGraphemes,
  estimateTokens, sliceToTokenBudget, clampTokensMiddle,
  scriptOf, dominantScript, isRTL, ftsConfig,
} from '../src/index';

const FAMILY = '👨‍👩‍👧‍👦'; // one grapheme, 11 UTF-16 code units (ZWJ-joined)
const ASCII_SAMPLES = ['', 'a', 'hello', 'hello world', 'The quick brown fox.', 'a'.repeat(100), JSON.stringify({ role: 'user', content: 'hi there' })];

// ── 1. ENGLISH-PARITY CONTRACT ─────────────────────────────────────────────────
test('PARITY: estimateTokens(ascii) === Math.ceil(len/4)', () => {
  for (const s of ASCII_SAMPLES) {
    assert.equal(estimateTokens(s), Math.ceil(s.length / 4), `estimateTokens parity failed for ${JSON.stringify(s)}`);
  }
});

test('PARITY: estimateTokens(messageArray) === legacy JSON.stringify(...).length/4 on ASCII', () => {
  const messages = [{ role: 'user', content: 'hello' }, { role: 'assistant', content: 'hi, how can I help?' }];
  assert.equal(estimateTokens(messages), Math.ceil(JSON.stringify(messages).length / 4));
});

test('PARITY: sliceGraphemes(ascii, n) === ascii.slice(0, n)', () => {
  for (const s of ASCII_SAMPLES) {
    for (const n of [0, 1, 3, 5, 999]) {
      assert.equal(sliceGraphemes(s, n), s.slice(0, n), `sliceGraphemes parity for ${JSON.stringify(s)} @${n}`);
    }
  }
});

test('PARITY: sliceToTokenBudget(ascii, t) keeps t*4 chars (== legacy slice(0, t*4))', () => {
  const s = 'a'.repeat(1000);
  assert.equal(sliceToTokenBudget(s, 10), s.slice(0, 40));
});

test('clampTokensMiddle: keeps head AND tail, drops the middle, grapheme-safe', () => {
  const s = 'a'.repeat(1000);
  const out = clampTokensMiddle(s, 10, '|MID|');
  assert.ok(out.startsWith('aaa'), 'has a head');
  assert.ok(out.endsWith('aaa'), 'has a tail');
  assert.ok(out.includes('|MID|'), 'marker present');
  assert.ok(estimateTokens(out.replace('|MID|', '')) <= 10, 'content within budget');
  // Short input under budget is returned untouched.
  assert.equal(clampTokensMiddle('short', 100), 'short');
  // Never splits an emoji cluster at either boundary.
  const mixed = `${FAMILY}${'x'.repeat(200)}${FAMILY}`;
  assert.equal(clampTokensMiddle(mixed, 8).includes('�'), false);
});

// ── 2. SEGMENTATION (grapheme-safe, no mojibake) ───────────────────────────────
test('graphemes: emoji ZWJ family is ONE grapheme, not 11 code units', () => {
  assert.equal(graphemes(FAMILY).length, 1);
  assert.equal([...FAMILY].length > 1, true, 'sanity: code-point iteration splits it');
});

test('sliceGraphemes: never splits an emoji cluster (no U+FFFD)', () => {
  const s = `hi ${FAMILY} bye`;
  for (let n = 0; n <= graphemes(s).length; n++) {
    const cut = sliceGraphemes(s, n);
    assert.equal(cut.includes('�'), false, `mojibake at n=${n}`);
    if (cut.includes('\u{1F468}')) assert.equal(cut.includes(FAMILY), true, `partial family at n=${n}`);
  }
});

test('truncateGraphemes: ellipsis only when cut', () => {
  assert.equal(truncateGraphemes('hello', 10), 'hello');
  assert.equal(truncateGraphemes('hello world', 5), 'hello…');
  assert.equal(truncateGraphemes(`a${FAMILY}b`, 2), `a${FAMILY}…`); // cluster stays whole
});

test('words: spaceless CJK is segmented (non-empty), Latin counts correctly', () => {
  assert.equal(countWords('the quick brown fox'), 4);
  assert.ok(words('東京都に住んでいます', 'ja').length >= 2, 'Japanese should yield multiple words');
  assert.equal(words('').length, 0);
});

test('sentences: CJK terminators 。！？ split sentences', () => {
  assert.equal(sentences('吾輩は猫である。名前はたぬき。', 'ja').length, 2);
  assert.equal(sentences('Hello. How are you?', 'en').length, 2);
});

// ── 3. TOKEN ESTIMATION (script-aware, fail-safe HIGH for non-Latin) ───────────
test('estimateTokens: CJK costs ~4x more per char than Latin', () => {
  const latin = estimateTokens('a'.repeat(100));     // ~25
  const cjk = estimateTokens('世'.repeat(100));       // ~100
  assert.ok(cjk > latin * 2, `expected CJK >> Latin, got cjk=${cjk} latin=${latin}`);
  assert.ok(cjk >= 90 && cjk <= 110, `CJK ~100, got ${cjk}`);
});

test('estimateTokens: a CJK message is NOT under-counted by the message estimator', () => {
  const ja = [{ role: 'user', content: '東京都に住んでいます'.repeat(50) }];
  const legacyChars4 = Math.ceil(JSON.stringify(ja).length / 4);
  assert.ok(estimateTokens(ja) > legacyChars4, 'new estimate must exceed the unsafe chars/4 for CJK');
});

test('sliceToTokenBudget: CJK is cut far sooner than Latin for the same budget', () => {
  const cjk = sliceToTokenBudget('世'.repeat(1000), 10);
  const latin = sliceToTokenBudget('a'.repeat(1000), 10);
  assert.ok(cjk.length < latin.length, `cjk(${cjk.length}) should keep fewer chars than latin(${latin.length})`);
  assert.ok(estimateTokens(cjk) <= 10, 'budget respected');
});

// ── 4. LANGUAGE / SCRIPT DETECTION ─────────────────────────────────────────────
test('dominantScript', () => {
  assert.equal(dominantScript('hello world'), 'latin');
  assert.equal(dominantScript('你好世界'), 'cjk');
  assert.equal(dominantScript('こんにちは'), 'cjk');
  assert.equal(dominantScript('안녕하세요'), 'hangul');
  assert.equal(dominantScript('مرحبا بالعالم'), 'arabic');
  assert.equal(dominantScript('Привет мир'), 'cyrillic');
  assert.equal(dominantScript('1234 !!!'), 'unknown'); // no letters
});

test('isRTL', () => {
  assert.equal(isRTL('مرحبا'), true);
  assert.equal(isRTL('שלום'), true);
  assert.equal(isRTL('hello'), false);
  assert.equal(isRTL('你好'), false);
});

test('ftsConfig: english for Latin, simple for non-Latin', () => {
  assert.equal(ftsConfig('reconcile the invoices'), 'english');
  assert.equal(ftsConfig('réconciliation des comptes'), 'english'); // still Latin
  assert.equal(ftsConfig('账户对账'), 'simple');
  assert.equal(ftsConfig('فحص الحساب'), 'simple');
});

test('scriptOf: spot-checks', () => {
  assert.equal(scriptOf('a'.codePointAt(0)!), 'latin');
  assert.equal(scriptOf('5'.codePointAt(0)!), 'latin'); // digits/punct → latin bucket (0.25)
  assert.equal(scriptOf('世'.codePointAt(0)!), 'cjk');
  assert.equal(scriptOf(0x2b740), 'cjk'); // Ext-D (SIP) — must not fall through to 'other'
  assert.equal(scriptOf(0x31350), 'cjk'); // Ext-H (TIP) — the widened upper bound
  assert.equal(scriptOf('😀'.codePointAt(0)!), 'emoji');
});

// ── 5. ADVERSARIAL FUZZ — invariants over random VALID Unicode (no lone surrogates) ──────────────
// Mirrors the routing-test STRESS pattern. Asserts truncation NEVER introduces U+FFFD and always
// produces a valid grapheme prefix/suffix, across mixed scripts + astral + ZWJ emoji families.
test('FUZZ: truncation is mojibake-free, grapheme-correct, and budget-respecting (2000 cases)', () => {
  let seed = 0x1234abcd;
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const ranges: ReadonlyArray<readonly [number, number]> = [
    [0x20, 0x7e], [0xc0, 0x24f], [0x370, 0x3ff], [0x400, 0x4ff], [0x590, 0x5ff], [0x600, 0x6ff],
    [0x900, 0x97f], [0xe00, 0xe7f], [0xac00, 0xacff], [0x3040, 0x30ff], [0x4e00, 0x4f00],
    [0x1f300, 0x1f3ff], [0x20000, 0x200ff],
  ];
  const FFFD = '�';
  const MARK = String.fromCharCode(0xa7); // '§' — in the 0x7f–0xbf gap the generator never emits
  for (let it = 0; it < 2000; it++) {
    let s = '';
    const len = Math.floor(rnd() * 40);
    for (let i = 0; i < len; i++) {
      if (rnd() < 0.08) { s += FAMILY; continue; } // inject ZWJ families
      const [lo, hi] = ranges[Math.floor(rnd() * ranges.length)]!;
      s += String.fromCodePoint(lo + Math.floor(rnd() * (hi - lo)));
    }
    const n = Math.floor(rnd() * 20);
    const b = Math.floor(rnd() * 15);

    const sg = sliceGraphemes(s, n);
    assert.ok(!sg.includes(FFFD), 'sliceGraphemes introduced U+FFFD');
    assert.ok(s.startsWith(sg), 'sliceGraphemes is not a prefix');
    assert.ok(graphemes(sg).length <= n, 'sliceGraphemes kept > n graphemes');

    assert.ok(!truncateGraphemes(s, n, '…').includes(FFFD), 'truncateGraphemes introduced U+FFFD');

    const stb = sliceToTokenBudget(s, b);
    assert.ok(!stb.includes(FFFD), 'sliceToTokenBudget introduced U+FFFD');
    assert.ok(estimateTokens(stb) <= b, `sliceToTokenBudget over budget: ${estimateTokens(stb)} > ${b}`);

    const ctm = clampTokensMiddle(s, b, MARK);
    assert.ok(!ctm.includes(FFFD), 'clampTokensMiddle introduced U+FFFD');
    const parts = ctm.split(MARK);
    if (parts.length === 2) { // it clamped into head + tail
      assert.ok(s.startsWith(parts[0]!), 'clamp head not a prefix');
      assert.ok(s.endsWith(parts[1]!), 'clamp tail not a suffix');
    }
  }
});
