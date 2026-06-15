// WS-CONNECTORS-SDK Phase C — Zapier connector actions (4).
//
// Per handoff §6B, Zapier is the bidirectional automation hub:
//   - OUTBOUND (this module): send_to_zap fans out to a destination URL
//   - INBOUND (Phase E): POST /v1/webhooks/zapier — verifies signing_secret +
//     publishes to the workspace's automation runner
//
// Vault payload shape (single api_key binding holds the whole destination
// list + signing secret):
//   { destinations: Array<{id, label, url}>, signing_secret?: string }
//
// register_destination + revoke_destination return Block Kit instructions for
// the operator instead of mutating the vault directly — payload mutation
// from agent actions isn't in v1 scope; the operator updates via the
// console connection settings (inline HITL pattern from the memory).

import { z } from 'zod';
import type { ConnectorActionDefinition, ConnectorActionResult } from '../../types';
import { getZapierContext, getZapierFetcher, findDestination } from './client';

function summaryWidget(args: { ref: string; title: string; body?: string; footer?: string }): unknown {
  return { schema: 'nomik.widget.v1', source: { connector: 'zapier', ref: args.ref }, blocks: [{ type: 'card.summary', title: args.title, body: args.body ?? '', footer: args.footer ?? '' }] };
}
function listWidget(args: { ref: string; title: string; items: Array<{ title: string; subtitle?: string; rightText?: string }> }): unknown {
  return { schema: 'nomik.widget.v1', source: { connector: 'zapier', ref: args.ref }, blocks: [{ type: 'card.list', title: args.title, items: args.items.slice(0, 15) }] };
}

// 1. send_to_zap — POST a payload to a destination's Zapier-hook URL.
const sendToZapInput = z.object({
  destination: z.string().min(1).describe('Destination id (preferred) or the full Zapier-hook URL.'),
  payload: z.record(z.unknown()).describe('JSON body Zapier passes into the Zap.'),
  await_response: z.boolean().optional().describe('Default true — wait for Zapier\'s 200/202. Set false for fire-and-forget.'),
});
export const sendToZapAction: ConnectorActionDefinition<z.infer<typeof sendToZapInput>> = {
  name: 'send_to_zap',
  description: 'POST a JSON payload to a registered Zapier-hook destination (or a direct URL). Zapier returns 200/202 on acceptance.',
  inputSchema: sendToZapInput,
  handler: async (input, ctx): Promise<ConnectorActionResult> => {
    const zctx = getZapierContext(ctx);
    let url: string;
    let label: string | undefined;
    const dest = findDestination(zctx, input.destination);
    if (dest) {
      url = dest.url;
      label = dest.label;
    } else if (/^https?:\/\//.test(input.destination)) {
      url = input.destination;
    } else {
      throw new Error(`zapier.send_to_zap: no destination with id "${input.destination}" — register via the console first`);
    }
    const fetcher = getZapierFetcher();
    const r = await fetcher(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input.payload),
      ...(input.await_response === false ? { signal: AbortSignal.timeout(500) } : {}),
    });
    let bodyText: string | undefined;
    try { bodyText = (await r.text()).slice(0, 300); } catch { /* tolerate */ }
    if (!r.ok && input.await_response !== false) {
      throw new Error(`zapier.send_to_zap: HTTP ${r.status} from Zapier${bodyText ? ` — ${bodyText}` : ''}`);
    }
    return {
      data: { status: r.status, success: r.ok, destination_label: label ?? null, response_body: bodyText ?? null },
      // Don't echo the URL — it's a secret.
      widget: summaryWidget({
        ref: `zap.send.${Date.now()}`,
        title: `Sent to Zapier · ${label ?? 'direct URL'}`,
        body: `HTTP ${r.status}`,
        footer: r.ok ? 'accepted' : 'failed',
      }),
    };
  },
};

// 2. list_destinations
const listDestinationsInput = z.object({});
export const listDestinationsAction: ConnectorActionDefinition<z.infer<typeof listDestinationsInput>> = {
  name: 'list_destinations',
  description: 'List the Zapier-hook destinations registered on this workspace. URLs are returned as masked previews — the agent never sees the full hook URL (it\'s a secret).',
  inputSchema: listDestinationsInput,
  handler: async (_input, ctx): Promise<ConnectorActionResult> => {
    const zctx = getZapierContext(ctx);
    const masked = zctx.destinations.map((d) => ({
      id: d.id,
      label: d.label,
      // Mask: show host + last 6 chars of path.
      url_preview: maskUrl(d.url),
    }));
    return {
      data: { count: masked.length, destinations: masked },
      widget: listWidget({
        ref: 'zap.destinations',
        title: `Destinations — ${masked.length}`,
        items: masked.map((d) => ({ title: d.label, subtitle: d.id, rightText: d.url_preview })),
      }),
    };
  },
};

// register_destination + revoke_destination were dropped in cleanup —
// they were half-implementations that returned "operator approval required"
// without actually mutating the vault. The agent can simply CHAT with the
// operator to add/remove a destination via the console; no dedicated tool
// is needed for that conversation. Re-introduce when vault mutation from
// agent actions is a real capability.

function maskUrl(url: string): string {
  try {
    const u = new URL(url);
    const path = u.pathname;
    const tail = path.length > 8 ? '…' + path.slice(-6) : path;
    return `${u.host}${tail}`;
  } catch { return '<malformed url>'; }
}

export const zapierActions: ReadonlyArray<ConnectorActionDefinition> = Object.freeze([
  sendToZapAction as ConnectorActionDefinition,
  listDestinationsAction as ConnectorActionDefinition,
]);
