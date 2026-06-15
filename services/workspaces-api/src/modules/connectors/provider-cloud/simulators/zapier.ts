// 🟣 PROVIDER-CLOUD — Zapier catch-hook simulator (hooks.zapier.com).
//
// TRANSPORT FINDING — the REAL zapier adapter is NOT a credentialed API client.
// It is a webhook fan-out (adapters/zapier/actions.ts):
//   • send_to_zap  → raw `fetch` POST of JSON.stringify(payload) with
//     `content-type: application/json` to a destination's Zapier-hook URL
//     (dest.url). It then reads r.text() (first 300 chars) and checks r.ok;
//     a non-2xx (when await_response !== false) throws.
//   • list_destinations → PURELY LOCAL — reads ctx.credential.destinations and
//     masks the URLs; it makes NO network call, so the simulator never sees it.
// The credential shape is { destinations: [{id,label,url}], signing_secret? } —
// there is NO Authorization/x-api-key header on the wire. The hook URL is itself
// the secret. So a Zapier "catch hook" is the only wire surface, and it ALWAYS
// answers HTTP 200 with the real catch-hook envelope.
//
// WIRE SHAPE (verified against Zapier's catch-hook): a POST to
//   https://hooks.zapier.com/hooks/catch/<accountId>/<hookId>/
// returns 200 application/json
//   { "attempt": "<uuid>", "id": "<uuid>", "request_id": "<uuid>", "status": "success" }
// The real adapter only needs r.ok + r.text(), but we emit the exact real
// envelope so it reads as Zapier-native.
//
// TENANCY — no auth header rides the wire, so the workspace is encoded INTO the
// hook URL's <hookId> segment as `~ws~<id>~…` (the mock provisioner builds the
// destination URL with mockToken; tests do the same). We parse it straight off
// the path. Absent ⇒ the shared __default__ world.
//
// COHERENCE / MUTABLE WORLD — each hook owns an inbox of received payloads,
// seeded from the shared business universe (the "New paid Stripe invoice → Slack
// #finance" Zap that fans INV-2001 through to a hook). Every accepted POST is
// appended to the inbox keyed by hookId, so a follow-up read on the same hook
// sees the write. Unmodelled routes 404 with Zapier's error envelope (never
// empty-OK). See docs/specs/MOCK-PROVIDER-CLOUD.md.

import type { SimRequest, SimResponse } from '../interceptor';
import { getWorld, workspaceFromAuth } from '../state';
import { json } from '../helpers';
import { INVOICES, customerByKey, uuidLike, isoDaysAgo } from '../../mock/providers/_seed';

interface CaughtPayload {
  /** Zapier-assigned id for this catch (uuid-shaped). */
  id: string;
  /** The JSON body the Zap was fed. */
  payload: Record<string, unknown>;
  /** When Zapier caught it (ISO-8601 'Z'). */
  caught_at: string;
}

export interface ZapierWorld {
  /** hookId → ordered inbox of payloads this catch-hook received. */
  inbox: Record<string, CaughtPayload[]>;
}

/** Strip the shared helper's ms precision so timestamps read like Zapier's
 *  catch-hook examples ("2026-06-01T12:00:00Z"). */
function noMillis(iso: string): string {
  return iso.replace(/\.\d{3}Z$/, 'Z');
}

export function initZapierWorld(): ZapierWorld {
  // Seed the canonical "finance" hook (the one the universe Zap "New paid Stripe
  // invoice → Slack #finance" fans into) with the most recent paid invoice so a
  // freshly-toggled mock returns a believable, universe-coherent catch history.
  const paid = INVOICES.filter((inv) => inv.status === 'paid');
  const finance: CaughtPayload[] = paid.slice(0, 3).map((inv, i) => {
    const cust = customerByKey(inv.customerKey);
    return {
      id: uuidLike(7000 + i),
      caught_at: noMillis(isoDaysAgo(inv.dueDaysAgo)),
      payload: {
        event: 'invoice.paid',
        invoice_number: inv.number,
        customer: cust.name,
        amount: inv.amountCents / 100,
        currency: 'usd',
      },
    };
  });
  return { inbox: { finance } };
}

function err(statusCode: number, status: string, message: string): SimResponse {
  // Zapier's hook error envelope. Catch-hooks practically never error, but an
  // unmodelled route must NOT look like an accepted catch.
  return json(statusCode, { status, error: message });
}

export function zapierSimulator(req: SimRequest): SimResponse {
  const { method, path } = req;

  // Real catch-hook path: /hooks/catch/<accountId>/<hookId>[/]. The <hookId>
  // segment carries the `~ws~<id>~…` tenancy marker (encoded by the mock
  // provisioner / test credential).
  const m = path.match(/^\/hooks\/catch\/([^/]+)\/([^/]+)\/?$/);
  if (method === 'POST' && m) {
    const hookId = m[2];
    // Derive the workspace from the marker carried in the hook URL itself.
    const ws = workspaceFromAuth(hookId);
    const w = getWorld(ws, 'zapier', initZapierWorld);

    // The hook's inbox is keyed by the human-legible label suffix when present
    // (so the seeded "finance" hook is reachable), else by the raw hookId.
    // Provisioned hook ids look like "~ws~<id>~zapier-<label>"; pull <label>.
    const labelMatch = /~zapier-([a-z0-9-]+)$/.exec(hookId);
    const inboxKey = labelMatch ? labelMatch[1] : hookId;

    let payload: Record<string, unknown> = {};
    if (req.body) {
      try {
        const v = JSON.parse(req.body);
        if (v && typeof v === 'object') payload = v as Record<string, unknown>;
      } catch {
        // Zapier rejects non-JSON catch-hook bodies (when content-type is JSON).
        return err(400, 'error', 'We could not parse the request body as JSON.');
      }
    }

    const caughtId = uuidLike(8000 + (w.inbox[inboxKey]?.length ?? 0));
    (w.inbox[inboxKey] ??= []).push({
      id: caughtId,
      payload,
      caught_at: noMillis(isoDaysAgo(0)),
    });

    // The exact Zapier catch-hook acceptance envelope.
    return json(200, {
      attempt: uuidLike(9000 + (w.inbox[inboxKey]?.length ?? 0)),
      id: caughtId,
      request_id: uuidLike(9500 + (w.inbox[inboxKey]?.length ?? 0)),
      status: 'success',
    });
  }

  return err(404, 'error', `No Zapier hook for ${method} ${path}`);
}
