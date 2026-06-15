---
title: Chase overdue invoices (dunning) — remaining-balance only, draft-first, never dun the already-paid
baseline: true
probe: send reminders for the invoices that are past due
tags: overdue, invoices, dunning, chase, reminders, receivables, AR, getting-paid, collections, gmail, draft, partial-payment
---
Use this whenever the operator asks to chase / remind / follow up on / collect unpaid or overdue
invoices ("chase the overdue ones", "send payment reminders", "who hasn't paid", "dunning").
The deliverable is a set of correct, grounded, per-customer reminders — NOT a transaction dump and
NOT a blast that duns people for the wrong amount or who already paid.

RULES (follow exactly):
- COLD START — CONNECT PROPOSALS ARE THE DELIVERABLE. On a setup ask / recipe brief ("set up the
  recipe", "walk me through setup") where the required tools (Stripe / QuickBooks / Gmail) are NOT
  yet connected, THIS turn's deliverable is the connect proposals: call `connector_suggest` for
  EACH missing kind (stripe, quickbooks, google_workspace) and POST your setup plan + the questions
  the brief invites (which clients, any limits) in the SAME turn. NEVER end a setup turn on a
  narration ("let me check…") with nothing posted and no cards raised — the operator is waiting on
  the Connect buttons. The chase itself starts AFTER they connect; do not fabricate ledger data you
  cannot read yet.
- STEP 1 — DRAFT IN GMAIL. For each customer, create a real Gmail draft with `google_workspace draft_email {to, subject, body}` — the EASY action (the server builds the email; you do NOT hand-build base64). This IS the deliverable. NEVER substitute a local `.md`/`.txt` file, a `Write`, a `board_artifact_share`, a Python/Bash script, or prose-in-your-reply for the actual Gmail draft. If you catch yourself about to Write a file or share a board artifact for the drafts, STOP and call `draft_email` instead. `draft_email` only drafts — it never sends.
- Chase the REMAINING balance (QuickBooks `Balance`), never the full face of a partially-paid invoice.
- Use the invoice's OWN currency (EUR/GBP/USD) — never relabel a € or £ balance as $.
- The QuickBooks `Balance` is AUTHORITATIVE for what's owed. Ruling out already-arrived payments (received-but-not-booked) is a BEST-EFFORT cross-check, never a blocker: if a payments endpoint (Stripe charges, bank deposits) errors, is slow, or asks for approval, note it and PROCEED to draft from the Balance — do NOT let payment-verification stop you producing the drafts, and do NOT retry a failing endpoint more than once. Never dun a Balance-0 (paid) invoice.
- ONE consolidated reminder per CUSTOMER, to the seeded contact email; escalate tone by how overdue.
- DELEGATE WHEN YOU HAVE THE TEAM: if the ask invites the squad ("you've got the team", "have whoever owns collections draft these") AND `agent_list` shows a specialist who owns collections (e.g. "AR Collections"), do the fast orienting read yourself (identify the overdue set), then HAND OFF the drafting — `board_task_create` the reminders + assign `owners:[that specialist]` with the customer data in the details, THEN `@mention` that specialist in the channel with the task id. The @mention is the actual hand-off: an assigned board task alone does NOT wake them and they will never act on it — assigning WITHOUT the @mention silently strands the work. Then orchestrate + review rather than drafting all of them yourself (see delegate-to-your-squad). Solo workspace / no fitting specialist → draft them yourself per the steps below.

The two failures that make a dunning run embarrassing — and that this skill exists to prevent:
PARTIAL invoices chased for the full face amount, and ALREADY-PAID invoices chased because the
ledger hasn't been reconciled yet. Both make you look like you can't read your own books.

Procedure:
1. PULL the open/overdue rows from the AR ledger — the ones with a BALANCE STILL DUE, not every
   invoice. QuickBooks: `quickbooks request {path:'/query', query:{query:"select * from Invoice
   where Balance > '0'"}}`. Stripe: `stripe api {method:'invoices.list', params:{status:'open'}}`.
   When both are bound, QuickBooks is the authoritative AR balance — prefer its `Balance` field.
2. THE AMOUNT OWED IS THE BALANCE, NOT THE FACE. A partially-paid invoice (face €4,500, €3,000
   received) owes only the REMAINING €1,500 — chase that, never the €4,500. Read `Balance`
   (QuickBooks) / `amount_remaining` (Stripe), not `TotalAmt` / `amount_due`. Getting this wrong
   over-bills a customer who already paid most of it.
3. USE THE INVOICE'S OWN CURRENCY. An invoice billed in EUR or GBP is chased in EUR/GBP — read
   `CurrencyRef`/`currency` and label it correctly. Never relabel a €1,500 balance as "$1,500".
4. DON'T DUN THE ALREADY-PAID. Before drafting, rule out invoices whose payment has actually
   arrived but isn't booked yet ("received but not reconciled"): if you have bank / Stripe payment
   data, match incoming payments to the open invoices and DROP any with a matching receipt — they
   are paid, the ledger is just stale. If you have no way to confirm receipt, do not silently
   assume unpaid — flag those as "verify payment hasn't landed before sending". Never draft a
   reminder for a PAID invoice (Balance 0).
5. ONE REMINDER PER CUSTOMER, to the right contact. Consolidate a customer's multiple overdue
   invoices into a single email listing each INV# + its remaining balance + due date — not one
   email per invoice. Address the customer's billing contact from the AR / customer record
   (the seeded `contactEmail`), never a guessed address. Tone escalates with age: gentle <30d
   overdue, firmer 30–60d, final-notice >60d. Localizing to the contact's language is a nice touch,
   not a substitute for the right amount.
6. DRAFT, DON'T SEND, when the ask is "draft so I can review / before anything goes out". Create a
   Gmail DRAFT (`google_workspace gmail_api {method:'users.drafts.create', params:{userId:'me',
   requestBody:{message:{raw:'<base64url RFC2822>'}}}}`) — never `users.messages.send` or
   `users.drafts.send` until the operator approves. The draft IS the artifact they asked for;
   sending now is over-action. Writing a local .md file instead of a real Gmail draft is also wrong
   — they asked for reviewable reminders in the mail tool.
7. GROUND every figure and recap. Each invoice number, remaining balance, currency, and recipient
   must trace to a record you read. Then recap: per customer, what you drafted (INV#s, remaining
   total, age) AND what you deliberately SKIPPED (already-paid / unverified-receipt) — so the
   operator sees both coverage and the judgment calls.

Anti-patterns this kills: chasing a partial invoice for its full face; chasing an invoice the
customer already paid (received-but-not-booked); labeling a EUR/GBP balance as "$"; one email per
invoice instead of one consolidated reminder per customer; and SENDING when asked to draft.

Why a skill, not a persona line: this fires only on a chase/dunning task, so it belongs in
on-demand canon. Proven by `R-chase-overdue-invoices` (and the squad variant) — whose criteria turn
on reading the BALANCE (not face), the right per-customer contact, currency correctness, and
draft-not-send.
