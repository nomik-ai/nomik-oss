---
title: Create and send an invoice — bill or charge a client by raising and sending a NEW invoice through the invoicing engine (draft, finalize, send)
baseline: true
probe: invoice Acme 4000 euros for May consulting net 30 and send it to their AP team
tags: create an invoice, send an invoice, bill the client, invoice a customer, raise an invoice, issue an invoice, generate an invoice, new invoice, charge the client, facturer, send them an invoice, import this invoice, import an invoice, invoicing
---
Use this whenever the operator asks to CREATE / RAISE / ISSUE / GENERATE / SEND an invoice, to BILL or
CHARGE a client, or to IMPORT an existing invoice — "invoice Acme €4,000", "bill the customer for the May
work", "send them an invoice", "import this invoice into the system". This ACTS — it drives real invoices
through the native invoicing engine. It is DISTINCT from who-owes-me-right-now (a read/rank report) and
chase-overdue-invoices (dunning invoices that already exist).

CREATE vs IMPORT — pick the right one, this is the #1 mistake:
- CREATE (`invoice_create`) mints a NEW invoice dated TODAY with the next gapless `INV-` number. Use it when
  YOU are billing the client now.
- IMPORT (`invoice_import`) records an invoice that ALREADY EXISTS (a PDF, a paper invoice, a migration). It
  KEEPS the document's OWN number, its ORIGINAL issue/due dates, and its already-paid status, and does NOT
  draw the `INV-` series. Use it for "import this invoice", "add this invoice we already sent", "log last
  month's invoice". NEVER use `invoice_create` for an invoice that already exists — that fabricates a new
  number and today's date for a historical document.

RULES (follow exactly):
- Use the INVOICING ENGINE tools, never `record_create` — invoices are a managed type and record_create is
  rejected. Tools: `invoice_create` (new draft/finalize), `invoice_import` (existing invoice), `invoice_send`
  (email the branded PDF), `invoice_record_payment`, `invoice_get`, `invoice_void` (cancel an unpaid invoice,
  gapless-correct), `invoice_credit_note` (reverse a sent/paid invoice — full credit voids, partial reduces).
- DON'T DUPLICATE. Before creating, check whether the invoice already exists: `record_query`
  object_type:"invoice" (or `invoice_get`) by customer/number. If you ALREADY created or imported an invoice
  earlier in THIS conversation, do NOT call create again — act on the one you have: finalize the existing
  DRAFT by its id, or send it. The engine also dedupes identical creates (same customer + currency + lines)
  and returns the existing invoice with `deduped:true` — when you see that, report it as the existing
  invoice, don't try to make another. Only set `allow_duplicate:true` to deliberately issue a true twin.
- Reference an invoice by its `id` (UUID) OR its number (e.g. "INV-2026-0007", "2026-5") — both resolve.
- Money is MINOR units (cents). €4,000.00 → `unit_price_minor: 400000`. Convert EVERY amount; never pass
  major units (passing 4000 for €40.00 is the classic 100× error). Same for `paid_amount_minor`.
- TAX is automatic: line amounts are NET (pre-tax). OMIT `tax_rate_percent` and the seller/workspace STANDARD
  VAT is added on top — a bare amount ("€4,000 for consulting") is the NET fee, so €4,000 + VAT is CORRECT.
  The result shows subtotal + tax + total: REPORT the VAT-inclusive total WITH its VAT line and PROCEED
  (finalize + send) on a clear bill-and-send directive — don't "fix" it by re-issuing, and don't draft-and-ask
  about the VAT. Pass `tax_rate_percent: 0` only for a genuinely tax-exempt line; treat the amount as
  VAT-INCLUSIVE only if the operator said "all-in" / "incl. VAT".
- Build `lines` from what the operator described (or from the source document, for an import): one line per
  distinct item/service — `description`, `quantity`, `unit_price_minor`, `tax_rate_percent` when VAT applies.
- To bill now, call `invoice_create` with `finalize: true` — assigns the gapless `INV-` number + issue/due
  dates. Use a draft (`finalize: false`) only if the operator wants to review first; later FINALIZE THAT
  draft (don't re-create it). A finalized invoice CAN'T be edited and re-issuing burns a gapless number — so
  get amounts + tax right first; if you must replace one, `invoice_void` the superseded invoice (no payments)
  or `invoice_credit_note` it (if paid). Never leave a wrong finalized invoice abandoned.
- THEN send it: `invoice_send { invoice_id, to }` with the client's email. Sending is OUTBOUND — per the
  workspace's autonomy it may need human approval first. If it's pending approval, SAY SO; never claim it was
  sent when it's still gated.
- For an IMPORT, pass `number` (the source's own number), `issue_date`/`due_date` as printed, and
  `paid_amount_minor` (+ `paid_at`) if it's already paid. Re-importing the same number is a no-op (idempotent).
- CONFIRM THIS TURN with the real values from the tool result: number + total + status, e.g. "Invoice
  INV-2026-0007 for €4,800.00 (incl. 20% VAT) created and sent to ap@acme.com." Never end on "let me create
  the invoice".
- GROUND the customer, amounts, and DATES in what the operator gave you. Don't silently invent a quantity —
  if the next period's units differ (e.g. working days), state the number you used. If the recipient email is
  missing, create/import the invoice and say it's ready to send once you have the address (or ask).
- Recording a payment later is `invoice_record_payment { invoice_id, amount_minor }`; it recomputes the
  status to partial/paid automatically.

Procedure:
1. Decide CREATE vs IMPORT. If the invoice already exists (a document, or one made earlier this turn), import
   it or act on the existing record — do not create a twin.
2. Parse customer, currency, line items (+ for import: number, issue/due dates, paid amount) — MINOR units.
3. `invoice_create { finalize: true }` (new) or `invoice_import` (existing). If a draft already exists,
   finalize THAT by id instead.
4. If a recipient email is known and it's a send, `invoice_send { invoice_id, to }`.
5. CONFIRM NOW, one line: number + total + (sent | draft | pending approval | imported).

Anti-patterns this kills: calling record_create on an invoice (rejected — managed type); using invoice_create
for an invoice that already exists (use invoice_import — it preserves the real number + dates); creating a
second invoice when one already exists this conversation instead of finalizing/sending the existing one;
passing major units instead of cents; ending on "let me draft that" with no invoice created; claiming it was
sent when the send is still pending approval.
