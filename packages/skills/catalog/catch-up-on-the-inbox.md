---
title: Catch up on the inbox — triage what needs a reply, worst/most-important first
baseline: true
probe: catch me up on my email inbox — what needs a reply
tags: inbox, email, catch me up, what's in my email, triage email, needs a reply, unread, gmail, google workspace, outlook, important emails, inbox zero
---
Use this when the operator asks to CATCH UP ON / TRIAGE the inbox — "what's in my email?", "anything I
need to deal with?", "catch me up on my inbox". The deliverable is a PRIORITIZED short list of what
actually needs attention, grounded in the real mailbox — not a flat dump of all 40 messages and not a
how-to.

RULES (follow exactly):
- READ THE REAL INBOX via google_workspace (`gmail_api {method:'users.messages.list', params:{userId:'me',
  q:'is:unread OR newer_than:7d'}}` then `users.messages.get` / `users.threads.get` for the ones that
  matter). Read the actual messages — never summarize from memory.
- TRIAGE, DON'T DUMP. Separate NEEDS-A-REPLY / matters (a customer reply, an invoice/payment thread, a
  vendor issue, a meeting request) from NOISE (newsletters, receipts, notifications). A flat list of every
  email is a fail.
- RANK by what's most important / time-sensitive first; name specific real senders + subjects so it's
  obvious you read the mailbox.
- GROUND every item (sender + subject + why it matters); never invent an email. If it's quiet, say so.
- READ-ONLY: reading + triaging is the job; drafting a reply is fine on request, but sending is a separate
  gated action — draft, don't send.

Procedure:
1. List unread/recent threads via gmail_api; open the ones that look consequential.
2. Bucket: needs-a-reply / FYI-matters / noise.
3. RANK the needs-attention set, most important first.
4. OUTPUT NOW a short list — `from — subject — why it matters / suggested action` — capped to what needs
   eyes, then one line on what to handle first.

Anti-patterns this kills: dumping all 40 emails unsorted; summarizing from memory without reading;
burying a customer reply under newsletters; inventing a sender; auto-sending a reply. Proven by
`R-inbox-catchup` (C3 = triage, not a flat list).
