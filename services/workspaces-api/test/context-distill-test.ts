// test:context-distill — the cheap body distiller (Step 4 pre-pass). Pure, zero-dep. Proves it keeps the
// sender's actual words and strips the noise the frontier model shouldn't pay tokens for: quoted reply
// history (EN/FR/DE markers + `>` lines), the signature, the confidentiality footer, HTML tags/entities —
// and caps length. "Work with less data, not the full body."
//
//   tsx test/context-distill-test.ts

import { distillBody } from '../src/modules/context/domain/bodyDistill';

let pass = 0, fail = 0;
const ok = (c: boolean, m: string, extra = ''): void => {
  if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (extra ? ` — ${extra}` : '')); }
};

// 1 · quoted reply history (EN "On … wrote:" + `>` lines) is cut; the new words survive.
{
  const body = [
    'Hi — can you confirm the €4,000 invoice is paid? Need it by Friday.',
    '',
    'On Mon, May 5, 2026 at 9:14 AM, Jane <jane@acme.co> wrote:',
    '> Here is the invoice for last month.',
    '> Let me know if you have questions.',
  ].join('\n');
  const d = distillBody(body);
  ok(d.text.includes('€4,000') && d.text.includes('Friday'), 'keeps the sender’s real words');
  ok(!d.text.includes('Here is the invoice') && !d.text.includes('wrote:'), 'cuts the quoted reply history', d.text);
  ok(d.keptChars < d.originalChars, 'distilled is smaller than the raw body', `${d.keptChars} < ${d.originalChars}`);
}

// 2 · French + German reply attributions are also boundaries.
{
  const fr = distillBody('Bonjour, le dossier est prêt.\n\nLe 5 mai 2026, Paul <p@x.fr> a écrit :\n> ancien message');
  ok(fr.text.includes('dossier est prêt') && !fr.text.includes('ancien message'), 'FR "a écrit :" is a boundary');
  const de = distillBody('Danke für die Info.\n\nAm 5.5.2026 schrieb Klaus <k@x.de>:\n> alte Nachricht');
  ok(de.text.includes('Danke') && !de.text.includes('alte Nachricht'), 'DE "schrieb …:" is a boundary');
}

// 3 · signature (-- ) and "Sent from my iPhone" are stripped.
{
  const d = distillBody('The deck is attached, review by EOD.\n--\nJane Doe\nVP Sales · +1 555 0100\nacme.co');
  ok(d.text.includes('review by EOD') && !d.text.includes('VP Sales'), 'signature after "-- " is dropped');
  const ios = distillBody('Yes works for me.\n\nSent from my iPhone');
  ok(ios.text.includes('Yes works for me') && !/iPhone/.test(ios.text), '"Sent from my iPhone" is dropped');
}

// 4 · HTML is stripped to text + entities decoded; the confidentiality footer is removed.
{
  const html = '<div>Please <b>approve</b> the budget &amp; reply.</div><p>Thanks</p>'
    + '<p>This email is confidential. If you are not the intended recipient, do not reply. © Acme.</p>';
  const d = distillBody(html);
  ok(d.text.includes('approve the budget & reply') && d.text.includes('Thanks'), 'HTML tags stripped, &amp; decoded', d.text);
  ok(!/confidential/i.test(d.text), 'the confidentiality footer is dropped', d.text);
}

// 5 · length cap with an ellipsis (work with less data).
{
  const long = 'word '.repeat(2000); // ~10k chars of body
  const d = distillBody(long, { cap: 500 });
  ok(d.keptChars <= 501 && d.text.endsWith('…'), 'long bodies are capped', `kept=${d.keptChars}`);
}

// 6 · a plain short body passes through unharmed (no over-stripping).
{
  const d = distillBody('Quick question: are we still on for Thursday?');
  ok(d.text === 'Quick question: are we still on for Thursday?', 'a clean short body is unchanged');
}

// 7 · a long CJK body is capped GRAPHEME-safely — the old char-index slice could split a multibyte
//     character into U+FFFD mojibake; the @nomik/text sliceGraphemes cannot.
{
  const jp = '東京都に住んでいます。'.repeat(300); // ~3300 chars of Japanese, no inter-word spaces
  const d = distillBody(jp, { cap: 500 });
  ok(d.keptChars <= 600 && d.text.endsWith('…'), 'CJK body is capped', `kept=${d.keptChars}`);
  ok(!d.text.includes('�'), 'CJK cap introduces no mojibake (grapheme-safe)', d.text.slice(-16));
}

console.log(`\n# results: ${pass} pass, ${fail} fail`);
process.exit(fail > 0 ? 1 : 0);
