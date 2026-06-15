---
title: Find duplicate or double charges across cards and bank accounts
baseline: true
probe: find any duplicate or double charges in our transactions
tags: duplicate charges, double charge, paying twice, same vendor, redundant subscriptions, card spend, bank spend, brex, ramp, mercury, dedupe, finance
---
Use this whenever the operator suspects DOUBLE SPENDING — "are we paying for the same tool twice?",
"same vendor on different cards", "double-charge", "duplicate subscriptions", "paying twice". The job
is a CONCRETE LIST of suspected duplicates grounded in real spend, not a how-to.

RULES (follow exactly):
- Read spend from EVERY bound card/bank source (brex AND ramp AND mercury — whichever are active),
  not just the first that returns data. Bank accounts often hold INCOMING revenue, not spend — still
  read them, but the duplicates usually live across the CARDS.
- NORMALIZE vendor names before comparing ("AWS" = "Amazon Web Services", "Google" = "Google Workspace")
  — duplicates hide behind spelling/casing differences.
- GROUP by vendor across all sources and FLAG: (a) the same vendor charged on more than one account,
  and (b) two near-identical amounts to the same vendor in the same period.
- DELIVER THE LIST THIS TURN. The deliverable is the concrete flagged set — produce it in your reply
  NOW. Never end the turn on "let me compile the analysis" / "let me pull the data": reading the
  sources is step one, not the answer. If you've read the sources, the next thing you emit IS the list.
- GROUND every flag: vendor + each place it appears + the amounts, all traced to charges you actually
  read. Never invent a duplicate; if nothing is duplicated, say so plainly (that is a valid answer).
- READ-ONLY: flagging a duplicate is analysis; cancelling/refunding a subscription is a separate gated
  action — surface the recommendation, don't act on it.

Procedure:
1. ENUMERATE the active spend connectors (the `brex_*` / `ramp_*` / `mercury_*` tools you hold), then
   pull transactions from EACH — don't stop at the first.
2. NORMALIZE + GROUP by vendor across every source.
3. FLAG vendors that appear on 2+ accounts, or near-identical repeat charges to one vendor.
4. OUTPUT a GFM table NOW: one row per suspected duplicate — `vendor | where it appears (account + amount) | why flagged`. Worst/most-confident first. Then a one-line "what I'd cancel" recommendation (not an action).

Anti-patterns this kills: reading one card and answering; a generic "here's how you'd find duplicates"
explanation; ending the turn on "let me compile…" with no list; inventing a duplicate that isn't in the
data. Proven by `R-find-duplicate-charges` (whose C4 demands a concrete list, not a method, delivered).
