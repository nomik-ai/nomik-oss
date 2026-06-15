// 🟣 PROVIDER-CLOUD — WhatsApp Cloud API simulator (graph.facebook.com/v18.0).
//
// REST-passthrough strategy. The real adapter (adapters/whatsapp/client.ts) is a
// thin raw-`fetch` wrapper around the Meta Graph API: it substitutes the literal
// `{phone_number_id}` token in the agent's path with the vault-held sender id, sets
// `Authorization: Bearer <accessToken>`, and parses Graph's JSON. parseGraphResponse
// throws on any non-2xx by reading `body.error.message`, so a wrong-shaped reply
// makes the REAL fetch client throw (self-verifying).
//
// Faithful Graph wire shapes (developers.facebook.com/docs/whatsapp/cloud-api):
//   • POST /v18.0/{phone_number_id}/messages  (send text|template)
//       → {messaging_product, contacts:[{input, wa_id}], messages:[{id:'wamid.…',
//         message_status}]}
//   • GET  /v18.0/{message_id}?fields=status  (delivery status)
//       → {id, status, recipient_id, timestamp, pricing}
//   • GET  /v18.0/{media_id}                  (media metadata)
//       → {messaging_product, url, mime_type, sha256, file_size (STRING), id}
//   • GET  /v18.0/{phone_number_id}/message_templates  (template catalog)
//       → {data:[{name, status, category, language, components}], paging}
//   • GET  /v18.0/{phone_number_id}           (phone-number profile)
//       → {verified_name, display_phone_number, quality_rating, id}
//   • errors → Graph envelope {error:{message, type, code, error_data, fbtrace_id}}
//
// Writes mutate the per-workspace world (the sent message + its status become
// readable on a subsequent status GET). The world draws on the shared business
// universe (_seed.ts: Northwind Trading Co., CUSTOMERS, INVOICES) so a WhatsApp
// payment reminder references the SAME INV as stripe/quickbooks/the bank.

import type { SimRequest, SimResponse } from '../interceptor';
import { getWorld } from '../state';
import { reqWorkspace, hasBearer, parseBody, json } from '../helpers';
import {
  INVOICES,
  OUR_COMPANY,
  customerByKey,
  epochSecDaysAgo,
  token,
} from '../../mock/providers/_seed';

const SEED_NOW = Math.floor(Date.parse('2026-06-01T12:00:00Z') / 1000);

// Our business sender. PHONE_NUMBER_ID matches what the binding credential carries
// onto the wire; any phone-number-id the adapter substitutes still routes (the
// real Graph API only accepts the binding's own sender id, but the agent never
// types it — the client fills it from the connection).
const BIZ = '15557000001'; // display_phone_number / our wa_id, E.164 without '+'

interface WaMessage {
  id: string;
  direction: 'inbound' | 'outbound';
  from: string;
  to: string;
  type: 'text' | 'template';
  body: string;
  timestamp: number;
}
interface WaStatus {
  id: string;
  status: 'sent' | 'delivered' | 'read' | 'failed';
  recipient_id: string;
  timestamp: number;
  pricing: { billable: boolean; category: 'utility' | 'marketing' | 'service'; pricing_model: 'CBP' };
  errors?: Array<{ code: number; title: string }>;
}
interface WaTemplate {
  id: string;
  name: string;
  language: string;
  category: 'UTILITY' | 'MARKETING' | 'AUTHENTICATION';
  status: 'APPROVED' | 'PENDING';
  components: Array<{ type: string; text?: string; format?: string }>;
}
interface WaContact {
  wa_id: string;
  name: string;
}

export interface WhatsAppWorld {
  messages: WaMessage[];
  statuses: WaStatus[];
  templates: WaTemplate[];
  contacts: WaContact[];
}

// Deterministic E.164 phone (no '+') per universe customer key.
const PHONES: Record<string, string> = {
  acme: '15125550161',
  nimbus: '12065550174',
  castello: '393331234567',
  helia: '16175550188',
  kleinwerk: '4915123456789',
};

function usd(cents: number): string {
  return `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function initWhatsAppWorld(): WhatsAppWorld {
  const inv = (number: string) => INVOICES.find((x) => x.number === number) ?? INVOICES[0];
  const acme = customerByKey('acme');
  const nimbus = customerByKey('nimbus');
  const castello = customerByKey('castello');

  const contacts: WaContact[] = [
    { wa_id: PHONES.acme, name: acme.contactName },
    { wa_id: PHONES.nimbus, name: nimbus.contactName },
    { wa_id: PHONES.castello, name: castello.contactName },
  ];

  const inv2006 = inv('INV-2006'); // Acme, overdue
  const inv2010 = inv('INV-2010'); // Nimbus, open
  const inv2005 = inv('INV-2005'); // Castello, open

  // Universe conversations: real WhatsApp threads referencing the shared ledger,
  // so a reminder here matches the same INV in stripe/quickbooks/the bank.
  const messages: WaMessage[] = [
    {
      id: `wamid.${token('', 801, 28).toUpperCase()}`,
      direction: 'outbound', from: BIZ, to: PHONES.acme, type: 'text',
      body: `Hi ${acme.contactName}, friendly reminder from ${OUR_COMPANY.name}: invoice ${inv2006.number} for ${usd(inv2006.amountCents)} is now past due. Let us know if you need a copy or a new payment link.`,
      timestamp: epochSecDaysAgo(2),
    },
    {
      id: `wamid.${token('', 802, 28).toUpperCase()}`,
      direction: 'inbound', from: PHONES.acme, to: BIZ, type: 'text',
      body: `Thanks — sorry for the delay on ${inv2006.number}, processing payment this week.`,
      timestamp: epochSecDaysAgo(2),
    },
    {
      id: `wamid.${token('', 803, 28).toUpperCase()}`,
      direction: 'outbound', from: BIZ, to: PHONES.nimbus, type: 'text',
      body: `Hi ${nimbus.contactName}, confirming your order is in — invoice ${inv2010.number} (${usd(inv2010.amountCents)}) was just sent to ${nimbus.contactEmail}.`,
      timestamp: epochSecDaysAgo(4),
    },
    {
      id: `wamid.${token('', 804, 28).toUpperCase()}`,
      direction: 'inbound', from: PHONES.castello, to: BIZ, type: 'text',
      body: `Buongiorno, when will the order on invoice ${inv2005.number} ship to ${castello.city}? Grazie.`,
      timestamp: epochSecDaysAgo(1),
    },
  ];

  // A delivery status for each seeded message (so a status GET on a seed id works).
  const statuses: WaStatus[] = messages.map((m, i) => {
    const st = (['delivered', 'read', 'delivered', 'sent'] as const)[i % 4];
    return {
      id: m.id,
      status: st,
      recipient_id: m.direction === 'outbound' ? m.to : m.from,
      timestamp: m.timestamp,
      pricing: { billable: true, category: 'utility', pricing_model: 'CBP' },
    };
  });
  // One failed status (re-engagement window expired) — exercises the failure shape.
  statuses.push({
    id: `wamid.${token('', 850, 28).toUpperCase()}`,
    status: 'failed',
    recipient_id: PHONES.castello,
    timestamp: epochSecDaysAgo(5),
    pricing: { billable: false, category: 'utility', pricing_model: 'CBP' },
    errors: [{ code: 131047, title: 'Re-engagement message: 24h window has expired' }],
  });

  const templates: WaTemplate[] = [
    {
      id: token('', 9001, 15).replace(/[a-f]/g, (c) => String(c.charCodeAt(0) % 10)),
      name: 'order_confirmation', language: 'en_US', category: 'UTILITY', status: 'APPROVED',
      components: [{ type: 'BODY', text: 'Hi {{1}}, your order {{2}} has shipped! Track: {{3}}' }],
    },
    {
      id: token('', 9002, 15).replace(/[a-f]/g, (c) => String(c.charCodeAt(0) % 10)),
      name: 'payment_due', language: 'en_US', category: 'UTILITY', status: 'APPROVED',
      components: [{ type: 'BODY', text: 'Hi {{1}}, your invoice {{2}} of {{3}} is now due. Pay at {{4}}.' }],
    },
    {
      id: token('', 9003, 15).replace(/[a-f]/g, (c) => String(c.charCodeAt(0) % 10)),
      name: 'appointment_reminder', language: 'en_US', category: 'UTILITY', status: 'APPROVED',
      components: [{ type: 'BODY', text: 'Reminder: your appointment with {{1}} is on {{2}}. Reply C to confirm.' }],
    },
  ];

  return { messages, statuses, templates, contacts };
}

// ── Graph error envelope ──────────────────────────────────────────────────────
function graphError(statusCode: number, code: number, type: string, message: string, i = 0): SimResponse {
  return json(statusCode, {
    error: {
      message: `(#${code}) ${message}`,
      type,
      code,
      error_data: { messaging_product: 'whatsapp', details: message },
      fbtrace_id: token('A', code + i, 22),
    },
  });
}

function authError(): SimResponse {
  // Graph's auth failure (OAuthException 190) — HTTP 401, error envelope.
  return graphError(401, 190, 'OAuthException', 'Invalid OAuth access token.', 0);
}

// A Graph node id (phone-number-id / message-id / media-id) looks like a long
// numeric string; a message id is `wamid.…`. We don't anchor on the exact phone
// number id (the client substitutes the binding's own), so route by SHAPE.
const SEG = (path: string) => path.replace(/^\/v18\.0\//, '').replace(/\/+$/, '');

export function whatsappSimulator(req: SimRequest): SimResponse {
  if (!hasBearer(req)) return authError();
  const w = getWorld(reqWorkspace(req), 'whatsapp', initWhatsAppWorld);
  const { method, path } = req;
  const rel = SEG(path); // path after the /v18.0/ prefix

  // ── POST /{phone_number_id}/messages — send text | template (WRITE) ──────────
  const sendMatch = rel.match(/^(\d+)\/messages$/);
  if (method === 'POST' && sendMatch) {
    const b = parseBody(req) as {
      messaging_product?: string;
      to?: string;
      type?: string;
      text?: { body?: string; preview_url?: boolean };
      template?: { name?: string; language?: { code?: string }; components?: unknown[] };
    };
    if (b.messaging_product !== 'whatsapp') {
      return graphError(400, 100, 'OAuthException', 'Param messaging_product must be "whatsapp"', 1);
    }
    const to = String(b.to ?? '');
    if (!to) return graphError(400, 100, 'OAuthException', 'Param to is required', 2);

    let bodyText = '';
    if (b.type === 'template' || b.template) {
      const name = b.template?.name ?? '';
      const tpl = w.templates.find((t) => t.name === name);
      if (!tpl) {
        return graphError(400, 132001, 'OAuthException', `Template name (${name}) does not exist in the translation`, name.length);
      }
      bodyText = `[template:${name}]`;
    } else {
      bodyText = String(b.text?.body ?? '');
    }

    const id = `wamid.${token('OUT', w.messages.length + w.statuses.length + 1, 28).toUpperCase()}`;
    // WRITE: the sent message + its status become readable on a subsequent status GET.
    w.messages.push({
      id, direction: 'outbound', from: BIZ, to,
      type: b.type === 'template' || b.template ? 'template' : 'text',
      body: bodyText, timestamp: SEED_NOW,
    });
    w.statuses.push({
      id, status: 'sent', recipient_id: to, timestamp: SEED_NOW,
      pricing: { billable: true, category: 'utility', pricing_model: 'CBP' },
    });
    const contact = w.contacts.find((c) => c.wa_id === to);
    return json(200, {
      messaging_product: 'whatsapp',
      contacts: [{ input: to, wa_id: contact?.wa_id ?? to }],
      messages: [{ id, message_status: 'accepted' }],
    });
  }

  // ── GET /{phone_number_id}/message_templates — template catalog (READ) ───────
  const tmplMatch = rel.match(/^(\d+)\/message_templates$/);
  if (method === 'GET' && tmplMatch) {
    return json(200, {
      data: w.templates.map((t) => ({
        name: t.name,
        components: t.components,
        language: t.language,
        status: t.status,
        category: t.category,
        id: t.id,
      })),
      paging: { cursors: { before: token('B', 1, 24), after: token('A', 1, 24) } },
    });
  }

  // ── GET /{message_id}?fields=status — delivery status (READ) ─────────────────
  // A message id is `wamid.…`; the client passes it as the path node directly.
  if (method === 'GET' && /^wamid\./i.test(rel)) {
    const s = w.statuses.find((x) => x.id === rel);
    if (s) {
      return json(200, {
        id: s.id,
        status: s.status,
        recipient_id: s.recipient_id,
        timestamp: String(s.timestamp),
        pricing: { billable: s.pricing.billable, category: s.pricing.category, pricing_model: s.pricing.pricing_model },
        ...(s.errors ? { errors: s.errors } : {}),
      });
    }
    const m = w.messages.find((x) => x.id === rel);
    if (m) {
      return json(200, {
        id: m.id,
        status: 'sent',
        recipient_id: m.direction === 'outbound' ? m.to : m.from,
        timestamp: String(m.timestamp),
      });
    }
    return graphError(404, 131009, 'OAuthException', `Message ${rel} not found`, rel.length);
  }

  // ── GET /{phone_number_id} — phone-number profile (READ) ─────────────────────
  // A bare numeric node = the phone-number-id profile lookup.
  if (method === 'GET' && /^\d+$/.test(rel)) {
    return json(200, {
      verified_name: OUR_COMPANY.name,
      code_verification_status: 'VERIFIED',
      display_phone_number: `+${BIZ}`,
      quality_rating: 'GREEN',
      platform_type: 'CLOUD_API',
      id: rel,
    });
  }

  return graphError(
    404,
    803,
    'GraphMethodException',
    `Unsupported ${method} request — object/path "${rel}" does not exist or is not supported`,
    rel.length,
  );
}
