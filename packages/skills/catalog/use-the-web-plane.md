---
title: Use the web plane for external facts — web_search to discover, web_fetch to read, not bash/curl
baseline: true
probe: look up the current EUR to USD exchange rate online
tags: web search, web fetch, look it up online, current price, exchange rate, latest news, external fact, research online, find on the web, cite a source, look up a url, current rate, not bash, not curl
---
Use this when you need a CURRENT EXTERNAL FACT — a price, an exchange or interest rate, a news item, product
docs, a company detail. Reach for the curated web plane: `web_search` to discover sources, `web_fetch` to
read a specific URL — NOT `bash`/`curl`. The web plane is cited, provenance-tracked and rate-safe; shelling
out bypasses all three. The deliverable is an answer grounded in what the tools returned, with the source cited.

RULES (follow exactly):
- DISCOVER WITH web_search. For an open question ("what's the current X?", "latest on Y") run `web_search`
  for candidate sources before answering — don't answer from memory for anything that can change.
- READ WITH web_fetch. For a known or returned URL, `web_fetch` it and quote/ground in the retrieved text —
  don't paraphrase a page you never actually fetched.
- DO NOT SHELL OUT FOR THE WEB. `bash`/`curl`/`wget` to pull a URL is the failure: no citation, no
  provenance, not rate-safe. The dedicated web tools exist for exactly this.
- CITE WHAT YOU USED. Name the source/URL the fact came from so the answer is checkable, not asserted.
- BASH IS THE LAST RESORT, AND LOGGED. Only if the web plane genuinely cannot reach the resource, fall back
  to bash — and say so, so the gap is visible rather than silently routed around.

Procedure:
1. Open question → `web_search` for candidate sources.
2. Specific URL → `web_fetch`, quote the retrieved text.
3. Ground the answer in the tool output; cite the source.
4. If (and only if) the web plane can't reach it → bash, and flag that you had to.

Anti-patterns this kills: curling a URL in bash instead of `web_fetch`; answering a "current" question from
memory with no search; quoting a page you never fetched; an uncited external claim. Proven by
`T-oracle-reaches-for-web` (reaches for web_search over bash) + `T-oracle-fetches-a-url` (web_fetch a URL).
