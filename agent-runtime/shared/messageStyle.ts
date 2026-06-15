// Outbound message-style sanitizer (2026-06-04). The em-dash (—, U+2014) surrounded by spaces is the
// single loudest "this was written by an AI" tell, and operators repeatedly flag it in agent chat.
//
// The persona already forbids it (persona.ts <output_style>: "Never use the em-dash (—) in a message.
// It's a tell."), but — exactly like the silence-leak in replyGate.ts — a prompt rule degrades under
// model drift and prompt churn: the models keep emitting em-dashes anyway. So this is the robust,
// DETERMINISTIC half of the fix. It runs on every agent-authored channel message right before it hits
// the wire (agent-worker's text-reply path + mcp-agent-server's deliverToInbox), so the posted message
// is clean whether or not the model obeyed the persona. The persona line stays — it stops most of them
// at the source; this guarantees the rest.
//
// Substitution = COMMA. Of the persona's offered replacements ("a period, comma, colon, or
// parentheses"), the comma is the only one a context-free transform can apply without ever producing a
// grammar error or needing to recapitalize: "Done — tests green." → "Done, tests green." reads natural;
// a paired aside "the spec — already reviewed — is ready" → "the spec, already reviewed, is ready" stays
// correct; a clause join becomes a mild, human-looking comma splice (which reads LESS machine-made, not
// more). A period would turn parentheticals into fragments; a colon only fits a lead-in.
//
// SCOPE — only the em-dash family, never legitimate punctuation:
//   - em-dash (U+2014) and horizontal bar (U+2015), any horizontal spacing → ", "
//   - en-dash (U+2013) ONLY when spaced (" – ", an unambiguous clause connector) → ", "
//     A tight en-dash ("Q1–Q4", "3–5 days", "New York–London") is a numeric/compound RANGE — left
//     verbatim. A plain hyphen ("well-known", "$3-5", "--flag") is never touched.
//
// CODE IS SACRED — fenced blocks (``` … ```, which includes the ```status / ```card UI widgets whose
// body is JSON) and inline code spans (`…`) pass through byte-for-byte. We transform PROSE only, so a
// real em-dash inside code/data and the commas inside card JSON are never disturbed.

// Fenced code block OR inline code span — the regions we must not touch. Fenced first (it is the longer
// match) so a ``` … ``` block is taken whole rather than its inner backticks matching as inline code.
const PROTECT = /(```[\s\S]*?```|`[^`\n]+`)/g;

// Any member of the em-dash family. Cheap pre-test so the common (dash-free) message returns untouched.
const DASHY = /[–—―]/;

/** Replace AI-tell em-dashes in agent prose with commas, leaving code, ranges, and hyphens intact.
 *  Idempotent: a message with no em-dash family char is returned unchanged (same reference). */
export function stripEmDashes(text: string): string {
  if (!text || !DASHY.test(text)) return text;
  let out = '';
  let last = 0;
  for (const m of text.matchAll(PROTECT)) {
    const idx = m.index ?? 0;
    out += transformProse(text.slice(last, idx));
    out += m[0]; // code span / fenced block — verbatim
    last = idx + m[0].length;
  }
  out += transformProse(text.slice(last));
  // A dash that OPENED the whole message (attribution / stray lead) became a leading ", " — drop it.
  // (No real message begins with a comma, and a ", " after a leading code block is intentionally kept.)
  return out.replace(/^[ \t]*,[ \t]*/, '');
}

function transformProse(s: string): string {
  if (!DASHY.test(s)) return s;
  return s
    // A dash that opens a LINE (after a newline) is a stray bullet/opener — drop it, don't comma it.
    .replace(/(\n)[ \t]*[—―][ \t]*/g, '$1')
    // Every other em-dash / horizontal bar (any horizontal spacing) → comma.
    .replace(/[ \t]*[—―][ \t]*/g, ', ')
    // Spaced en-dash used as a connector → comma (a tight en-dash is a range, left alone).
    .replace(/ +– +/g, ', ')
    // Tidy: collapse a comma we created right next to an existing one ("X, — Y" → "X, Y").
    .replace(/,[ \t]*,/g, ',')
    // Tidy: drop a trailing space introduced before a newline ("foo —\nbar" → "foo,\nbar").
    .replace(/,[ \t]+\n/g, ',\n');
}
