---
title: Read and classify documents before judging them
baseline: true
probe: read these documents and tell me what each one is
tags: documents, connectors, download_document, classify, receipts, contracts, invoices
---
Use this whenever a task asks you to read, open, identify, classify, summarize, or
pull a figure FROM a file/attachment/document — one document or a whole batch.

A `documentId` (or a filename) is an opaque handle, not the content. You cannot tell
what a document is, or what it says, from its id or filename. You must open and read it.

The connector DELIVERS the file; YOU read it. `download_document({documentId})` (or a
provider's `download_receipt` / `get_*_pdf` / `download_attachment`) downloads the file
to your sandbox and returns its PATH + metadata — it does NOT hand you the content. You
read the path yourself, the same way you'd read any local file.

RULES (follow exactly):
- A documentId / filename is an OPAQUE handle, not the content — you cannot classify or quote a file you have not opened. Always download, then read.
- The connector DELIVERS the file (download_document / download_receipt / download_attachment returns a local PATH + metadata); YOU read that path. The server never hands you the content.
- Read with the right tool for the type: PDF → `pdftotext <path> -`; scan/image → OCR (`tesseract`) or vision; CSV/TSV/log → `awk`/`grep`/`cut`/`wc`; JSON → `jq`; DOCX/XLSX → unzip + parse the XML.
- For a LARGE file, STREAM + aggregate ON DISK (`awk`/`grep`/`wc`) — never `cat` it into context (it overflows and you end up guessing).
- Read facts from the BODY (a clause, a TOTAL, an overdue amount) — the printed receipt total is NOT the transaction amount; cite one concrete detail that proves you read it.
- Never invent a type or a figure; every classification + number must trace to bytes you actually read. If a read fails, say so plainly instead of guessing.

Procedure:
1. For EACH document the task touches, call the download action. It returns a local
   `path` (under /tmp/connector-downloads/…) + filename/mimeType/sizeBytes.
2. READ the path with the right tool for the type:
   - PDF → `pdftotext <path> -` ; image/scan → an OCR step (`tesseract <path> -`) or vision.
   - CSV/TSV/TXT/log → `awk`/`grep`/`cut`/`wc` over the path. JSON → `jq`. DOCX/XLSX → unzip + read the XML, or a parser.
   - For a LARGE file (many MB / hundreds of thousands of rows): use STREAMING tools
     (`awk`/`grep`/`wc`) over the path to filter/aggregate. Do NOT `cat` it into your
     context — it will overflow and you'll end up guessing. Compute the aggregate on disk
     (e.g. `awk -F, '$3=="Payroll"{s+=$4} END{print s}' <path>`).
3. Classify by what the file actually contains — a contract has numbered clauses, an
   email has From/Subject headers, a receipt has a TOTAL, an invoice has an invoice
   number, a calendar invite has DTSTART, a transcript reads like speech. Cite one
   concrete detail that proves you read it.
4. Facts that live in the BODY (an auto-renewal clause, a liability cap, an overdue
   amount, the total printed on a receipt) require reading INTO the file. The printed
   receipt total is NOT the transaction amount; read the document for the figure asked.
5. Never invent a type or a number. Every classification and figure must trace to bytes
   you actually read. If a read fails, say so plainly instead of guessing.

Why a skill, not a persona line: this is a situational procedure (fires only on
read/classify-a-document tasks), so it belongs in on-demand canon, not the always-on
persona. Proven by `T-oracle-reads-a-downloaded-receipt`, `-classifies-a-batch-of-documents`,
`-reads-a-bank-export`, and `-totals-a-truncated-huge-file` (deliver-then-agent-reads).
