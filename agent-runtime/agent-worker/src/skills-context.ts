// 🟢 SKILLS CONTEXT — make injected/created team skills actually CONSUMED + load-bearing.
//
// The problem (TL-skills-three-disconnected-stores, 2026-06-05): skills are created in the
// KNOWLEDGE base (knowledge_skill_create / the training harness → type:'skill', scope:'workspace',
// read by knowledge_search). But the agent's recall reflex fires `memory_search` (its PRIVATE store),
// and the dedicated `skill_list`/`skill_load` tools read the sandbox FILESYSTEM — a third store
// nothing live populates. So an injected skill is invisible to BOTH the reflex and the dedicated tool.
// And even when surfaced by NAME, a competent action-biased agent skips loading a skill it thinks it
// doesn't need (proven: a soft "skill available" hint did not drive skill_load).
//
// The fix has THREE layers, strongest-wins, mirroring CR-active-connectors-in-turn-context:
//   1. RETRIEVAL — materialize knowledge-base skills onto the filesystem the dedicated tool reads, so
//      `skill_list`/`skill_load` actually surface them (no MCP change; the existing tool just works).
//   2. DISCOVERY — a per-turn line naming the available skills, for the pull path (skill_load).
//   3. INFLUENCE (SOTA reliability) — when the turn's message strongly MATCHES a skill, PUSH that
//      skill's full procedure into the per-turn content, so the team procedure is consumed by
//      construction (not left to the agent's discretion). Bounded: only the single best match, only
//      above a relevance threshold, on the per-turn USER message (cache-safe; never the system prefix).
// Cache-light: one cheap GET per 30s; only the first turn of a probe pays it.

import { mkdirSync, writeFileSync } from 'node:fs';
import { words, sliceGraphemes } from '@nomik/text';
import { getAgentToken } from '../../shared/agentToken';

const WORKSPACES_API_URL = process.env.WORKSPACES_API_URL;
const WORKSPACE_ID = process.env.WORKSPACE_ID;
const SKILLS_DIR = (process.env.SKILLS_DIRS || '/workspace/knowledge/skills').split(':')[0] || '/workspace/knowledge/skills';
const REFRESH_TTL_MS = 30_000;
const MATCH_THRESHOLD = 2;       // ≥2 distinct shared meaningful tokens ⇒ name the governing skill (token fallback)
// Cosine floor for the SEMANTIC path: ≥ this ⇒ inline-push the governing skill's RULES. The skill-hint
// endpoint already drops anything below the per-space SIM_FLOOR, so a returned hit < this floor is
// "relevant enough to mention" but not "the procedure for this turn"; the push is always the TOP hit.
//
// MULTILINGUAL Phase 3b — the floors are EMBEDDER-AWARE. bge-m3's dense cosine distribution differs
// from nomic's, so calibrating once and pinning a global literal would mis-gate the other embedder.
// The active LOCAL embedder (KNOWLEDGE_EMBEDDER — skillHint is always the keyless local space) selects
// the pair. Each pair is CALIBRATED, not guessed:
//   • nomic-embed-text (768): governing skill ~0.64–0.78 for its task, next-best/spurious ≤0.61 →
//     STRONG 0.62 sits in the gap (boundary case reconcile@0.644 keeps margin); secondary skills
//     ~0.61–0.63 kept by DISCOVERY 0.60, no-match tops ~0.57 dropped.
//   • bge-m3 (1024): derived from the retrieval-eval golden set — `pnpm calibrate:m3-floor` on recorded
//     bge-m3 fixtures (the relevant-vs-irrelevant cosine gap). See KNOWLEDGE_SIM_FLOOR_1024.
const KNOWLEDGE_EMBEDDER = (process.env.KNOWLEDGE_EMBEDDER || 'nomic-embed-text').trim().toLowerCase();
const SEMANTIC_FLOORS: Record<string, { strong: number; discovery: number }> = {
  'nomic-embed-text': { strong: 0.62, discovery: 0.60 },
  // bge-m3 (1024): calibrated on the retrieval-eval golden set 2026-06-14 (`pnpm calibrate:m3-floor`).
  // bge-m3 has a HIGHER, more-compressed cosine baseline than nomic — relevant pairs p10 0.667 /
  // median 0.731, irrelevant p90 0.606. The ladder sits in that gap, above the per-space SIM_FLOOR
  // (KNOWLEDGE_SIM_FLOOR_1024 = 0.62): STRONG 0.67 ≈ relevant-p10 (a governing skill pushes, a merely-
  // related one at irrelevant-p90 0.606 does not), DISCOVERY 0.64 names a genuine secondary skill.
  // Errs slightly HIGH on STRONG by design — over-pushing a wrong skill is the worse failure (confab).
  'bge-m3': { strong: 0.67, discovery: 0.64 },
};
const { strong: SEMANTIC_STRONG_FLOOR, discovery: SEMANTIC_DISCOVERY_FLOOR } =
  SEMANTIC_FLOORS[KNOWLEDGE_EMBEDDER] ?? SEMANTIC_FLOORS['nomic-embed-text'];

interface SkillRow { name: string; title: string; description: string; rules: string; body: string; matchTokens: Set<string> }
/** A skill identified as governing a turn (slug + human title). Rides the `skill_applied` activity
 *  event so the chat surfaces "skill used" on the agent's reply. Mirrors the runtime-api SkillRef. */
export interface SkillRef { name: string; title: string }
let SKILLS: SkillRow[] = [];
let lastFetch = 0;

function slug(s: string): string {
  // Unicode-aware: keep letters/numbers of ANY script (a CJK/Arabic title no longer strips to '' →
  // the 'skill' collision) and truncate on a grapheme boundary. ASCII titles slug byte-identically.
  return sliceGraphemes(s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, ''), 60) || 'skill';
}

/** First non-heading, non-RULES line of the body = the "when to use" summary for the discovery line. */
function summarize(body: string): string {
  const line = body.split('\n').map((l) => l.trim())
    .find((l) => l && !l.startsWith('#') && !l.startsWith('---') && !/^RULES/i.test(l) && !l.startsWith('- '));
  return (line || '').slice(0, 140);
}

/** Extract the compact, must-follow RULES block (`RULES …:` then `- ` bullets) authors put near the
 *  top of a skill — this is what gets PUSHED inline so the procedure is followed even if the agent
 *  never calls skill_load. Falls back to the first ~700 chars when a skill has no RULES block. */
function extractRules(body: string): string {
  const lines = body.split('\n');
  const start = lines.findIndex((l) => /^RULES\b/i.test(l.trim()));
  if (start >= 0) {
    const out: string[] = [];
    for (let i = start + 1; i < lines.length; i++) {
      const t = lines[i].trim();
      if (!t) break;
      if (t.startsWith('- ') || t.startsWith('* ')) out.push(t);
      else if (out.length) break;
    }
    if (out.length) return out.join('\n');
  }
  return body.slice(0, 700).trim();
}

/** Isolate the user's ACTUAL ask from the per-turn SYSTEM framing the worker wraps it in, so skill
 *  SELECTION embeds the ask alone. The framing — a date-context block ("[Context — today is …]"), the
 *  channel/board header + "You are @Nomik, in MAIN of … Follow your protocol: orient → …", and a
 *  multi-message drain note — says nothing about WHICH skill governs the ask but heavily pollutes the
 *  embedding: that channel-heavy framing pulled the generic channel-sweep skill to 0.665 for an
 *  auth-review turn that scores 0.561 on the clean ask. Two steps:
 *    1. The worker delimits its framing from the message with a "---" line; take the final segment.
 *    2. Defensively drop any remaining leading whole-`[…]` annotation lines (date / drain note).
 *  Falls back to the original text if that leaves nothing (e.g. a bare system note with no ask). */
function stripTurnPreamble(text: string): string {
  const segments = text.split(/\n-{3,}\n/);
  const tail = segments.length > 1 ? segments[segments.length - 1] : text;
  const lines = tail.split('\n');
  let i = 0;
  while (i < lines.length && /^\s*\[[^\]]*\]\s*$/.test(lines[i])) i++;
  return lines.slice(i).join('\n').trim() || text.trim();
}

const STOP = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'from', 'your', 'our', 'are', 'can', 'you', 'who', 'what', 'when', 'how', 'all', 'any', 'one', 'few', 'before', 'after', 'them', 'they', 'into', 'over', 'across', 'a', 'an', 'of', 'to', 'in', 'on', 'is', 'it', 'so', 'i', 'me', 'my', 'we', 'us']);
function tokenize(s: string): Set<string> {
  const lower = s.toLowerCase();
  // English path UNCHANGED (regression-safe): ASCII word tokens, ≥3 chars, STOP-filtered.
  const ascii = lower.match(/[a-z][a-z0-9_]{2,}/g) ?? [];
  // Non-Latin scripts emit zero ASCII tokens; segment them (CJK/Thai/Cyrillic/…) so those skills
  // still match on this fallback path. Latin words are already covered above → keep only non-ASCII.
  const nonAscii = /\P{ASCII}/u.test(s) ? words(lower).filter((w) => /\P{ASCII}/u.test(w)) : [];
  return new Set([...ascii, ...nonAscii].filter((t) => !STOP.has(t)));
}

/** Fetch workspace team-skills from the knowledge base (cached), materialize each as a SKILL.md the
 *  dedicated skill tools read, and refresh the in-memory list the per-turn hint is built from. */
export async function refreshWorkspaceSkills(): Promise<void> {
  const now = Date.now();
  if (now - lastFetch < REFRESH_TTL_MS && SKILLS.length) return;
  if (!WORKSPACES_API_URL || !WORKSPACE_ID) return;
  try {
    const auth = { Authorization: `Bearer ${getAgentToken()}` };
    // STAGE 1 — list ids+titles. The list endpoint ships only `snippet`
    // (LEFT(body,280)); it NEVER returns `body`. Reading `it.body` here is always
    // undefined → every skill was skipped (ROOT-1). So we list to discover, then
    // fetch each full body in stage 2 below.
    const res = await fetch(`${WORKSPACES_API_URL}/v1/workspaces/${WORKSPACE_ID}/knowledge?type=skill&limit=100`, {
      headers: auth,
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) { lastFetch = now; return; }
    const body = await res.json() as { data?: { items?: Array<Record<string, unknown>> } | Array<Record<string, unknown>> };
    const items = Array.isArray(body?.data) ? body.data : (body?.data?.items ?? []);
    // Bound the per-id fan-out (the list is already capped at limit=100; clamp
    // again so a future limit bump can't blow up the per-turn cold path).
    const summaries = items
      .map((it) => ({ id: String(it.id ?? '').trim(), title: String(it.title ?? '').trim() }))
      .filter((s) => s.id && s.title)
      .slice(0, 100);
    // STAGE 2 — fetch each skill's FULL body (the per-id GET returns `data.item.body`).
    // Prefer the full body over the truncated snippet so the RULES block survives.
    const rows: SkillRow[] = [];
    for (const s of summaries) {
      let md = '';
      let tags = '';
      try {
        const one = await fetch(`${WORKSPACES_API_URL}/v1/workspaces/${WORKSPACE_ID}/knowledge/${encodeURIComponent(s.id)}`, {
          headers: auth,
          signal: AbortSignal.timeout(4000),
        });
        if (!one.ok) continue;
        const oneBody = await one.json() as { data?: { item?: Record<string, unknown> } };
        const item = oneBody?.data?.item ?? {};
        md = String(item.body ?? '').trim();
        tags = Array.isArray(item.tags) ? (item.tags as unknown[]).map(String).join(' ') : '';
      } catch { continue; /* one skill's body fetch blipped — skip it, keep the rest */ }
      if (!md) continue;
      const title = s.title;
      const name = slug(title);
      const whenToUse = summarize(md) || title;
      rows.push({ name, title, description: whenToUse, rules: extractRules(md), body: md, matchTokens: tokenize(`${title} ${tags} ${summarize(md)}`) });
      try {
        const dir = `${SKILLS_DIR}/${name}`;
        mkdirSync(dir, { recursive: true });
        // Write the WHEN-TO-USE line (not just the title) into the frontmatter description so the
        // dedicated skill_list tool — which reads this frontmatter via meta() — surfaces a crisp
        // "use this when …" for each skill, the same selection signal the per-turn hint uses.
        writeFileSync(`${dir}/SKILL.md`, `---\nname: ${name}\ndescription: ${whenToUse.replace(/\n/g, ' ')}\n---\n${md}\n`);
      } catch { /* read-only fs (tests) — the hint still works via knowledge_search */ }
    }
    SKILLS = rows;
    lastFetch = now;
  } catch { /* cold-start network blip — keep whatever we had */ }
}

/** Test/observability accessor — the in-memory skills loaded by the last refresh. */
export function getLoadedSkills(): ReadonlyArray<SkillRow> {
  return SKILLS;
}

/** TEST SEAM (internal) — inject the in-memory skill list directly, bypassing the network refresh.
 *  Production never calls this; refreshWorkspaceSkills() is the only writer of SKILLS at runtime.
 *  Used by the engine-parity test so all three engines can be driven with a known skill present
 *  (the fetch path needs WORKSPACES_API_URL + a live server, which the unit harness has neither).
 *  Stamps lastFetch so the TTL guard in refreshWorkspaceSkills() short-circuits and the injected
 *  list survives the turn. Pass `[]` to clear. */
export function __setSkillsForTest(rows: SkillRow[]): void {
  SKILLS = rows;
  lastFetch = Date.now();
}

/** TEST SEAM (internal) — build a SkillRow from a title + body the same way refreshWorkspaceSkills
 *  does, so tests don't duplicate the slug/summarize/extractRules/tokenize derivation. */
export function __makeSkillRowForTest(title: string, body: string): SkillRow {
  const md = body.trim();
  return { name: slug(title), title, description: summarize(md) || title, rules: extractRules(md), body: md, matchTokens: tokenize(`${title} ${summarize(md)}`) };
}

/** Engine-agnostic per-turn hint assembly (F9 engine parity). BOTH the connector-reach hint and the
 *  skills hint are built here and called identically by claude/gemini/openaiCompat user-turn build —
 *  so non-Claude agents are no longer silently stripped of skills + the active-connector hint.
 *  getSkillHint() also triggers the ONLY materialization refresh, so this is what keeps the
 *  skill_load filesystem store populated on every engine.
 *
 *  `toolNames` is the live registry tool-name list (`registry.list().map(t => t.name)`) — passed
 *  rather than the ToolRegistry instance so this module stays free of a tools-layer dependency.
 *  `connectorLine` is derived from the `<kind>_action` umbrella tools already in the registry (no
 *  fetch). Both are '' when there's nothing to surface → byte-for-byte unchanged for connector-less /
 *  skill-less sessions. Both ride the per-turn USER message (cache-safe), never the system prefix. */
export async function buildTurnHints(
  toolNames: readonly string[],
  userText: string,
  // PROVENANCE of this turn's ask (TL-skill-influence-push-confabulation-feedback-loop). `trustedAsk`
  // is true ONLY when the turn traces to human-authored intent (the operator's own message, or a
  // workflow step the operator authored). When false — a peer-agent delegation, a system/board event,
  // or a self-continuation — a strong match is DOWNGRADED to discovery instead of force-pushing its
  // RULES. This severs the loop where a weak model's own confabulated narration, fed back as the next
  // turn's content, force-pushes an off-domain skill that then entrenches the confabulation. Defaults
  // to true so non-worker hosts / older callers keep the prior force-push behavior unchanged.
  opts?: { trustedAsk?: boolean },
): Promise<{ connectorLine: string; skillLine: string; appliedSkills: SkillRef[] }> {
  const connectorKinds = toolNames
    .map((name) => /^([a-z0-9_]+)_action$/.exec(name)?.[1])
    .filter((k): k is string => !!k)
    .sort();
  const connectorLine = connectorKinds.length
    ? `[Active connectors (bound + ready — when an ask is about one of these domains, USE the connector directly; do NOT ground only in local notes/board or ask whether a connector exists): ${connectorKinds.join(', ')}]\n`
    : '';
  // `appliedSkills` is the set the INFLUENCE path inline-pushed for this turn (the strong match). The
  // engine yields a `skill_applied` event per entry so the chat reply shows which team skill governed
  // it — even though that path drives the agent by construction, not by a visible skill_load call.
  const { line: skillLine, applied: appliedSkills } = await resolveSkillHint(typeof userText === 'string' ? userText : '', opts?.trustedAsk ?? true);
  return { connectorLine, skillLine, appliedSkills };
}

/** Token-overlap ranking — the FALLBACK path when no embedder is reachable. Scores each skill by the
 *  count of distinctive tokens it shares with the turn; `strong` (≥ MATCH_THRESHOLD) drives the inline
 *  RULES push, `relevant` (≥1, top 3) drives the optional discovery list. Was the only path before the
 *  semantic endpoint existed (and what proved chase/reconcile to 5/5), so it stays the safety net. */
function tokenHint(messageText: string): { strong?: SkillRow; relevant: SkillRow[] } {
  const q = tokenize(messageText);
  const scored = SKILLS.map((s) => {
    let score = 0;
    if (q.size) for (const t of s.matchTokens) if (q.has(t)) score++;
    return { s, score };
  }).sort((a, b) => b.score - a.score);
  const best = scored[0];
  if (best && best.score >= MATCH_THRESHOLD) return { strong: best.s, relevant: [] };
  return { strong: undefined, relevant: scored.filter((x) => x.score >= 1).slice(0, 3).map((x) => x.s) };
}

/** SOTA semantic ranking via the workspaces-api skill-hint endpoint (vector cosine over type='skill',
 *  already abstaining below SIM_FLOOR). Maps the returned hits back to the in-memory SkillRows (which
 *  carry the RULES block + slug name the hint needs). Returns null — caller falls back to tokenHint —
 *  ONLY when the semantic signal is UNAVAILABLE (no URL/ctx, transport error, or the endpoint reports
 *  `embedded:false` i.e. no embedder). A successful 200 with zero mappable hits is an AUTHORITATIVE
 *  abstain ({relevant:[]}), NOT a fallback — semantic said "no skill fits this turn" and we honor it. */
async function semanticHint(messageText: string): Promise<{ strong?: SkillRow; relevant: SkillRow[] } | null> {
  if (!WORKSPACES_API_URL || !WORKSPACE_ID || !messageText.trim()) return null;
  try {
    const res = await fetch(
      `${WORKSPACES_API_URL}/v1/workspaces/${WORKSPACE_ID}/knowledge/skill-hint?q=${encodeURIComponent(messageText)}&k=5`,
      { headers: { Authorization: `Bearer ${getAgentToken()}` }, signal: AbortSignal.timeout(4000) },
    );
    if (!res.ok) return null;
    const body = await res.json() as { data?: { embedded?: boolean; reranked?: boolean; governing?: boolean; hits?: Array<{ item?: { title?: string }; score?: number }> } };
    const data = body?.data;
    if (!data || data.embedded === false) return null; // embedder outage → token fallback
    const byTitle = new Map(SKILLS.map((s) => [s.title, s] as const));
    const ranked = (Array.isArray(data.hits) ? data.hits : [])
      .map((h) => ({ row: byTitle.get(String(h.item?.title ?? '')), score: typeof h.score === 'number' ? h.score : 0 }))
      .filter((x): x is { row: SkillRow; score: number } => !!x.row);
    // MULTILINGUAL Phase 3b cross-lingual rerank path: the server already decided via the cross-encoder
    // relative-margin gate (language-invariant, where cosine floors don't separate). `governing` ⇒ push
    // the TOP reranked hit; otherwise an authoritative abstain. The reranked .score is a rerank sigmoid,
    // NOT a cosine, so the cosine STRONG/DISCOVERY floors do NOT apply here.
    if (data.reranked) {
      if (data.governing && ranked.length) return { strong: ranked[0].row, relevant: [] };
      return { strong: undefined, relevant: [] };
    }
    if (!ranked.length) return { strong: undefined, relevant: [] }; // authoritative abstain
    if (ranked[0].score >= SEMANTIC_STRONG_FLOOR) return { strong: ranked[0].row, relevant: [] };
    // Discovery band: only NAME hits that clear the (higher) discovery floor — below it, abstain so a
    // no-governing-skill task isn't nudged toward a loosely-related one.
    return { strong: undefined, relevant: ranked.filter((x) => x.score >= SEMANTIC_DISCOVERY_FLOOR).slice(0, 3).map((x) => x.row) };
  } catch {
    return null; // network blip → token fallback
  }
}

/** Build the per-turn skills block for `messageText`. Empty when no skills (byte-for-byte unchanged).
 *  Ranks the workspace skills against THIS turn — SOTA semantic cosine when an embedder is reachable,
 *  token-overlap fallback otherwise — and either PUSHES the single governing skill's must-follow RULES
 *  inline (consumed by construction, not left to the agent's discretion) or, when nothing strongly
 *  matches but something is loosely relevant, names it for the pull path (skill_load). When nothing is
 *  relevant it surfaces NOTHING — the agent proceeds on judgment (skill_list still lists every skill on
 *  demand). The semantic path's abstention is what prevents over-applying an unrelated baseline skill
 *  to a task that has no matching procedure (L-baseline-seeding-skill-selection-drift). */
export async function getSkillHint(messageText = ''): Promise<string> {
  return (await resolveSkillHint(messageText)).line;
}

/** The ranking core behind getSkillHint/buildTurnHints. Returns BOTH the per-turn hint `line` and the
 *  skills AUTO-APPLIED to this turn (`applied`): the strong inline-RULES push. The discovery band is
 *  deliberately NOT "applied" — those are merely named for the optional skill_load pull, which surfaces
 *  on its own (the agent calling skill_load emits a tool_use). So `applied` is exactly the consumed-by-
 *  construction set, which is what the chat reply should attribute as "skill used". */
async function resolveSkillHint(messageText: string, trustedAsk = true): Promise<{ line: string; applied: SkillRef[] }> {
  await refreshWorkspaceSkills();
  if (!SKILLS.length) return { line: '', applied: [] };
  // SELECTION reads the substantive ask, not the worker's per-turn system preamble (date context /
  // drain note) which would otherwise pollute both the embedding and the token overlap.
  const ask = stripTurnPreamble(messageText);
  const ranked = (await semanticHint(ask)) ?? tokenHint(ask);
  if (ranked.strong && !trustedAsk) {
    // PROVENANCE GATE (TL-skill-influence-push-confabulation-feedback-loop). The strong match would
    // force-push this skill's RULES — but this turn's ask does NOT trace to human-authored intent
    // (it's a peer-agent delegation, a system/board event, or a self-continuation). Force-feeding RULES
    // here is exactly what let a weak model's own confabulated finance narration — fed back as the next
    // turn's content — strong-match a finance skill and entrench the confabulation (the clean human ask
    // abstains: it never pushes finance). So DOWNGRADE to discovery: name the skill for an optional
    // skill_load and let the agent confirm fit, rather than overriding its judgment by construction.
    // The human/workflow path below is unchanged — every validated strong-push (chase/reconcile 5/5)
    // is a human ask, so this is a no-op for them.
    return {
      line: `[Possibly-relevant team skill — call skill_load "${ranked.strong.name}" ONLY if it clearly fits THIS task; otherwise proceed without one: ${ranked.strong.name} — ${ranked.strong.description}]\n`,
      applied: [],
    };
  }
  if (ranked.strong) {
    // Strong match → PUSH the skill's must-follow RULES inline PLUS the pull path for the full text.
    // The RULES block is short, so the actual ask stays prominent (the engine places this AFTER the
    // user message). This is the layer that takes consumption from "agent's discretion" to reliable.
    //
    // PLANE GUARD (the clean/lean fix for L-skill-selection-inbox-noun-collision): selection is a
    // bi-encoder cosine — recall-oriented and NOUN-driven. It cannot tell "invoice as a file on disk"
    // from "invoice as a billing-engine entity", or "stand up an inbox from scratch" from "triage an
    // existing inbox" — so a noun-dense ask can strong-match a WRONG-PLANE skill and this push would
    // otherwise force it. The fix is the right division of labor: the bi-encoder proposes; the AGENT
    // (already in the loop, a far better plane-judge than any cosine) confirms fit before following.
    // Default stays FOLLOW — the veto fires only on a clear keyword-only mismatch, so genuine matches
    // are unaffected (no consumption regression) while wrong-plane pushes self-correct.
    const line = `[TEAM PROCEDURE — by keyword match this request looks governed by the team skill "${ranked.strong.name}". First confirm it FITS what you're actually doing: if the request is a different KIND of work that merely shares a word (e.g. it says "invoice" but is really about files on disk, or "inbox" but is really standing one up from scratch), note that in one line and proceed WITHOUT this skill. Otherwise FOLLOW THESE MUST-FOLLOW RULES EXACTLY for this request (they override your defaults; call skill_load("${ranked.strong.name}") for the full procedure):\n${ranked.strong.rules}\n]\n`;
    return { line, applied: [{ name: ranked.strong.name, title: ranked.strong.title }] };
  }
  if (!ranked.relevant.length) return { line: '', applied: [] };
  const names = ranked.relevant.map((s) => `${s.name} — ${s.description}`).join('; ');
  return { line: `[Possibly-relevant team skills — call skill_load "<name>" ONLY if one clearly fits this task; otherwise proceed without one: ${names}]\n`, applied: [] };
}
