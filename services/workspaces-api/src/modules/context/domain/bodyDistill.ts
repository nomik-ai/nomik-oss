// 🟢 DOMAIN LAYER — the CHEAP body distiller. Reading a body is the most expensive + intrusive thing the
// scan does, so before the frontier model ever sees it we reduce the raw message to its SIGNAL: strip the
// quoted reply history, the signature, the legal/confidentiality boilerplate, the HTML, the tracking and
// the dead whitespace. What's left is the words the sender actually wrote THIS time.
//
// This is "work with less data, not the full body": a 12k-char HTML reply chain collapses to a few hundred
// chars of real content → far fewer tokens to DeepSeek, lower cost/latency, and cleaner facts (the model
// isn't re-reading the same quoted thread three times). EXTRACTIVE, not abstractive — no model, pure,
// deterministic, zero-dep, with multilingual reply/forward markers. The meaning extraction stays the
// frontier tier's job; this only removes what isn't signal.

import { sliceGraphemes } from '@nomik/text';

export interface Distilled {
  text: string;          // the signal-bearing core, capped
  originalChars: number; // raw length in
  keptChars: number;     // distilled length out
}

// Reply/forward boundaries — everything BELOW the first match is quoted history (re-sent, already read).
// Kept multilingual: EN · FR · DE · ES · IT · PT · NL attribution lines + the Outlook/Apple dividers.
const REPLY_BOUNDARY = [
  /^On\b.{0,200}\bwrote:\s*$/i,                       // On <date>, <name> wrote:
  /^Le\b.{0,200}\ba\s+écrit\s*:\s*$/i,               // Le <date>, <name> a écrit :
  /^Am\b.{0,200}\bschrieb\b.{0,120}:\s*$/i,          // Am <date> schrieb <name>:
  /^El\b.{0,200}\bescribió:\s*$/i,                    // El <date>, <name> escribió:
  /^Il\b.{0,200}\bha scritto:\s*$/i,                  // Italian
  /^Op\b.{0,200}\bschreef\b.{0,120}:\s*$/i,           // Dutch
  /^-{2,}\s*(Original Message|Forwarded message|Message d'origine|Mensaje original|Ursprüngliche Nachricht)\s*-{2,}/i,
  /^_{5,}\s*$/,                                        // Outlook horizontal divider
  /^>{1,}\s*$/,                                        // an empty quote line
];

const SIG_DELIM = /^--\s*$/;                           // RFC 3676 signature separator
const SENT_FROM = /^Sent from my\b|^Envoyé de mon\b|^Von meinem\b.*gesendet$|^Enviado desde mi\b/i;
const CONFIDENTIAL = /confidential|disclaimer|unsubscribe|do not reply|ne pas répondre|privacy (policy|notice)|all rights reserved|©|\bcopyright\b|view (this|in) (email|browser)|datenschutz|haftungsausschluss/i;

const looksHtml = (s: string): boolean => /<(html|body|div|table|tr|td|p|br|a|span|img|head|style)\b/i.test(s) || /<\/[a-z]+>/i.test(s);

const stripHtml = (s: string): string => s
  .replace(/<!--[\s\S]*?-->/g, ' ')
  .replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, ' ')
  .replace(/<\/(p|div|tr|li|h[1-6]|table|blockquote)>/gi, '\n')
  .replace(/<br\s*\/?>/gi, '\n')
  .replace(/<[^>]+>/g, '')
  .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
  .replace(/&#0?39;|&apos;|&rsquo;|&lsquo;/gi, "'").replace(/&quot;|&ldquo;|&rdquo;/gi, '"').replace(/&[a-z]+;/gi, ' ');

export function distillBody(raw: string, opts?: { cap?: number; keepQuoted?: boolean }): Distilled {
  const cap = opts?.cap ?? 2000;
  const originalChars = raw.length;
  let text = raw.replace(/\r\n?/g, '\n');
  if (looksHtml(text)) text = stripHtml(text);

  // keepQuoted — the FULL attributed thread: a reply's body already carries the whole conversation quoted
  // beneath it, each segment introduced by its "On <date>, <name> wrote:" attribution. For comprehension we
  // KEEP that history (it IS the who-said-what) and only un-mark the '>' quote prefixes + collapse whitespace,
  // so the model reads one attributed blob instead of re-fetching every message. (vision "read the least":
  // one raw fetch = the whole thread.) Boilerplate inside segments is left for the frontier tier to ignore.
  if (opts?.keepQuoted) {
    text = text
      .replace(/^[ \t]*>+ ?/gm, '')          // strip the leading '>' quote markers, KEEP the quoted lines
      .replace(/[ \t ]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    if (text.length > cap) text = sliceGraphemes(text, cap).replace(/\s+\S*$/, '').trim() + '…';
    return { text, originalChars, keptChars: text.length };
  }

  // Walk lines top-down; stop at the first quoted-history / signature boundary, drop inline-quoted lines.
  const out: string[] = [];
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (SIG_DELIM.test(t) || SENT_FROM.test(t) || REPLY_BOUNDARY.some((re) => re.test(t))) break;
    if (t.startsWith('>')) continue; // inline quoted reply line
    out.push(line);
  }

  // Drop a trailing legal/confidentiality/unsubscribe footer (only if it sits in the tail — never cut real body).
  let kept = out;
  const tailStart = Math.floor(out.length * 0.6);
  for (let i = out.length - 1; i >= tailStart; i--) {
    if (CONFIDENTIAL.test(out[i])) kept = out.slice(0, i);
  }

  text = kept.join('\n').replace(/[ \t ]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  if (text.length > cap) text = text.slice(0, cap).replace(/\s+\S*$/, '').trim() + '…';
  return { text, originalChars, keptChars: text.length };
}
