// Reply-post gate predicate (INCIDENT-2026-06-01-silence-decision-leaks-as-posted-message).
//
// A turn that decided to STAY SILENT must produce ZERO channel output. But a model marks a
// non-reply with a visible aside — `*(silence — reason)*`, `(silence)`, a leading `Silence — …`,
// a bare `...` / `…`, or whitespace — and the reply-gate used to post it verbatim (the gate only
// checked `replyText.trim()` non-empty, which a `*(silence…)*` aside passes). The result: a silence
// DECISION leaked as a channel message.
//
// `isNoReply` is the robust, deterministic half of the fix: the gate treats any no-substance turn
// as a no-reply and suppresses both the channel post AND the `reply_posted` event. It does NOT
// depend on persona adherence (the persona "emit nothing" rule degraded under prompt churn — see
// INCIDENT-2026-06-01-followthrough-adherence-regressed-under-prompt-churn), so the channel stays
// clean even when the model still writes an aside.
//
// Tight by design — only the documented leak shapes, to avoid suppressing a legitimate message
// that merely opens with the word "silence" (e.g. "Silence on #metrics is worrying — …"): every
// rule matches the WHOLE core token (or the `silence —/:` aside head), never a substring, so a
// real sentence that begins with one of these words is posted normally.
//
// 2026-06-01 RE-VERIFY (QA re-K-sample on image 340fb2e): the model shifted to SHORTER forms that
// slipped the original gate — "Silence." (trailing period), "*Silence.*", "*stays silent*". Fix:
// strip trailing sentence punctuation before matching, and broaden to the observed no-substance
// synonyms ("stays/stay/staying silent", "no reply (needed)", "nothing to add/for me", "n/a").
export function isNoReply(text: string): boolean {
  const t = (text ?? '').trim();
  if (t === '') return true;                                  // empty / whitespace-only
  // 1) Strip surrounding markdown emphasis + wrappers to expose the core token. Brackets/braces
  //    are included: the model wraps asides as `*[silence — …]*` and a bare `[` defeated the strip
  //    (2026-06-01 third leak form). Angle brackets are NOT stripped — they carry real content
  //    (mentions, `channel.<id>`), so eating them would suppress legitimate messages.
  const stripped = t.replace(/^[*_~`([{\s]+/, '').replace(/[*_~`)\]}\s]+$/, '');
  // 2) Bare ellipsis ("...", "…") — checked BEFORE trailing-punctuation strip (else "…" → "").
  if (/^(\.{2,}|…+)$/.test(stripped)) return true;
  // 3) Drop trailing sentence punctuation so "Silence." / "Silence!" reduce to "Silence".
  const core = stripped.replace(/[.!…]+$/, '').trim();
  if (core === '') return true;                               // punctuation-only ("!", ".")
  // 4) Whole-string no-substance / explicit-silence forms (anchored — never a substring).
  if (/^(silence|stays? silent|staying silent|no reply( needed)?|nothing (to add|for me)|n\/?a)$/i.test(core)) return true;
  // 5) No-substance aside head + dash/colon then prose: "Silence — reason", "Silence: reason",
  //    and the other no-substance heads ("no reply needed — social chatter", "staying silent — …",
  //    "nothing for me — …") — the 2026-06-02 residual: the dash-led form leaked on non-"silence" heads.
  if (/^(silence|no reply( needed)?|stays? silent|staying silent|nothing (to add|for me))\s*[—–\-:]/i.test(core)) return true;
  // 6) Self-referential silence VERDICT — a short meta-statement about the agent's OWN non-response
  //    ("Silence is the right answer here", "Staying quiet here", "No reply needed"). Every pattern
  //    is END-ANCHORED + length-bounded, so a real sentence that merely opens this way is NOT
  //    suppressed ("Silence on #metrics is worrying — …", "Silence is golden, but the Q3 numbers …",
  //    "No response from the vendor yet …"). 2026-06-01 sentence-subject leak form; gate is a tight
  //    backstop — the durable fix is the persona "emit nothing" clause (it can't leak what's never written).
  if (core.length <= 80 && !/\n/.test(core) && (
    /^silence\s+(is|seems|feels|was|'?s|would be|here is)\s+(the\s+|a\s+)?(right|correct|best|wise|sane|appropriate|smart|safer?|only|better)(\s+(answer|move|response|call|play|option|choice|thing|approach))?(\s+(here|now|tbh|imo|in this case|for now))?$/i.test(core) ||
    /^(i'?ll\s+|i\s+will\s+|i'?m\s+|let'?s\s+|just\s+)?(stay|stays|staying|remain|remaining|keep|keeping|going|sit|sitting)\s+(silent|quiet)(\s+(here|now|on this|for now|on this one))?$/i.test(core) ||
    /^(no|nothing)\s+(reply|response|comment|action|answer|input)\s+(needed|warranted|required|necessary)(\s+(here|now|from me|on this))?$/i.test(core)
  )) return true;
  // 7) Trailing parenthetical silence-DECISION marker on an otherwise-SUBSTANTIVE turn — the agent
  //    posted real text (typically a peer-directed-mention courtesy redirect: "@frontend-eng should take
  //    a look") but TAGGED it with its own "(staying silent)" meta-note, i.e. it DECIDED to stay silent
  //    and leaked the redirect anyway. The multi-agent pile-on leak shape (S09 live probe:
  //    L-fleet-silence-decision-leaks-as-redirect / INC-2026-06-02). The parenthetical is the agent's
  //    EXPLICIT intent signal — no legitimate message ends with "(staying silent)" — so honor the intent
  //    and suppress the whole turn. END-ANCHORED on the closing paren so a message that merely CONTAINS the
  //    words mid-sentence, or ends with a non-silence parenthetical ("(see #billing)", "(keep it quiet)" —
  //    no stay/silent-decision adjacency), is posted normally.
  if (
    /\(\s*((i'?ll|i\s+will|i'?m|i\s+am|just)\s+)?(stay(ing)?|remain(ing)?)?\s*(silent|quiet)\s*[.!…]*\)[\s.!…]*$/i.test(t) ||
    /\(\s*(no\s+(reply|response|comment)(\s+needed)?|silence|nothing\s+(to\s+add|for\s+me))\s*[.!…]*\)[\s.!…]*$/i.test(t)
  ) return true;
  return false;
}
