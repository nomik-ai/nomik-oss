// 🟣 PROVIDER-CLOUD — Twilio REST API simulator (api.twilio.com/2010-04-01).
//
// SDK-passthrough strategy. The REAL `twilio` v6 SDK (axios over node-https →
// caught by the nock layer) builds these requests for the connector's `api`
// passthrough action: `messages.list` → GET /2010-04-01/Accounts/{Sid}/Messages.json,
// `messages.create` → POST …/Messages.json (application/x-www-form-urlencoded),
// `messages(sid).fetch` → GET …/Messages/{Sid}.json. We answer with the EXACT
// Twilio Message resource + list-envelope shapes (snake_case, RFC-2822 dates,
// SM…/AC…/MG… SIDs, num_segments/num_media as STRINGS, price as a signed-decimal
// STRING) so the SDK's Page/Instance deserializers parse them — a wrong shape
// throws (self-verifying). Errors carry the real {code, message, more_info, status}
// envelope; RestException reads `code`/`message`/`more_info`. Mutable per-workspace
// world (messages.create appends → a follow-up list/fetch sees it).
//
// Auth on the wire is HTTP BASIC (Authorization: Basic base64(accountSid:authToken)),
// NOT bearer — so the workspace marker `~ws~<id>~` (which mock provisioning puts in
// the authToken) is base64-encoded in the header. We decode it here before deriving
// the workspace, since the shared reqWorkspace() scans the raw header for the marker.

import type { SimRequest, SimResponse } from '../interceptor';
import { getWorld } from '../state';
import { workspaceFromAuth } from '../state';
import { parseBody, json } from '../helpers';
import {
  rfc2822DaysAgo,
  pick,
  token,
  CUSTOMERS,
  INVOICES,
  OUR_COMPANY,
  customerByKey,
} from '../../mock/providers/_seed';

const ACCOUNT_SID = 'AC' + '0a1b2c3d4e5f60718293a4b5c6d7e8f9';
const API_VERSION = '2010-04-01';

type MsgStatus =
  | 'queued' | 'sending' | 'sent' | 'delivered' | 'undelivered' | 'failed'
  | 'receiving' | 'received' | 'accepted' | 'scheduled' | 'read' | 'canceled';
type MsgDirection = 'inbound' | 'outbound-api' | 'outbound-call' | 'outbound-reply';

interface SubresourceUris { media: string; feedback: string }
interface Message {
  sid: string; account_sid: string; messaging_service_sid: string | null; api_version: string;
  from: string | null; to: string; body: string; status: MsgStatus;
  direction: MsgDirection; num_segments: string; num_media: string;
  price: string | null; price_unit: 'USD'; error_code: number | null; error_message: string | null;
  date_created: string; date_updated: string; date_sent: string | null;
  uri: string; subresource_uris: SubresourceUris;
}
export interface TwilioWorld { messages: Message[] }

const FROM = '+15557122661';
const TO_POOL = ['+14155550123', '+447700900123', '+14155550288', '+13105550456', '+442079460958'];
const BODIES = [
  'Your verification code is 482913. It expires in 10 minutes.',
  'Reminder: your appointment with Dr. Lee is tomorrow at 2:30 PM. Reply C to confirm.',
  'Your order #SO-7781 has shipped! Track at https://trk.co/x9q2',
  'ALERT: unusual login detected on your account.',
  'Your invoice of $1,240.00 is now overdue — pay at https://pay.co/inv2041',
  'Your table for 4 is confirmed for 7:30 PM tonight.',
  'Code 730284 to log in. Never share this code.',
  'Your package is out for delivery and will arrive today.',
];

const ERROR_MESSAGES: Record<number, string> = {
  30003: 'Unreachable destination handset',
  30005: 'Unknown destination handset',
  30006: 'Landline or unreachable carrier',
  30007: 'Carrier violation',
  21610: 'Attempt to send to unsubscribed recipient',
  21211: "The 'To' number is not a valid phone number.",
};

const BRAND = OUR_COMPANY.name.split(' ')[0]; // "Northwind"
function customerPhone(customerKey: string): string {
  const idx = CUSTOMERS.findIndex((c) => c.key === customerKey);
  const line = 100 + (idx < 0 ? 0 : idx);
  return '+1212555' + String(line).padStart(4, '0');
}
function dollars(amountCents: number): string {
  return '$' + (amountCents / 100).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 0 });
}
function subresourceUris(sid: string): SubresourceUris {
  const base = `/${API_VERSION}/Accounts/${ACCOUNT_SID}/Messages/${sid}`;
  return { media: `${base}/Media.json`, feedback: `${base}/Feedback.json` };
}

// ── World builder (universe-coherent SMS log) ─────────────────────────────────
export function initTwilioWorld(): TwilioWorld {
  const messages: Message[] = [];
  for (let i = 0; i < 30; i++) {
    const inbound = i % 9 === 4;
    const status: MsgStatus = inbound
      ? 'received'
      : pick(['delivered', 'delivered', 'delivered', 'sent', 'undelivered', 'failed', 'queued'] as const, i);
    const errorCode = status === 'undelivered' ? 30003 : status === 'failed' ? 21610 : null;
    const price = status === 'delivered' || status === 'sent' ? (i % 2 === 0 ? '-0.00790' : '-0.00750') : null;
    const day = i + 1;
    const sid = 'SM' + token('', i + 1, 32);
    const queued = status === 'queued';
    messages.push({
      sid, account_sid: ACCOUNT_SID, api_version: API_VERSION,
      messaging_service_sid: i % 5 === 0 ? 'MG' + token('', i + 800, 32) : null,
      from: inbound ? pick(TO_POOL, i) : (i % 6 === 0 ? 'NOTIFY' : FROM),
      to: inbound ? FROM : pick(TO_POOL, i),
      body: inbound ? pick(['C', 'STOP', 'YES'], i) : pick(BODIES, i),
      status, direction: inbound ? 'inbound' : 'outbound-api', num_segments: '1', num_media: '0',
      price, price_unit: 'USD',
      error_code: errorCode, error_message: errorCode !== null ? (ERROR_MESSAGES[errorCode] ?? null) : null,
      date_created: rfc2822DaysAgo(day, '+0000'),
      date_updated: rfc2822DaysAgo(day, '+0000'),
      date_sent: queued ? null : rfc2822DaysAgo(day, '+0000'),
      uri: `/${API_VERSION}/Accounts/${ACCOUNT_SID}/Messages/${sid}.json`,
      subresource_uris: subresourceUris(sid),
    });
  }

  // Universe-coherent SMS: real reminders to/from OUR customers, same INV numbers + amounts.
  const inv2006 = INVOICES.find((x) => x.number === 'INV-2006')!; // acme, overdue $1,200
  const inv2004 = INVOICES.find((x) => x.number === 'INV-2004')!; // nimbus, open $3,400
  const inv2009 = INVOICES.find((x) => x.number === 'INV-2009')!; // helia, open
  const inv2007 = INVOICES.find((x) => x.number === 'INV-2007')!; // kleinwerk, overdue $880
  const acme = customerByKey('acme');
  const nimbus = customerByKey('nimbus');
  const helia = customerByKey('helia');
  const kleinwerk = customerByKey('kleinwerk');

  const universe: Array<Omit<Message, 'account_sid' | 'price_unit' | 'uri' | 'api_version' | 'subresource_uris' | 'error_message'> & { idx: number }> = [
    {
      idx: 101, sid: 'SM' + token('', 101, 32), messaging_service_sid: null,
      from: FROM, to: customerPhone(acme.key),
      body: `${BRAND}: invoice ${inv2006.number} (${dollars(inv2006.amountCents)}) is 30 days overdue. Pay now: https://pay.northwind.example/${inv2006.number}. Reply STOP to opt out.`,
      status: 'delivered', direction: 'outbound-api', num_segments: '2', num_media: '0',
      price: '-0.01500', error_code: null, date_created: rfc2822DaysAgo(6, '+0000'), date_updated: rfc2822DaysAgo(6, '+0000'), date_sent: rfc2822DaysAgo(6, '+0000'),
    },
    {
      idx: 102, sid: 'SM' + token('', 102, 32), messaging_service_sid: null,
      from: customerPhone(acme.key), to: FROM,
      body: `${acme.contactName} here — sorry, slipped through. Paying ${inv2006.number} today.`,
      status: 'received', direction: 'inbound', num_segments: '1', num_media: '0',
      price: null, error_code: null, date_created: rfc2822DaysAgo(5, '+0000'), date_updated: rfc2822DaysAgo(5, '+0000'), date_sent: rfc2822DaysAgo(5, '+0000'),
    },
    {
      idx: 103, sid: 'SM' + token('', 103, 32), messaging_service_sid: null,
      from: FROM, to: customerPhone(nimbus.key),
      body: `${BRAND}: order confirmed for ${nimbus.name} — invoice ${inv2004.number} (${dollars(inv2004.amountCents)}) issued, due in 5 days. Thanks for your business!`,
      status: 'delivered', direction: 'outbound-api', num_segments: '2', num_media: '0',
      price: '-0.01500', error_code: null, date_created: rfc2822DaysAgo(8, '+0000'), date_updated: rfc2822DaysAgo(8, '+0000'), date_sent: rfc2822DaysAgo(8, '+0000'),
    },
    {
      idx: 104, sid: 'SM' + token('', 104, 32), messaging_service_sid: null,
      from: FROM, to: customerPhone(helia.key),
      body: `${BRAND}: friendly reminder — invoice ${inv2009.number} (${dollars(inv2009.amountCents)}) for ${helia.name} is due soon. Let us know if you have questions.`,
      status: 'delivered', direction: 'outbound-api', num_segments: '2', num_media: '0',
      price: '-0.01500', error_code: null, date_created: rfc2822DaysAgo(4, '+0000'), date_updated: rfc2822DaysAgo(4, '+0000'), date_sent: rfc2822DaysAgo(4, '+0000'),
    },
    {
      idx: 105, sid: 'SM' + token('', 105, 32), messaging_service_sid: null,
      from: FROM, to: customerPhone(kleinwerk.key),
      body: `${BRAND}: second notice — invoice ${inv2007.number} (${dollars(inv2007.amountCents)}) for ${kleinwerk.name} is 25 days past due. Please arrange payment.`,
      status: 'sent', direction: 'outbound-api', num_segments: '2', num_media: '0',
      price: '-0.00750', error_code: null, date_created: rfc2822DaysAgo(2, '+0000'), date_updated: rfc2822DaysAgo(2, '+0000'), date_sent: rfc2822DaysAgo(2, '+0000'),
    },
  ];
  for (const u of universe) {
    const { idx: _idx, ...rest } = u;
    messages.push({
      ...rest,
      account_sid: ACCOUNT_SID, api_version: API_VERSION, price_unit: 'USD',
      error_message: rest.error_code !== null ? (ERROR_MESSAGES[rest.error_code] ?? null) : null,
      uri: `/${API_VERSION}/Accounts/${ACCOUNT_SID}/Messages/${rest.sid}.json`,
      subresource_uris: subresourceUris(rest.sid),
    });
  }

  return { messages };
}

// ── Wire helpers ──────────────────────────────────────────────────────────────

// Derive the workspace from the HTTP Basic auth header. The SDK sends
// `Authorization: Basic base64("<accountSid>:<authToken>")`; mock provisioning
// embeds the `~ws~<id>~` marker in the authToken, so we base64-decode the header
// then hand the decoded credential string to the shared workspaceFromAuth().
function twilioWorkspace(req: SimRequest): string {
  const h = req.headers['authorization'] ?? '';
  const m = /^Basic\s+(\S+)/i.exec(h);
  if (m) {
    try {
      return workspaceFromAuth(Buffer.from(m[1], 'base64').toString('utf8'));
    } catch {
      /* fall through to default */
    }
  }
  return workspaceFromAuth(h);
}

function hasBasic(req: SimRequest): boolean {
  return /^Basic\s+\S+/i.test(req.headers['authorization'] ?? '');
}

// Real Twilio error envelope {code, message, more_info, status}. RestException reads
// code/message/more_info; the SDK throws with these on a non-2xx.
function twilioError(code: number, message: string, httpStatus: number): SimResponse {
  return json(httpStatus, {
    code,
    message,
    more_info: `https://www.twilio.com/docs/errors/${code}`,
    status: httpStatus,
  });
}

function authError(): SimResponse {
  // Twilio 401 for bad/missing credentials: 20003 Authenticate.
  return twilioError(20003, 'Authentication Error - No credentials provided', 401);
}

// Canonical Twilio list envelope around a page of messages. Twilio ALWAYS wraps a
// collection in {messages, page, page_size, *_page_uri, uri, start, end}. The SDK's
// Page deserializer filters META_KEYS, finds the single remaining `messages` array,
// and stops paginating because next_page_uri is null.
function listEnvelope(messages: Message[], pageSize: number) {
  const base = `/${API_VERSION}/Accounts/${ACCOUNT_SID}/Messages.json`;
  return {
    messages,
    page: 0,
    page_size: pageSize,
    first_page_uri: `${base}?PageSize=${pageSize}&Page=0`,
    next_page_uri: null,
    previous_page_uri: null,
    uri: `${base}?PageSize=${pageSize}&Page=0`,
    start: 0,
    end: messages.length === 0 ? 0 : messages.length - 1,
  };
}

// ── Simulator ─────────────────────────────────────────────────────────────────
export function twilioSimulator(req: SimRequest): SimResponse {
  if (!hasBasic(req)) return authError();
  const w = getWorld(twilioWorkspace(req), 'twilio', initTwilioWorld);
  const { method, path } = req;

  const acctPrefix = `/${API_VERSION}/Accounts/${ACCOUNT_SID}`;

  // GET …/Messages.json — list (with optional To/From/DateSent/PageSize filters).
  if (method === 'GET' && path === `${acctPrefix}/Messages.json`) {
    const To = req.query.get('To') ?? undefined;
    const From = req.query.get('From') ?? undefined;
    const DateSent = req.query.get('DateSent') ?? undefined;
    let msgs = w.messages;
    if (To) msgs = msgs.filter((m) => m.to === To);
    if (From) msgs = msgs.filter((m) => m.from === From);
    if (DateSent) {
      const day = DateSent.slice(0, 10);
      msgs = msgs.filter((m) => m.date_sent !== null && new Date(m.date_sent).toISOString().slice(0, 10) === day);
    }
    msgs = [...msgs].sort((a, b) => (Date.parse(a.date_created) < Date.parse(b.date_created) ? 1 : -1));
    const pageSize = Number(req.query.get('PageSize') ?? '50') || 50;
    return json(200, listEnvelope(msgs.slice(0, pageSize), pageSize));
  }

  // GET …/Messages/{Sid}.json — fetch one.
  const fetchMatch = path.match(new RegExp(`^${acctPrefix}/Messages/(SM[0-9a-fA-F]+|MM[0-9a-fA-F]+)\\.json$`));
  if (method === 'GET' && fetchMatch) {
    const sid = fetchMatch[1];
    const m = w.messages.find((x) => x.sid === sid);
    if (!m) return twilioError(20404, `The requested resource ${acctPrefix}/Messages/${sid}.json was not found`, 404);
    return json(200, m);
  }

  // POST …/Messages.json — create (send SMS/MMS). Body is x-www-form-urlencoded.
  if (method === 'POST' && path === `${acctPrefix}/Messages.json`) {
    const b = parseBody(req);
    const To = typeof b.To === 'string' ? b.To : '';
    const From = typeof b.From === 'string' ? b.From : undefined;
    const MessagingServiceSid = typeof b.MessagingServiceSid === 'string' ? b.MessagingServiceSid : undefined;
    const Body = typeof b.Body === 'string' ? b.Body : undefined;
    // MediaUrl may arrive repeated (qs arrayFormat: repeat) → array, or single string.
    const mediaRaw = b.MediaUrl;
    const MediaUrl = Array.isArray(mediaRaw)
      ? (mediaRaw as string[])
      : typeof mediaRaw === 'string' && mediaRaw.length
        ? [mediaRaw]
        : [];

    if (!From && !MessagingServiceSid) return twilioError(21603, "A 'From' phone number or a 'MessagingServiceSid' is required.", 400);
    if ((Body === undefined || Body === '') && MediaUrl.length === 0) return twilioError(21604, "A 'Body' or 'MediaUrl' parameter is required to send a message.", 400);
    if (!/^\+[1-9]\d{1,14}$/.test(To)) return twilioError(21211, `The 'To' number ${To} is not a valid phone number.`, 400);

    const sid = 'SM' + token('out', w.messages.length + 1, 32);
    // Deterministic queued timestamp (anchored to seed as-of; no Date.now()).
    const date = rfc2822DaysAgo(0, '+0000');
    const body = Body ?? '';
    const msg: Message = {
      sid, account_sid: ACCOUNT_SID, api_version: API_VERSION,
      messaging_service_sid: MessagingServiceSid ?? null,
      from: From ?? null, to: To, body, status: 'queued', direction: 'outbound-api',
      num_segments: String(Math.max(1, Math.ceil(body.length / 160))), num_media: String(MediaUrl.length),
      price: null, price_unit: 'USD', error_code: null, error_message: null,
      date_created: date, date_updated: date, date_sent: null,
      uri: `/${API_VERSION}/Accounts/${ACCOUNT_SID}/Messages/${sid}.json`,
      subresource_uris: subresourceUris(sid),
    };
    // READ+WRITE: the queued message lands in the log a subsequent list/fetch sees.
    w.messages.push(msg);
    return json(201, msg);
  }

  return twilioError(20404, `The requested resource ${path} was not found`, 404);
}
