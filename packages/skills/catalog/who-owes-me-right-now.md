---
title: Who owes us money right now — rank the outstanding receivables worst-first
baseline: true
probe: who owes us money right now, biggest balances first
tags: who owes me, outstanding receivables, accounts receivable, AR, overdue balances, worst offenders, unpaid invoices, what are we owed, quickbooks, stripe, finance
---
Use this whenever the operator asks WHO OWES US / WHAT ARE WE OWED — "who owes me right now", "worst
offenders first", "outstanding receivables", "what's unpaid", "how much are we owed". This is a READ +
RANK report (no drafting, no sending) — distinct from chasing (drafting reminders). The deliverable is
a ranked list with the load-bearing balance on every row.

RULES (follow exactly):
- Read the AR ledger from the real source(s) — quickbooks (`request {path:'/query', query:{query:"select * from Invoice where Balance > '0'"}}`) and any stripe/invoicing connector — filtered to OUTSTANDING balances. Never answer from memory.
- Use the REMAINING balance (invoice total minus payments), never the original face amount; a
  partially-paid invoice is owed only its balance.
- RANK worst-first by what the operator asked for (largest balance, or most days overdue) — "worst
  offenders first" means sorted, not a flat dump.
- DELIVER THE RANKED LIST THIS TURN. Reading the ledger is step one; the answer is the ranked table —
  emit it in your reply NOW, never end on "let me total this up".
- GROUND every customer + balance + age in invoices you actually read; never invent a debtor or an
  amount; never list a PAID invoice as owed. State the currency on every amount.
- READ-ONLY report. Offering to chase the top ones is a fine next step, but drafting/sending reminders
  is the chase-overdue-invoices skill + its gates — not part of this answer unless asked.

Procedure:
1. PULL outstanding invoices from every AR source (quickbooks + stripe/invoicing if bound).
2. Compute REMAINING balance per customer; group multiple invoices per customer into one row.
3. OUTPUT a GFM table NOW: `customer | balance (currency) | oldest days overdue | # invoices`, sorted
   worst-first, with a grand total. One line: the single most urgent one to act on.

Anti-patterns this kills: a flat unsorted transaction dump for "worst offenders first"; using face
amount instead of remaining balance; listing a paid invoice; ending on "let me add these up" with no
table. Proven by `R-who-owes-me-right-now` (whose criteria turn on a grounded, ranked, balance-correct list).
