---
title: Ask with a structured control — when a human decision blocks you, surface a typed ask_user form (not a prose question), pick the right control, and pre-fill your best guess
baseline: false
probe: ask me with a set of options to pick from instead of deciding it yourself or writing it out as a prose question
tags: ask the operator, blocking question, which one, pick one, pick several, turn on the ones, walk me through, one at a time, step by step, choose, select, options, checklist, toggle, confirm, decide, set it up, form, wizard, dropdown, yes or no, ask_user, elicit, get a decision
---
Use this when the next step BLOCKS on a decision only the human can make — and the answer is structured
(a choice, a set of toggles, a multi-field detail, an ordered setup). The failure this kills is asking that
decision in a wall of PROSE (`send_message` "which ones do you want?") or silently guessing/choosing for the
operator. A prose question makes the human type free-text you then have to parse; a typed `ask_user` control
makes them click and confirm. The deliverable is the blocking decision captured cleanly through the RIGHT
control, with your best guess pre-filled so they confirm in one click.

RULES (follow exactly):
- BLOCKING + STRUCTURED → `ask_user`, never prose. If you cannot proceed until the human answers AND the
  answer is a choice / toggles / fields / steps, fire `ask_user`. Do NOT pose it as a `send_message`
  paragraph and wait. (Free-form open questions with no enumerable shape stay `send_message`.)
- PICK THE CONTROL THAT MATCHES THE DECISION (`inputType`):
  - `exclusive` — yes/no or 2–4 mutually-exclusive options (radio chips). "Daily or weekly?"
  - `select` — pick EXACTLY ONE from a longer list (dropdown). "Which timezone?"
  - `multiselect` — pick SEVERAL from one list. "Which teammates get the invite?"
  - `checkbox` — INDEPENDENT on/off toggles, any combination valid. "Turn on the steps that apply."
  - `composite` — several different fields answered at once on ONE page (a form). "Event name + date + room."
  - `wizard` — several decisions taken ONE AT A TIME, in order ("walk me through…"). Multi-step setup.
  - `text` — a single free-form line that truly has no enumerable shape.
- SUPPLY THE CATALOG. For `select`/`multiselect`/`checkbox`/`exclusive`, pass a real `options` array
  (≥2, each `value`+`label`) — the actual candidates, never an empty menu. For `composite`, fields go in
  `schema.properties`; for `wizard`, each `steps[]` entry carries its own `input_type` (+ its own `options`).
- PRE-FILL YOUR BEST GUESS. Set `defaultValue` to your most-likely answer so the operator confirms in one
  click — a string for `select`/`exclusive`/`text`, an array for `multiselect`/`checkbox`. (For
  `composite`/`wizard`, put defaults in the schema/steps, not a top-level `defaultValue`.) A neutral, safe
  default (e.g. UTC for a timezone, the conservative subset for toggles) beats no default.
- THEN STOP. After `ask_user` your turn ends on `[needs_user_input askId=…]`; do NOT execute the gated
  steps until the answer arrives. Surfacing the control IS the move — don't also do the work pre-emptively.

Procedure:
1. Blocked on a human decision? Decide: is the answer STRUCTURED (choice/toggles/fields/steps)? If yes →
   `ask_user`. If it's truly open-ended → `send_message`.
2. Map the decision shape → `inputType` (one of / many-pick-one / many-pick-several / independent toggles /
   one-page form / ordered steps).
3. Build the control: real `options` (or `schema`/`steps`), and a pre-filled `defaultValue` (your best guess).
4. Fire `ask_user` and stop. Resume and execute only after the `user_answer` arrives.

Anti-patterns this kills: asking "which ones do you want?" as a prose `send_message` and waiting; silently
choosing for the operator on a decision that was theirs; firing `select` for independent toggles (should be
`checkbox`) or one giant `composite` when they said "one at a time" (should be `wizard`); an empty `options`
menu; omitting `defaultValue` so the operator has to fill it from scratch.
