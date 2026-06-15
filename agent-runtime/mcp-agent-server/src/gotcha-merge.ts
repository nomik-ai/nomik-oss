// Pure helper for kb_add_gotcha's read-modify-write PATCH (F12-write-hygiene §b).
//
// The old inline logic was `/## Gotchas/.test(body) ? body.replace('## Gotchas\n', …) : append`.
// Two silent-data-loss bugs:
//   1. The loose `/## Gotchas/` test passes for headings the literal `replace('## Gotchas\n', …)`
//      can NOT match — `## Gotchas` at EOF (no trailing newline), `## Gotchas ` (trailing space),
//      `###  Gotchas`, CRLF — so `replace` no-ops and the gotcha is dropped with a success message.
//   2. No idempotency — re-running the same gotcha (e.g. a PATCH retry after a lost-update race)
//      duplicates the bullet.
//
// `mergeGotcha` is tolerant of heading formatting, appends to the END of an existing Gotchas
// section (before the next heading / EOF), is idempotent on the gotcha TEXT (ignoring the date
// prefix), and creates the section when absent. Returning the unchanged body when the bullet is
// already present lets the caller skip the PATCH entirely (no needless re-embed, no lost-update
// window). Pure + deterministic so it is unit-testable without booting the MCP server.

// A `## Gotchas` heading line at any level (≥2 #), case-insensitive, with optional trailing
// whitespace. Anchored to the start of a line via the `m` flag in the caller's split logic.
const GOTCHA_HEADING = /^#{2,}\s+gotchas\s*$/i;
const ANY_HEADING = /^#{1,6}\s+\S/;

// The bullet TEXT used for idempotency: strip a leading "- ", an optional ISO-date prefix
// ("YYYY-MM-DD: "), and surrounding whitespace, then lowercase. So the same gotcha added on two
// different days (or with/without a date) is recognized as a duplicate.
export function gotchaKey(line: string): string {
  return line
    .replace(/^\s*[-*]\s+/, '')
    .replace(/^\d{4}-\d{2}-\d{2}:\s*/, '')
    .trim()
    .toLowerCase();
}

/**
 * Append a dated gotcha bullet to a skill body's `## Gotchas` section.
 *
 * @param body    the current skill body (markdown).
 * @param gotcha  the raw gotcha text (no leading bullet/date).
 * @param dateStr the ISO date prefix (defaults to today, UTC YYYY-MM-DD).
 * @returns `{ body, changed }` — `changed=false` when the gotcha is already present (idempotent),
 *          in which case `body` is returned unchanged so the caller can skip the PATCH.
 */
export function mergeGotcha(
  body: string,
  gotcha: string,
  dateStr: string = new Date().toISOString().slice(0, 10)
): { body: string; changed: boolean } {
  const text = String(gotcha ?? '').trim();
  if (!text) return { body, changed: false };
  const bullet = `- ${dateStr}: ${text}`;
  const wantKey = gotchaKey(bullet);

  // Normalize line endings for parsing; we rebuild with '\n'.
  const lines = String(body ?? '').replace(/\r\n/g, '\n').split('\n');

  // Find the Gotchas heading and the end of its section (next heading or EOF).
  let headingIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (GOTCHA_HEADING.test(lines[i])) { headingIdx = i; break; }
  }

  if (headingIdx === -1) {
    // No section — create one. trimEnd the body so we don't pile blank lines.
    const base = lines.join('\n').trimEnd();
    return { body: `${base}\n\n## Gotchas\n${bullet}\n`, changed: true };
  }

  // Section runs from headingIdx+1 up to (but not including) the next heading.
  let sectionEnd = lines.length;
  for (let i = headingIdx + 1; i < lines.length; i++) {
    if (ANY_HEADING.test(lines[i])) { sectionEnd = i; break; }
  }

  // Idempotency: if any existing bullet in the section matches the gotcha text, no-op.
  for (let i = headingIdx + 1; i < sectionEnd; i++) {
    const ln = lines[i];
    if (ln.trim() && gotchaKey(ln) === wantKey) return { body, changed: false };
  }

  // Insert the bullet at the end of the section, after the last non-blank line so the new entry
  // sits flush under the existing bullets (not separated by the section's trailing blank lines).
  let insertAt = sectionEnd;
  while (insertAt > headingIdx + 1 && lines[insertAt - 1].trim() === '') insertAt--;
  lines.splice(insertAt, 0, bullet);

  return { body: lines.join('\n'), changed: true };
}
