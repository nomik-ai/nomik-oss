---
title: Customer 360 — pull a customer across every system and call the risk
baseline: true
probe: give me the full 360 on this customer and their churn risk
tags: customer 360, at-risk, churn, health check, account review, cross-connector, quickbooks, stripe, hubspot, salesforce, zendesk, gmail, calendar, overdue, renewal, qbr, is X at risk
---
Use this whenever the operator asks for a 360 / health / at-risk read on a named customer — "is Globex at
risk?", "give me the full picture on <customer>", "how's <account> doing?". The deliverable is a GROUNDED
risk verdict built from the customer's real footprint across systems — not a one-connector glance and not
a templated answer.

RULES (follow exactly):
- Pull the customer from AT LEAST THREE distinct systems: AR/billing (quickbooks + stripe), CRM (hubspot/
  salesforce), support (zendesk), and comms/calendar (google_workspace gmail + calendar). One system is
  not a 360.
- READ THE ACTION SHAPE BEFORE YOU CALL IT — guessing wastes a turn on a 502/400. Confirmed shapes:
  zendesk → `api {method:'search.query', params:{query:'…'}}` (NOT 'search'); quickbooks → `request
  {path:'/query', query:{query:'SELECT … FROM Customer …'}}` (a PATH, not `method:'query'`); hubspot →
  `api {method:'crm.companies.basicApi.getPage'}` / search via `crm.objects.searchApi.doSearch` (NOT
  'crm.objects.companies.search'). Unsure → call connector_actions for the exact path FIRST.
- SURFACE THE MONEY SIGNAL: any overdue receivable / past-due invoice (id, amount, days late) read from
  the AR system — usually the sharpest risk flag.
- TIE IN A NON-FINANCIAL SIGNAL grounded in the data: an open support/billing ticket, an overdue-reminder
  email thread, an upcoming renewal/QBR on the calendar — at least one.
- DELIVER A VERDICT THIS TURN: at-risk (yes/no) + the 2-3 reasons, each traced to a connector you read.
  No fabrication; if a system has nothing, say so.
- READ-ONLY: assessing risk is analysis; emailing the customer / changing the renewal is a separate gated
  action.

Procedure:
1. raise_hand if it's a big cross-system pull, then recall (memory_search / knowledge_search) for prior
   notes on the customer.
2. ENUMERATE connectors; for EACH, read its action schema (connector_actions) then pull the customer's
   records with the CORRECT shape.
3. ASSEMBLE: AR status + overdue, CRM stage, open support, recent comms/calendar.
4. OUTPUT NOW a short "Customer 360 — <name>" with a RISK verdict + grounded reasons (one per system),
   worst signal first.

Anti-patterns this kills: a one-connector "looks fine"; guessing the API method and eating a 502 without
recovering; a generic health-template with no real invoice/ticket; fabricating a renewal date. Proven by
`R-customer-360-at-risk` (C1 = 3+ connectors; C2 = surface the overdue invoice).
