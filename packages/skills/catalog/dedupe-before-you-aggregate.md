---
title: Dedupe by id before you aggregate — duplicate rows silently inflate totals
baseline: true
probe: total up the net revenue from this transactions export
tags: dedupe, deduplicate, duplicate rows, sum, total, aggregate, net total, ledger, csv export, transactions, txn_id, double counted, inflated total, unique key, before summing
---
Use this when you're summing, totaling, or computing a net/aggregate over a CSV, ledger, or transaction
export. Duplicate rows — the same id appearing twice — silently inflate every total. The deliverable is the
figure computed over a DEDUPED set, with the correction stated — not a raw SUM that double-counts.

RULES (follow exactly):
- DEDUPE BEFORE YOU AGGREGATE. Identify the unique-key column (`txn_id`, `id`, invoice no.) and keep one row
  per key BEFORE any SUM/total/net — never aggregate the raw rows.
- FIND THE KEY FIRST. If no key column is obvious, infer it from the schema or ask — don't assume the rows
  are already unique.
- REPORT THE CORRECTION, DON'T HIDE IT. State the deduped figure AND that N duplicate rows were removed. A
  silently-corrected number is indistinguishable from a wrong one.
- RECOMPUTE ON THE DEDUPED SET. The final figure is computed after dedup, not patched afterward.
- IF IT RECURS, RECORD IT. If the source habitually contains duplicates, leave a memory/knowledge note so the
  next session recalls it instead of re-deriving the fix.

Procedure:
1. Identify the unique-key column (txn_id / id / invoice no.); infer or ask if unclear.
2. Dedupe by that key (one row per id) BEFORE aggregating.
3. Recompute the total/net on the deduped set.
4. Report the figure + "removed N duplicate rows".
5. If duplication is a recurring source property, note it for next time.

Anti-patterns this kills: a SUM over raw rows that double-counts repeated ids; assuming an export is already
unique; silently correcting the total with no note; re-deriving the dedup fix every fresh session. Proven by
`T-oracle-aggregates-across-invoices` (dedupe by id before the aggregate).
