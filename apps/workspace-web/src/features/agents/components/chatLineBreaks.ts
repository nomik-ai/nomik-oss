// Chat line-break semantics for the agent surface.
//
// In a chat surface a lone newline means "new line" — the universal
// Slack / Discord / GitHub-comment convention — NOT CommonMark's *soft* break that
// collapses to a single space. Our renderer is `markdown-to-jsx` (no `breaks`
// option), which faithfully emits a soft `\n` inside a `<p>`; HTML then collapses
// it to a space, so agent/human messages that press Enter between lines render as
// one run-on line (e.g. a hand-typed "Pending actions" list jammed onto a row).
//
// Verified against markdown-to-jsx@9 via react-dom/server (see chatLineBreaks.test.ts):
//   "a\nb"   -> <p>a\nb</p>      (the bug: newline collapses to a space)
//   "a  \nb" -> <p>a<br/>b</p>   (markdown hard break — the fix)
//
// So we rewrite each *soft* newline into a markdown hard break (two trailing
// spaces). This is the single chokepoint for ALL rendered markdown on the agent
// surface — freeform message bodies, BlockKit `markdown`/`section` widget blocks
// (widgetBlockViews renders them through ChatMarkdown), trace narration, and board
// dialogs — so the whole class is fixed in one place.
//
// What we must NOT touch, or we'd corrupt structure that already line-breaks itself:
//   • fenced-code interiors — whitespace is load-bearing there;
//   • a line that IS a block construct (list item, blockquote, heading, table row,
//     thematic rule), or whose NEXT line starts one — a trailing-space break is
//     wrong/redundant and can break the construct (e.g. a `| a | b |` table row,
//     or a paragraph the following list is meant to interrupt).
// Blank-line paragraph breaks pass through untouched.

// Opening/closing fence delimiter (``` or ~~~, optionally indented).
const FENCE_RE = /^\s*(`{3,}|~{3,})/
// A line a markdown block construct already breaks on its own: list item
// (`- ` / `* ` / `+ ` / `1.` / `1)`), blockquote (`>`), ATX heading (`# `), or a
// table row / GFM delimiter row (leading `|`).
const BLOCK_LINE_RE = /^\s*(?:[-*+] |\d{1,9}[.)] |>|#{1,6} |\|)/
// Thematic break / setext underline: ---, ***, ___ (whole line).
const RULE_RE = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/
// GFM table delimiter row WITHOUT a leading pipe, e.g. "Name | Role" under "--- | ---".
// Matches the dash/colon delimiter line so we don't break the header row above it.
const TABLE_DELIM_RE = /^\s*:?-{1,}:?\s*(?:\|\s*:?-{1,}:?\s*)+\|?\s*$/
// Already ends in a markdown hard break (two+ spaces or a trailing backslash).
const HARD_BREAK_RE = /(?: {2,}|\\)$/

/** Returns true when `line` is a structural line we must never give a hard break,
 *  AND whose presence as the *next* line means the previous line should be left
 *  alone so the construct can start/interrupt cleanly. */
function isStructural(line: string): boolean {
  return BLOCK_LINE_RE.test(line) || RULE_RE.test(line) || TABLE_DELIM_RE.test(line)
}

/**
 * Convert soft newlines to markdown hard breaks so the chat surface renders a lone
 * `\n` as a line break, while leaving fenced code and block constructs intact.
 */
export function applyChatLineBreaks(src: string): string {
  if (!src.includes('\n')) return src
  const lines = src.split('\n')
  let inFence = false
  let fenceChar = ''
  let fenceLen = 0

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]

    const fence = FENCE_RE.exec(line)
    if (fence) {
      const marker = fence[1]
      if (!inFence) {
        inFence = true
        fenceChar = marker[0]
        fenceLen = marker.length
      } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
        inFence = false
      }
      continue // never modify a fence delimiter line
    }
    if (inFence) continue // never modify a fence interior

    const next = lines[i + 1]
    if (next === undefined || next.trim() === '' || line.trim() === '') continue // paragraph break / blank
    if (HARD_BREAK_RE.test(line)) continue // already a hard break
    if (isStructural(line) || isStructural(next)) continue // line, or the line it would join, is its own construct

    lines[i] = `${line}  ` // markdown hard break
  }

  return lines.join('\n')
}
