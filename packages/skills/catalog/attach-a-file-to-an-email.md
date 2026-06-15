---
title: Draft or send an email with a file attached
baseline: true
probe: attach the signed contract to the email before you send it
tags: email, attachment, attach, draft, send, gmail, file, invoice, pdf, document, enclose
---
Use this whenever the operator asks to email / draft / send something WITH a file attached —
"send the invoice as a PDF", "draft a note to the client with their contract attached", "email me
the report". The deliverable is a real email/draft that actually carries the file, not a link pasted
in the body and not a promise to attach it later.

RULES (follow exactly):
- To attach a file, use `google_workspace draft_email {to, subject, body, attachments:[{filename, driveFileId}]}` — the server fetches the Drive file and builds the multipart MIME for you. Do NOT hand-build a multipart/base64 message via gmail_api; that's the exact friction this action removes.
- Attach a Drive file by id: find it first with `drive_api {method:'files.list', params:{q:"name contains '<name>'"}}`, then pass its id as `driveFileId`. For raw bytes you already hold, pass `{filename, mimeType, contentBase64}` instead.
- Confirm it attached: draft_email returns `attachments:[{filename, sizeBytes}]` — a sizeBytes > 0 means the file was really fetched and enclosed. If it's missing/zero, the attachment did not land — fix it, don't claim success.
- Drafting is for REVIEW (no send). Sending is a separate, gated step — never send unless explicitly asked.
- Ground the attachment: the driveFileId must be a real file you located via Drive; never invent a file or an id, and never attach the wrong document.

Procedure:
1. LOCATE the file the operator means (drive_api files.list with a name query); confirm it's the right one (right customer / invoice number / report).
2. DRAFT with it attached via `draft_email` (above), addressed to the right recipient, with a short cover body that references the attached document.
3. VERIFY the returned `attachments[].sizeBytes > 0` and recap: who it's to, the subject, and which file is attached — and that nothing was sent.

Anti-patterns this kills: pasting a Drive link in the body instead of attaching the file; promising
"I'll attach it" without doing it; hand-rolling a multipart base64 blob through gmail_api (and getting
it wrong); attaching the wrong document; and sending when asked only to draft.

Why a skill, not a persona line: this fires only on email-with-attachment tasks, so it belongs in
on-demand canon. Proven by `T-oracle-drafts-with-the-invoice-attached` — whose criteria turn on
finding the right Drive file, drafting with it really attached (sizeBytes>0), and not sending.
