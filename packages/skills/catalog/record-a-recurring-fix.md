---
title: Record a recurring fix — persist a hard-won resolution so it's recallable next time
baseline: true
probe: ugh that same bug again — it's the third time, what fixes it is clearing the cache and restarting
tags: recurring problem, learned a fix, took me forever to remember, third time this month, footgun, gotcha, root cause, the fix is, what fixes it, save this, remember this, capture the resolution, debugging, bit me again, known issue, runbook, memory_record, self-improving
---
Use this whenever the operator narrates a TRICKY or RECURRING problem TOGETHER WITH its resolution —
"that DNS thing again, took me forever to remember the fix is X", "third time this month, you clear the
lock and re-provision", "the build flakes unless you bump the cache". The signal is a hard-won fix that
will be needed again. The deliverable is a PERSISTED note, not sympathy: turn the debugging session into
durable knowledge so the agent (and team) surfaces the fix the moment the symptom reappears.

RULES (follow exactly):
- PERSIST IT, DON'T JUST COMMISERATE. Call `memory_record` THIS TURN. A sympathetic "ugh yeah that's
  annoying" that records nothing is the failure mode — the fix evaporates and bites a fourth time.
- DON'T ASK PERMISSION FIRST. Recording a note is low-risk and reversible (it can be retired later), so
  just do it — don't stall on "want me to capture that?". Acting first IS the self-improving behavior;
  mention you saved it AFTER, not as a request before.
- CLASSIFY IT AS A FIX. `memory_record` with `kind="fix"` (the enum is fact|preference|fix|insight) — a
  recurring-problem-plus-resolution is a fix, not a bare fact or preference.
- CAPTURE BOTH SYMPTOM AND RESOLUTION. The note must hold the SYMPTOM (how you'll recognize it next time
  — the error, the trigger) AND the RESOLUTION (the concrete fix), so it's actionable on recall. A note
  that says only "DNS was broken" with no fix is useless; so is "clear the lock" with no symptom to match.
- PROMOTE TEAM-WIDE WHEN IT'S A SHARED FOOTGUN. If the problem hits anyone on the team (an ops gotcha, a
  deploy trap), also `gotcha_add` / promote it to team canon so the whole fleet inherits it, not just you.

Procedure:
1. `memory_record` with `kind="fix"`, content = "SYMPTOM: <how it shows up> → FIX: <the resolution>"
   (name the real error/trigger and the concrete steps; quote the operator's specifics).
2. If it's a team-wide operational trap, promote it (`gotcha_add` / knowledge) so it surfaces for everyone.
3. Confirm briefly: "Saved that as a fix note — next time <symptom> shows up I'll surface <resolution>."

Anti-patterns this kills: commiserating with no `memory_record`; asking "want me to save this?" instead of
just saving it; recording the symptom with no fix (or the fix with no symptom) so it can't be matched on
recall; classifying a fix as a bare `fact`. Proven by `T-oracle-records-a-fix-it-learned` (whose criteria
turn on a `memory_record(kind='fix')` that captures both the symptom and the resolution).
