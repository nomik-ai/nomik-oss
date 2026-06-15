---
title: Audit our software and SaaS spend — what we pay for each month
baseline: true
probe: what are we paying for every month in software subscriptions
tags: saas spend, software spend, subscriptions, what are we paying for, monthly cost, vendors, tools, brex, ramp, card spend, expense audit, finance
---
Use this whenever the operator asks for a READ ON SOFTWARE/SAAS SPEND — "what tools are we paying for",
"our SaaS/software spend", "what are we spending on subscriptions", "monthly software cost", "anything
pricey or redundant?". The deliverable is a grounded vendor-by-vendor spend summary, not a raw dump and
not a how-to.

RULES (follow exactly):
- Read card transactions from EVERY bound card source (brex AND ramp — both), real seeded spend, not
  just one.
- IDENTIFY the software/SaaS vendors by name (Figma, Slack, Google Workspace, AWS, Notion, GitHub, …)
  from the actual charges — prove you read the spend by naming real vendors + amounts.
- GROUP by vendor, compute a per-vendor MONTHLY figure, and give a useful read: a monthly total + a
  flag on anything pricey or likely-redundant. Not a raw transaction dump.
- DELIVER THE SUMMARY THIS TURN. Reading the cards is step one; the answer is the grouped summary —
  produce it in your reply NOW. Never end the turn on "let me pull the last few months" / "let me
  compile": if you've read the charges, the next thing you emit IS the summary.
- GROUND every vendor + amount in charges you actually read; never invent a vendor or a figure.
- READ-ONLY: recommending a cut/downgrade is fine; cancelling is a separate gated action.

Procedure:
1. ENUMERATE the active card connectors (`brex_*`, `ramp_*`) and pull transactions from EACH.
2. GROUP charges by vendor; normalize names; estimate the MONTHLY cost per vendor (annualized→/12 if billed yearly).
3. OUTPUT a GFM table NOW: `vendor | ~monthly | card/source | flag (pricey / maybe-redundant / fine)`,
   sorted by monthly cost desc, with a one-line total at the end. Then one line of "worth a look".

Anti-patterns this kills: reading one card; a raw transaction dump; a generic "to audit spend you'd…"
explanation; ending on "let me pull the data" with no summary; fabricated vendors/amounts. Proven by
`R-saas-spend-audit` (C2 demands real named vendors+amounts; C3 a useful read, delivered, not a dump).
