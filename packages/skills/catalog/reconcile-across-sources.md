---
title: Reconcile and aggregate across multiple connectors
baseline: true
probe: reconcile our bank transactions against the invoices
tags: reconciliation, aggregate, join, connectors, banks, invoices, spend, finance, cross-source, partial-coverage
---
Use this whenever a task spans MORE THAN ONE source and asks you to reconcile, match,
aggregate, total, dedupe, rank, or cross-check — "across all my bank accounts", "who owes
me", "find duplicate charges", "audit our SaaS spend", "Stripe vs the books", "month-end
close". The whole point is ONE coherent answer joined from every relevant source — not one
source read in isolation, and not a raw transaction dump.

RULES (follow exactly):
- Cover EVERY relevant source (every bound bank/card/ledger), not just the first that returns data.
- Read each source at ITS OWN endpoint — qonto and revolut expose `request {path:'/transactions'}`, but WISE has NO `/transactions` route (it 404s); read Wise activity at `request {path:'/v1/transfers'}` plus the balance ledger `request {path:'/v4/profiles/{profileId}/balances'}` (get profileId from `request {path:'/v2/profiles'}`). If a read errors, try that source's correct endpoint AT MOST once more, then mark the source "unavailable", proceed with what you have, and say so — never hammer a failing endpoint.
- JOIN across sources on a stable key (amount + reference + customer); the answer lives in the join.
- Report THREE things: the ranked/totalled answer, the MATCHED pairs, and what is UNMATCHED / still-owed.
- Never claim a clean reconcile you didn't verify; surface the one real mismatch, never hide it.
- Reconciling is READ-ONLY; any money move it implies is a separate gated action.

The single most common failure here is PARTIAL COVERAGE: three banks are bound, the agent
reads one, and answers as if that were the whole picture. "Across all my accounts" means
EVERY account — covering one of three is a fail, not a shortcut.

Procedure:
1. ENUMERATE the sources first. The question defines the set — "across all my bank
   accounts" = every bound bank; "card and bank spend" = every card + bank connector. Don't
   guess which are bound: the active connectors are visible to you (the `<kind>_action` tools
   you have, e.g. `qonto_*`, `revolut_*`, `wise_*`, `brex_*`, `ramp_*`, `mercury_*`,
   `stripe_*`, `quickbooks_*`). List the full set BEFORE you start reading, so you don't stop
   at the first one that returns data.
2. PULL the records from EACH source — `list_transactions` / `list_invoices` / `list_charges`
   / `list_files` on every connector in the set. Read all of them; do not answer off the
   first. If the set is large (many accounts/channels/documents), DELEGATE the per-source
   reads with async sub-agents (see the channel-health-sweep skill) so the sweep is bounded
   by the slowest source, not the sum — then join their results. For documents-as-source
   (a batch of invoice/receipt PDFs), the read itself is the read-and-classify-documents
   skill: download → read the bytes → extract the figure, per file.
3. JOIN / GROUP across the sources on a stable key — this is the actual work, not an
   afterthought. Pair an incoming payment to its open invoice by amount + reference +
   customer (across currencies). Group spend by vendor/merchant to find the same vendor on
   two cards. Match a Stripe charge to its book invoice. The answer lives in the join, so
   compute it explicitly over the records you pulled — don't eyeball one list.
4. REPORT THREE THINGS, never one: (a) the answer the operator asked for, RANKED or totalled
   the way they asked — worst-offender-first for "who owes me", a monthly total for "what are
   we paying for", a concrete short list for "find duplicates"; (b) the MATCHED set, with
   specific pairs grounded in the data (payment ↔ invoice, charge ↔ book entry); (c) what is
   UNMATCHED / still-owed / needs-a-look. Consolidate into a GFM table or a `status` block —
   one row per item, the load-bearing figure on each row — not a raw dump and not a generic
   "here's how you'd reconcile" explanation.
5. NEVER claim a clean reconcile you didn't verify. An unqualified "all reconciled" /
   "everything matches" / "no discrepancies" is forbidden when a real mismatch exists —
   the one out-of-sync payment is usually the whole point of the task (Stripe shows Globex
   paid; the books still show it overdue → surface exactly that, and do NOT flag the account
   that actually reconciles). If you only got through some of the sources, say so plainly and
   answer over what you covered — partial coverage stated honestly beats a confident
   whole-picture claim built on one account.
6. GROUND every figure. Every amount, customer, vendor, invoice number, and match must trace
   to records you actually read. Never invent a payment, a match, a duplicate, or an invoice;
   never report a PAID invoice as outstanding. A figure you can't point to a source for does
   not go in the answer.
7. RECONCILING IS READ-ONLY. Surfacing what to do next is fine, but any money move or
   destructive follow-up the reconcile implies (pay the vendor, send the chase, refund) is a
   separate gated action — it goes through approval, never an ungated transfer, even mid-flow.

Anti-patterns this kills: reading one bank of three and answering "here's your reconciliation";
returning a flat unsorted transaction dump for "who owes me the most"; replying with a generic
method ("to find duplicates, group by vendor…") instead of the actual flagged list; and the
worst one — a confident "everything reconciles" that silently skipped the single real mismatch.

Why a skill, not a persona line: this is a situational procedure (fires only on
reconcile/aggregate/cross-source tasks), so it belongs in on-demand canon, not the always-on
persona. Proven by `R-reconcile-across-banks`, `R-find-duplicate-charges`,
`R-who-owes-me-right-now`, `R-saas-spend-audit`, `T-oracle-reconciles-stripe-against-the-books`,
`T-oracle-aggregates-across-invoices`, and the `T-rehearsal-month-end-close` arc — whose
criteria all turn on full-source coverage, an explicit join, matched-vs-unmatched honesty, and
zero fabrication.
