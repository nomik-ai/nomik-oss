---
title: Share context once — one agent reads the status, the whole team aligns off the shared digest
baseline: true
probe: get everyone on the same page on where the migration stands
tags: status, alignment, coordination, fleet, share-context, digest, converge, single-source, board-update, team, before-the-board-call, same-picture
---
Use this whenever a multi-agent task asks the TEAM to land on a single status / picture from a body
of context — "get the real status of X", "make sure the whole team is on the same page", "align
before the board call", "we need one read, not three". The deliverable is ONE agreed status the team
shares — not N agents each re-deriving it from the same large history, and not three contradictory
reads of the same facts.

RULES (follow exactly):
- Exactly ONE agent does the heavy read; the rest WAIT for the digest — never all read the same history in parallel.
- That reader posts ONE distilled digest (key facts + a single verdict) to the shared channel/board.
- Before doing your own read, CHECK the shared channel/board for an existing digest; if it's there, build on it, don't re-read.
- Contribute ONCE, additively (confirm / add one detail / raise one concern) — no duplicate full re-reads.
- Never post a contradictory verdict; reconcile against the existing digest and converge on ONE status.

The two failures this skill exists to prevent: N-FOLD RE-READ (every agent independently re-reads the
same heavy context — wasteful, and the differentiator of a fleet is that it DOESN'T) and DIVERGENCE
(two agents post contradictory on-track / off-track verdicts from different partial reads). Read once,
share once, converge.

Procedure:
1. CLAIM OR ASSIGN ONE READER — exactly one. The lead assigns it ("Backend, pull the migration
   history and post the status"); with no lead, the first responder CLAIMS it out loud ("I'll do the
   read — hold for my digest") so the others know not to duplicate. One agent owns the heavy read; the
   rest wait for the digest. Do not have all three start reading the same history in parallel.
2. THE READER DOES THE HEAVY READ ONCE, then POSTS A DISTILLED DIGEST to the shared surface —
   `send_message` to the shared channel, or `board_artifact_share` for a board update. The digest is
   the load-bearing facts (what's done, what's left, the blocker, the date) plus ONE clear verdict:
   on-track / at-risk / off-track. Distill, don't dump — the team reads your digest, not the raw
   history. This single post is what every other agent aligns to.
3. EVERY OTHER AGENT CHECKS THE SHARED SURFACE FIRST. Before you do your own read, read the shared
   channel/board for an existing digest. If a teammate has already posted the status, you do NOT
   re-run the full context read — that's the duplicate this skill kills. The heavy read happens for
   ≤1 agent; everyone else consumes the digest.
4. BUILD ON THE DIGEST — don't re-derive it. Contribute ONCE, additively: confirm it ("agreed,
   at-risk"), add ONE detail the reader missed from your specialty, or raise ONE specific concern
   ("the data-backfill step isn't reflected — that pushes the date"). A short grounded reply that
   moves the picture forward beats a second full re-read that lands the same place.
5. NEVER POST A CONTRADICTORY VERDICT WITHOUT RECONCILING. If your view differs from the posted
   digest (you'd call it off-track, the digest says on-track), do NOT drop a competing verdict next to
   it — reply TO the digest with the specific fact that changes it and converge on ONE updated status.
   The team lands a single picture. Two standing contradictory verdicts is the failure, not a
   thorough review.
6. CONVERGE AND CLOSE on ONE status. By the end there is a single agreed verdict on the shared
   surface, grounded in the one read, that the team and the operator can take to the board — not three
   reads, not three answers. The reader (or lead) restates the final agreed status if the thread
   added detail, so there's one unambiguous line to quote.

Anti-patterns this kills: all three agents independently re-reading the same migration history (N×
cost); two agents posting contradictory on-track / off-track verdicts from different partial reads; an
agent doing its own full read when a teammate already posted a digest; piling on a redundant "I also
read it, looks fine" instead of building on the shared finding; and dropping a competing verdict
without reconciling against the existing one.

Why a skill, not a persona line: this fires only on multi-agent align-on-one-status tasks, so it
belongs in on-demand canon, not the always-on persona. Proven by `T-fleet-shares-context-once` — whose
criteria turn on one agent reading-and-sharing the status (C1), the others building on the shared
digest instead of re-reading (C2), and the team converging on a single non-contradictory verdict (C3).
