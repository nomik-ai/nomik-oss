// 🟣 PROVIDER-CLOUD — Google Workspace simulator (Gmail v1 + Drive v3 + Calendar v3).
//
// The real adapter is a `googleapis` SDK PASSTHROUGH (actions.ts: gmail_api /
// drive_api / calendar_api). The agent names a googleapis method path
// ("users.messages.list", "files.list", "events.insert") and the SDK turns it
// into a REAL HTTP request. googleapis 172 / gaxios uses globalThis.fetch →
// caught by the UNDICI layer. So we route on the REAL WIRE SHAPE the SDK emits
// (verified by probe), NOT on the SDK method name:
//
//   Gmail    → https://gmail.googleapis.com  /gmail/v1/users/{userId}/...
//   Drive    → https://www.googleapis.com    /drive/v3/files...
//   Calendar → https://www.googleapis.com    /calendar/v3/calendars/{calendarId}/events...
//
// Auth on the wire is `Authorization: Bearer <access_token>` (OAuth2 client) —
// the access token carries the `~ws~<id>~` tenancy marker verbatim, so
// reqWorkspace() scopes the world. We validate the Bearer scheme and reply with
// the EXACT Google REST envelopes the live SDK parses (a wrong shape makes the
// SDK throw → self-verifying). Unmodelled routes 404 with Google's error
// envelope ({error:{code,message,errors,status}}) — NEVER empty-OK. Writes
// (messages.send / drafts.create / files.create / permissions.create /
// events.insert) MUTATE the per-workspace world so a follow-up read sees them.
//
// Universe-coherent: messages, drive files, and calendar events are drawn from
// the shared business universe (_seed: Northwind Trading Co., INVOICES, CUSTOMERS,
// VENDORS, PEOPLE) so a Gmail invoice reminder, a Drive contract, and a Stripe
// invoice reference the SAME business. Deterministic (no Date.now/Math.random).

import type { SimRequest, SimResponse } from '../interceptor';
import { getWorld } from '../state';
import { reqWorkspace, hasBearer, parseBody, json } from '../helpers';
import {
  INVOICES,
  VENDORS,
  PEOPLE,
  OUR_COMPANY,
  customerByKey,
  epochMsDaysAgo,
  rfc2822DaysAgo,
  isoDaysAgo,
  detInt,
  token,
} from '../../mock/providers/_seed';
import type { SeedPerson } from '../../mock/providers/_seed';

// ── Wire-shape types (REAL Google REST resources) ────────────────────────────
interface Header { name: string; value: string; }
interface MessagePartBody { size: number; data?: string; attachmentId?: string; }
interface MessagePart {
  partId: string;
  mimeType: string;
  filename: string;
  headers: Header[];
  body: MessagePartBody;
  parts?: MessagePart[];
}
/** mock-only: an attachment whose bytes a download exposes (stripped on the wire). */
interface AttachmentMeta { attachmentId: string; filename: string; mimeType: string; sizeBytes: number; data: string; }
interface Message {
  id: string;
  threadId: string;
  labelIds: string[];
  snippet: string;
  historyId: string;
  internalDate: string;
  sizeEstimate: number;
  payload: MessagePart;
  // mock-internal denormalized fields (prefixed `_`, stripped on the wire).
  _from: string;
  _to: string;
  _subject: string;
  _body: string;
  _attachments: AttachmentMeta[];
}
interface DraftRow { id: string; message: Message; }
interface CalendarEvent {
  kind: 'calendar#event';
  etag: string;
  id: string;
  status: 'confirmed' | 'tentative' | 'cancelled';
  htmlLink: string;
  created: string;
  updated: string;
  summary: string;
  description: string;
  location: string;
  creator: { email: string; displayName: string; self?: boolean };
  organizer: { email: string; displayName: string; self?: boolean };
  start: { dateTime?: string; date?: string; timeZone?: string };
  end: { dateTime?: string; date?: string; timeZone?: string };
  attendees: Array<{ email: string; displayName: string; responseStatus: 'needsAction' | 'accepted' | 'declined'; organizer?: boolean; self?: boolean }>;
  hangoutLink?: string;
}
interface DriveUser { kind: 'drive#user'; displayName: string; emailAddress: string; me: boolean; }
interface DriveFile {
  kind: 'drive#file';
  id: string;
  name: string;
  mimeType: string;
  parents: string[];
  size: string;
  createdTime: string;
  modifiedTime: string;
  owners: DriveUser[];
  webViewLink: string;
  trashed: boolean;
  shared: boolean;
  /** mock-only: the inline bytes a binary file's alt=media/export returns. */
  _bytes?: string;
}
interface PermissionRow { id: string; type: string; role: string; emailAddress?: string; displayName?: string; }

interface GoogleWorkspaceWorld {
  messages: Message[];
  drafts: DraftRow[];
  calendarEvents: CalendarEvent[];
  driveFiles: DriveFile[];
  /** fileId → permissions (mutated by permissions.create). */
  permissions: Record<string, PermissionRow[]>;
  seq: number;
}

const ME = 'agents@northwind.example';

function historyId(seq: number): string {
  return String(900_000 + seq * 37);
}

const b64url = (s: string): string => Buffer.from(s, 'utf8').toString('base64url');

/** Build the REAL recursive Gmail `payload` for a seeded message. */
function buildPayload(opts: {
  from: string; to: string; subject: string; date: string; body: string; attachments: AttachmentMeta[];
}): MessagePart {
  const baseHeaders: Header[] = [
    { name: 'From', value: opts.from },
    { name: 'To', value: opts.to },
    { name: 'Subject', value: opts.subject },
    { name: 'Date', value: opts.date },
  ];
  const bodyBytes = Buffer.byteLength(opts.body, 'utf8');
  if (opts.attachments.length === 0) {
    return {
      partId: '',
      mimeType: 'text/plain',
      filename: '',
      headers: baseHeaders.concat({ name: 'Content-Type', value: 'text/plain; charset="UTF-8"' }),
      body: { size: bodyBytes, data: b64url(opts.body) },
    };
  }
  const textPart: MessagePart = {
    partId: '0',
    mimeType: 'text/plain',
    filename: '',
    headers: [{ name: 'Content-Type', value: 'text/plain; charset="UTF-8"' }],
    body: { size: bodyBytes, data: b64url(opts.body) },
  };
  const attachmentParts: MessagePart[] = opts.attachments.map((a, i) => ({
    partId: String(i + 1),
    mimeType: a.mimeType,
    filename: a.filename,
    headers: [
      { name: 'Content-Type', value: `${a.mimeType}; name="${a.filename}"` },
      { name: 'Content-Disposition', value: `attachment; filename="${a.filename}"` },
    ],
    body: { size: a.sizeBytes, attachmentId: a.attachmentId },
  }));
  return {
    partId: '',
    mimeType: 'multipart/mixed',
    filename: '',
    headers: baseHeaders.concat({ name: 'Content-Type', value: 'multipart/mixed' }),
    body: { size: 0 },
    parts: [textPart, ...attachmentParts],
  };
}

const usd = (cents: number): string =>
  (cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const person = (key: string): SeedPerson => PEOPLE.find((p) => p.key === key) ?? PEOPLE[0];

/** Build a fresh, universe-coherent Google Workspace world. */
export function initGoogleWorkspaceWorld(): GoogleWorkspaceWorld {
  const messages: Message[] = [];
  let attSeq = 800;

  const pushMessage = (m: {
    from: string; to: string; subject: string; snippet: string; body: string;
    labelIds: string[]; daysAgo: number; seq: number; attachments?: AttachmentMeta[];
  }): void => {
    const id = token('', m.seq, 16);
    const threadId = token('', m.seq, 16);
    const attachments = m.attachments ?? [];
    messages.push({
      id,
      threadId,
      labelIds: [...m.labelIds],
      snippet: m.snippet,
      historyId: historyId(m.seq),
      internalDate: epochMsDaysAgo(m.daysAgo),
      sizeEstimate: detInt(m.seq, 2_400, 96_000),
      payload: buildPayload({ from: m.from, to: m.to, subject: m.subject, date: rfc2822DaysAgo(m.daysAgo, '+0000'), body: m.body, attachments }),
      _from: m.from, _to: m.to, _subject: m.subject, _body: m.body, _attachments: attachments,
    });
  };

  // 1) Overdue invoices → outbound payment reminders + a customer reply.
  const overdue = INVOICES.filter((inv) => inv.status === 'overdue');
  let seq = 100;
  overdue.forEach((inv, idx) => {
    const cust = customerByKey(inv.customerKey);
    const amount = usd(inv.amountCents);
    const remindedDaysAgo = Math.max(1, inv.dueDaysAgo - 3);
    pushMessage({
      from: OUR_COMPANY.email, to: cust.contactEmail,
      subject: `Invoice ${inv.number} — payment overdue`,
      snippet: `${cust.name}: invoice ${inv.number} for $${amount} is past due — please remit at your earliest convenience.`,
      body: `Hi ${cust.contactName},\n\nOur records show invoice ${inv.number} for $${amount} to ${cust.name} is now past due. Could you let us know when we can expect payment?\n\nThank you,\n${OUR_COMPANY.name}\nAccounts Receivable — ${OUR_COMPANY.email}`,
      labelIds: ['SENT'], daysAgo: remindedDaysAgo, seq: seq++,
    });
    if (idx === 0) {
      pushMessage({
        from: cust.contactEmail, to: OUR_COMPANY.email,
        subject: `Re: Invoice ${inv.number} — payment overdue`,
        snippet: `Apologies for the delay — we'll process invoice ${inv.number} this week.`,
        body: `Hi,\n\nApologies for the delay on invoice ${inv.number} ($${amount}). It is approved on our side and we'll process payment this week.\n\nBest,\n${cust.contactName}\n${cust.name}`,
        labelIds: ['INBOX', 'UNREAD'], daysAgo: Math.max(0, remindedDaysAgo - 1), seq: seq++,
      });
    }
  });

  // 2) Open invoices due soon → friendly reminders.
  INVOICES
    .filter((inv) => inv.status === 'open' && inv.dueDaysAgo < 0)
    .sort((a, b) => b.dueDaysAgo - a.dueDaysAgo)
    .slice(0, 3)
    .forEach((inv) => {
      const cust = customerByKey(inv.customerKey);
      const amount = usd(inv.amountCents);
      const dueInDays = -inv.dueDaysAgo;
      pushMessage({
        from: OUR_COMPANY.email, to: cust.contactEmail,
        subject: `Invoice ${inv.number} — friendly reminder`,
        snippet: `${cust.name}: invoice ${inv.number} for $${amount} is due in ${dueInDays} day${dueInDays === 1 ? '' : 's'}.`,
        body: `Hi ${cust.contactName},\n\nA friendly reminder that invoice ${inv.number} for $${amount} to ${cust.name} is due in ${dueInDays} day${dueInDays === 1 ? '' : 's'}.\n\nThanks,\n${OUR_COMPANY.name}`,
        labelIds: ['SENT'], daysAgo: Math.max(1, inv.issuedDaysAgo - 1), seq: seq++,
      });
    });

  // 3) Vendor receipts (inbound) with a real attachment — amount = the vendor's
  //    typical charge (matches the bank debit + QuickBooks bill).
  const VENDOR_SENDER: Record<string, string> = {
    aws: 'billing@aws.amazon.com',
    figma: 'receipts@figma.com',
    gworkspace: 'payments-noreply@google.com',
  };
  VENDORS.filter((v) => VENDOR_SENDER[v.key]).slice(0, 3).forEach((vendor, idx) => {
    const amount = usd(vendor.typicalAmountCents);
    const filename = `${vendor.name.replace(/\s+/g, '-')}-receipt.pdf`;
    const attachment: AttachmentMeta = {
      attachmentId: `ATT_${token('', attSeq++, 20)}`,
      filename, mimeType: 'application/pdf', sizeBytes: 18_000 + idx * 4_200,
      // The amount is also in the email subject/body, but the Confirmation code + card tail live
      // ONLY inside the attachment bytes — so a scenario that asserts on them proves the agent
      // actually DOWNLOADED + READ the PDF, not just the email text.
      data: b64url(`%PDF-1.4 mock receipt — ${vendor.name} $${amount}\nConfirmation: RCPT-${vendor.key.toUpperCase()}-${4096 + idx}\nPayment method: Visa ****4242\nThank you for your business.`),
    };
    pushMessage({
      from: VENDOR_SENDER[vendor.key], to: ME,
      subject: `Your ${vendor.name} receipt — $${amount}`,
      snippet: `We charged $${amount} for your ${vendor.name} ${vendor.category.toLowerCase()} subscription. Receipt attached.`,
      body: `Thanks for your payment.\n\nWe charged $${amount} to your account on file for your ${vendor.name} (${vendor.category}) subscription. Your receipt is attached.\n\n— ${vendor.name} Billing`,
      labelIds: ['INBOX', 'CATEGORY_UPDATES'], daysAgo: 3 + idx * 2, seq: seq++,
      attachments: [attachment],
    });
  });

  // ── Calendar (universe-coherent) ──────────────────────────────────────────
  const calendarEvents: CalendarEvent[] = [];
  const att = (
    email: string, displayName: string, responseStatus: 'needsAction' | 'accepted' | 'declined',
  ): CalendarEvent['attendees'][number] => ({ email, displayName, responseStatus });
  const pushEvent = (e: {
    seq: number; summary: string; description: string; location: string;
    startDaysAgo: number; startHour: number; durationHours: number;
    attendees: CalendarEvent['attendees']; organizer: { email: string; displayName: string };
    status?: CalendarEvent['status']; tz?: string; hangout?: boolean;
  }): void => {
    const tz = e.tz ?? 'America/Los_Angeles';
    const id = token('', e.seq, 24);
    calendarEvents.push({
      kind: 'calendar#event',
      etag: `"${token('', e.seq + 600, 16)}"`,
      id,
      status: e.status ?? 'confirmed',
      htmlLink: 'https://calendar.google.com/event?eid=' + token('', e.seq, 16),
      created: isoDaysAgo(Math.abs(e.startDaysAgo) + 14),
      updated: isoDaysAgo(Math.max(1, Math.abs(e.startDaysAgo))),
      summary: e.summary, description: e.description, location: e.location,
      creator: { ...e.organizer, self: true }, organizer: { ...e.organizer, self: true },
      start: { dateTime: isoDaysAgo(e.startDaysAgo, e.startHour), timeZone: tz },
      end: { dateTime: isoDaysAgo(e.startDaysAgo, e.startHour + e.durationHours), timeZone: tz },
      attendees: e.attendees.map((a) => (a.email === e.organizer.email ? { ...a, organizer: true } : a)),
      ...(e.hangout ? { hangoutLink: 'https://meet.google.com/' + token('xyz-', e.seq, 8) } : {}),
    });
  };
  const marcus = person('marcus');
  const jordan = person('jordan');
  const priya = person('priya');
  const dana = person('dana');
  const sam = person('sam');
  const acme = customerByKey('acme');
  const nimbus = customerByKey('nimbus');
  const brightfin = customerByKey('brightfin');
  pushEvent({
    seq: 50, summary: `${acme.name} — Renewal call`,
    description: `Annual renewal with ${acme.name}. Note: invoice INV-2006 ($1,200.00) is currently overdue — confirm payment before re-signing.`,
    location: 'Google Meet', startDaysAgo: -2, startHour: 10, durationHours: 0.5,
    attendees: [att(marcus.email, marcus.name, 'accepted'), att(acme.contactEmail, acme.contactName, 'needsAction')],
    organizer: { email: marcus.email, displayName: marcus.name }, hangout: true,
  });
  pushEvent({
    seq: 51, summary: `${nimbus.name} — Onboarding`,
    description: `Kickoff for ${nimbus.name} following their new order (INV-2004, due in 5 days).`,
    location: 'Google Meet', startDaysAgo: -3, startHour: 13, durationHours: 1,
    attendees: [att(marcus.email, marcus.name, 'accepted'), att(priya.email, priya.name, 'accepted'), att(nimbus.contactEmail, nimbus.contactName, 'accepted')],
    organizer: { email: marcus.email, displayName: marcus.name }, hangout: true,
  });
  pushEvent({
    seq: 52, summary: `${brightfin.name} — QBR`,
    description: `Quarterly business review with ${brightfin.name} (their design-retainer invoice INV-2002 is paid).`,
    location: 'Zoom', startDaysAgo: -6, startHour: 11, durationHours: 1, tz: 'America/New_York',
    attendees: [att(marcus.email, marcus.name, 'accepted'), att(dana.email, dana.name, 'accepted'), att(brightfin.contactEmail, brightfin.contactName, 'needsAction')],
    organizer: { email: marcus.email, displayName: marcus.name }, hangout: true,
  });
  pushEvent({
    seq: 53, summary: 'Weekly Leadership Sync',
    description: 'Cross-functional leadership sync — pipeline, engineering, finance, support.',
    location: 'HQ — Boardroom', startDaysAgo: -1, startHour: 9, durationHours: 1,
    attendees: [att(jordan.email, jordan.name, 'accepted'), att(priya.email, priya.name, 'accepted'), att(marcus.email, marcus.name, 'accepted'), att(sam.email, sam.name, 'accepted')],
    organizer: { email: jordan.email, displayName: jordan.name },
  });
  pushEvent({
    seq: 54, summary: 'Month-end close review',
    description: 'Review the month-end close: AR aging (incl. overdue INV-2006/2007/2008), AP, P&L draft.',
    location: 'Google Meet', startDaysAgo: -5, startHour: 16, durationHours: 1,
    attendees: [att(sam.email, sam.name, 'accepted'), att(jordan.email, jordan.name, 'needsAction')],
    organizer: { email: sam.email, displayName: sam.name }, hangout: true,
  });

  // ── Drive (universe-coherent) ─────────────────────────────────────────────
  const PDF = 'application/pdf';
  const PPTX = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
  const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  const folderEng = token('', 90, 28);
  const folderBrand = token('', 91, 28);
  const ownerOf = (p: SeedPerson): DriveUser[] => [{ kind: 'drive#user', displayName: p.name, emailAddress: p.email, me: false }];
  const driveFiles: DriveFile[] = [];
  const pushFolder = (id: string, name: string, owner: SeedPerson, ageDays: number, shared: boolean): void => {
    driveFiles.push({
      kind: 'drive#file', id, name, mimeType: 'application/vnd.google-apps.folder',
      parents: [], size: '0', createdTime: isoDaysAgo(ageDays + 75), modifiedTime: isoDaysAgo(ageDays),
      owners: ownerOf(owner), webViewLink: 'https://drive.google.com/drive/folders/' + id, trashed: false, shared,
    });
  };
  let driveSeq = 120;
  const pushFile = (name: string, mimeType: string, owner: SeedPerson, ageDays: number, parents: string[], sizeBytes: number, shared = true): void => {
    const id = token('', driveSeq++, 28);
    driveFiles.push({
      kind: 'drive#file', id, name, mimeType, parents, size: String(sizeBytes),
      createdTime: isoDaysAgo(ageDays + 75), modifiedTime: isoDaysAgo(ageDays),
      owners: ownerOf(owner), webViewLink: 'https://drive.google.com/file/d/' + id, trashed: false, shared,
      _bytes: b64url(`%PDF-1.4 mock drive file — ${name}`),
    });
  };
  pushFolder(folderEng, 'Engineering', priya, 200, false);
  pushFolder(folderBrand, 'Brand Assets', dana, 220, true);
  // Per-customer contracts + order forms (signed deals → GTM head Marcus).
  pushFile(`${acme.name} — MSA.pdf`, PDF, marcus, 22, [], 240_000);
  pushFile(`${acme.name} — Order Form.pdf`, PDF, marcus, 21, [], 96_000);
  pushFile(`${nimbus.name} — MSA.pdf`, PDF, marcus, 33, [], 230_000);
  pushFile(`${brightfin.name} — Order Form.pdf`, PDF, marcus, 47, [], 88_000);
  // Invoice PDFs (AR docs → Finance & Ops, Sam).
  const invAcme = INVOICES.find((inv) => inv.number === 'INV-2001') ?? INVOICES[0];
  const invNimbus = INVOICES.find((inv) => inv.number === 'INV-2004') ?? INVOICES[3];
  pushFile(`${invAcme.number} — ${customerByKey(invAcme.customerKey).name}.pdf`, PDF, sam, 50, [], 52_000);
  pushFile(`${invNimbus.number} — ${customerByKey(invNimbus.customerKey).name}.pdf`, PDF, sam, 33, [], 49_000);
  // Company docs.
  pushFile('Q2 Board Deck.pptx', PPTX, jordan, 6, [folderEng], 1_240_000);
  pushFile('2026 Operating Plan.pdf', PDF, jordan, 18, [], 410_000);
  pushFile('AR Aging — June.xlsx', XLSX, sam, 2, [folderEng], 64_000);

  return { messages, drafts: [], calendarEvents, driveFiles, permissions: {}, seq: 9000 };
}

// ── Wire helpers ─────────────────────────────────────────────────────────────
type WireMessage = Omit<Message, '_from' | '_to' | '_subject' | '_body' | '_attachments'>;
function toWireMessage(m: Message): WireMessage {
  const { _from, _to, _subject, _body, _attachments, ...wire } = m;
  void _from; void _to; void _subject; void _body; void _attachments;
  return wire;
}
type WireFile = Omit<DriveFile, '_bytes'>;
function toWireFile(f: DriveFile): WireFile {
  const { _bytes, ...wire } = f;
  void _bytes;
  return wire;
}
function haystack(m: Message): string {
  return `${m._subject}\n${m.snippet}\n${m._body}\n${m._from}\n${m._to}`.toLowerCase();
}
/** Gmail free-text matching: drop scope operators (in:/is:/label:), match remaining terms. */
function gmailMatch(m: Message, q: string | null): boolean {
  if (!q) return true;
  const freeText = q.split(/\s+/).filter((tok) => tok && !tok.includes(':')).join(' ').toLowerCase().trim();
  if (!freeText) return true;
  return haystack(m).includes(freeText);
}

// ── Google REST error envelope ───────────────────────────────────────────────
function googleError(statusCode: number, message: string, reason: string, status: string): SimResponse {
  return json(statusCode, {
    error: {
      code: statusCode,
      message,
      errors: [{ message, domain: 'global', reason }],
      status,
    },
  });
}
function authError(): SimResponse {
  return googleError(401, 'Request had invalid authentication credentials. Expected OAuth 2 access token.', 'authError', 'UNAUTHENTICATED');
}
function notFound(what: string): SimResponse {
  return googleError(404, what, 'notFound', 'NOT_FOUND');
}

// ── Router ───────────────────────────────────────────────────────────────────
export function google_workspaceSimulator(req: SimRequest): SimResponse {
  if (!hasBearer(req)) return authError();
  const w = getWorld(reqWorkspace(req), 'google_workspace', initGoogleWorkspaceWorld);
  const { method, path } = req;
  const q = req.query;

  // ── Gmail (https://gmail.googleapis.com/gmail/v1/users/{userId}/...) ──
  if (path.startsWith('/gmail/v1/users/')) {
    const rest = path.slice('/gmail/v1/users/'.length);
    const slash = rest.indexOf('/');
    const sub = slash === -1 ? '' : rest.slice(slash + 1); // e.g. "messages", "messages/abc", "messages/abc/attachments/x", "drafts", "threads"

    // GET messages — list
    if (method === 'GET' && sub === 'messages') {
      const labelIds = q.getAll('labelIds');
      let hits = w.messages;
      if (labelIds.length > 0) hits = hits.filter((m) => labelIds.every((l) => m.labelIds.includes(l)));
      hits = hits.filter((m) => gmailMatch(m, q.get('q')));
      const resultSizeEstimate = hits.length;
      const maxParam = Number(q.get('maxResults'));
      const limit = Number.isFinite(maxParam) && maxParam > 0 ? maxParam : 100;
      const start = q.get('pageToken') ? Math.max(0, parseInt(q.get('pageToken') as string, 10) || 0) : 0;
      const page = hits.slice(start, start + limit);
      const next = start + limit < hits.length ? String(start + limit) : undefined;
      return json(200, {
        messages: page.map((m) => ({ id: m.id, threadId: m.threadId })),
        ...(next ? { nextPageToken: next } : {}),
        resultSizeEstimate,
      });
    }
    // GET threads — list
    if (method === 'GET' && sub === 'threads') {
      let msgs = w.messages.filter((m) => gmailMatch(m, q.get('q')));
      const labelIds = q.getAll('labelIds');
      if (labelIds.length > 0) msgs = msgs.filter((m) => labelIds.every((l) => m.labelIds.includes(l)));
      const byThread = new Map<string, { id: string; historyId: string; snippet: string }>();
      for (const m of msgs) {
        const cur = byThread.get(m.threadId);
        if (!cur || Number(m.historyId) > Number(cur.historyId)) {
          byThread.set(m.threadId, { id: m.threadId, historyId: m.historyId, snippet: m.snippet });
        }
      }
      const all = [...byThread.values()];
      return json(200, { threads: all, resultSizeEstimate: all.length });
    }
    // POST messages/send
    if (method === 'POST' && sub === 'messages/send') {
      const body = parseBody(req);
      const raw = typeof body.raw === 'string' ? Buffer.from(body.raw, 'base64url').toString('utf8') : '';
      const parsed = parseRfc2822(raw);
      const id = token('', w.seq, 16);
      const thread = typeof body.threadId === 'string' && body.threadId ? body.threadId : id;
      w.seq += 1;
      const msg: Message = {
        id, threadId: thread, labelIds: ['SENT'], snippet: parsed.body.slice(0, 100),
        historyId: historyId(w.seq), internalDate: epochMsDaysAgo(0),
        sizeEstimate: Buffer.byteLength(parsed.body) + 200,
        payload: buildPayload({ from: parsed.from || ME, to: parsed.to, subject: parsed.subject, date: rfc2822DaysAgo(0, '+0000'), body: parsed.body, attachments: [] }),
        _from: parsed.from || ME, _to: parsed.to, _subject: parsed.subject, _body: parsed.body, _attachments: [],
      };
      w.messages.push(msg);
      return json(200, toWireMessage(msg));
    }
    // POST drafts (create)
    if (method === 'POST' && sub === 'drafts') {
      const body = parseBody(req);
      const messageObj = (body.message ?? {}) as { raw?: string; threadId?: string };
      const raw = typeof messageObj.raw === 'string' ? Buffer.from(messageObj.raw, 'base64url').toString('utf8') : '';
      const parsed = parseRfc2822(raw);
      const messageId = token('', w.seq, 16);
      const draftId = `r${token('', w.seq, 14)}`;
      w.seq += 1;
      const message: Message = {
        id: messageId, threadId: messageId, labelIds: ['DRAFT'], snippet: parsed.body.slice(0, 100),
        historyId: historyId(w.seq), internalDate: epochMsDaysAgo(0),
        sizeEstimate: Buffer.byteLength(parsed.body) + 200,
        payload: buildPayload({ from: ME, to: parsed.to, subject: parsed.subject, date: rfc2822DaysAgo(0, '+0000'), body: parsed.body, attachments: [] }),
        _from: ME, _to: parsed.to, _subject: parsed.subject, _body: parsed.body, _attachments: [],
      };
      w.drafts.push({ id: draftId, message });
      return json(200, { id: draftId, message: toWireMessage(message) });
    }
    // GET drafts — list
    if (method === 'GET' && sub === 'drafts') {
      return json(200, {
        drafts: w.drafts.map((d) => ({ id: d.id, message: { id: d.message.id, threadId: d.message.threadId } })),
        resultSizeEstimate: w.drafts.length,
      });
    }
    // GET profile
    if (method === 'GET' && sub === 'profile') {
      return json(200, {
        emailAddress: ME,
        messagesTotal: w.messages.length,
        threadsTotal: new Set(w.messages.map((m) => m.threadId)).size,
        historyId: historyId(w.seq),
      });
    }
    // GET labels
    if (method === 'GET' && sub === 'labels') {
      const labels = ['INBOX', 'SENT', 'DRAFT', 'UNREAD', 'IMPORTANT', 'STARRED', 'TRASH', 'SPAM', 'CATEGORY_UPDATES', 'CATEGORY_PROMOTIONS'];
      return json(200, {
        labels: labels.map((name) => ({
          id: name, name, type: name.startsWith('CATEGORY_') || ['IMPORTANT', 'STARRED', 'UNREAD'].includes(name) ? 'system' : 'system',
          messageListVisibility: 'show', labelListVisibility: 'labelShow',
        })),
      });
    }
    // GET messages/{id}/attachments/{attId}
    const attMatch = sub.match(/^messages\/([^/]+)\/attachments\/([^/]+)$/);
    if (method === 'GET' && attMatch) {
      const m = w.messages.find((x) => x.id === attMatch[1]);
      const a = m?._attachments.find((x) => x.attachmentId === attMatch[2]);
      if (!a) return notFound(`Attachment not found: ${attMatch[2]}`);
      return json(200, { attachmentId: a.attachmentId, size: a.sizeBytes, data: a.data });
    }
    // POST messages/{id}/modify
    const modMatch = sub.match(/^messages\/([^/]+)\/modify$/);
    if (method === 'POST' && modMatch) {
      const m = w.messages.find((x) => x.id === modMatch[1]);
      if (!m) return notFound(`Message not found: ${modMatch[1]}`);
      const body = parseBody(req);
      const add = (body.addLabelIds as string[] | undefined) ?? [];
      const remove = (body.removeLabelIds as string[] | undefined) ?? [];
      m.labelIds = [...new Set([...m.labelIds.filter((l) => !remove.includes(l)), ...add])];
      return json(200, toWireMessage(m));
    }
    // GET messages/{id} OR threads/{id}
    const msgMatch = sub.match(/^messages\/([^/]+)$/);
    if (method === 'GET' && msgMatch) {
      const m = w.messages.find((x) => x.id === msgMatch[1]);
      if (!m) return notFound(`Requested entity was not found: ${msgMatch[1]}`);
      return json(200, toWireMessage(m));
    }
    const threadMatch = sub.match(/^threads\/([^/]+)$/);
    if (method === 'GET' && threadMatch) {
      const msgs = w.messages.filter((m) => m.threadId === threadMatch[1]);
      if (msgs.length === 0) return notFound(`Requested entity was not found: ${threadMatch[1]}`);
      return json(200, { id: threadMatch[1], historyId: msgs[0].historyId, messages: msgs.map(toWireMessage) });
    }
    return notFound(`Gmail: unmodelled route ${method} ${path}`);
  }

  // ── Drive (https://www.googleapis.com/drive/v3/files...) ──
  if (path === '/drive/v3/files' || path.startsWith('/drive/v3/files/')) {
    // POST /files — create (folder or file)
    if (method === 'POST' && path === '/drive/v3/files') {
      const body = parseBody(req);
      const id = token('', (w.driveFiles.length + 300), 28);
      const name = String(body.name ?? 'Untitled');
      const mimeType = String(body.mimeType ?? 'application/octet-stream');
      const file: DriveFile = {
        kind: 'drive#file', id, name, mimeType,
        parents: Array.isArray(body.parents) ? (body.parents as string[]) : [],
        size: '0', createdTime: isoDaysAgo(0), modifiedTime: isoDaysAgo(0),
        owners: [{ kind: 'drive#user', displayName: 'Nomik Agent', emailAddress: ME, me: true }],
        webViewLink: 'https://drive.google.com/file/d/' + id, trashed: false, shared: false,
      };
      w.driveFiles.push(file);
      return json(200, toWireFile(file));
    }
    // GET /files — list
    if (method === 'GET' && path === '/drive/v3/files') {
      let files = w.driveFiles.filter((f) => !f.trashed);
      const qParam = q.get('q');
      if (qParam) {
        // Support the common Drive query "name contains 'x'" / "name = 'x'".
        const m = qParam.match(/name\s+(?:contains|=)\s+'([^']*)'/i);
        const term = (m ? m[1] : qParam).toLowerCase();
        files = files.filter((f) => f.name.toLowerCase().includes(term));
      }
      const sizeParam = Number(q.get('pageSize'));
      const limit = Number.isFinite(sizeParam) && sizeParam > 0 ? sizeParam : 100;
      const start = q.get('pageToken') ? Math.max(0, parseInt(q.get('pageToken') as string, 10) || 0) : 0;
      const page = files.slice(start, start + limit);
      const next = start + limit < files.length ? String(start + limit) : undefined;
      return json(200, {
        kind: 'drive#fileList',
        incompleteSearch: false,
        files: page.map(toWireFile),
        ...(next ? { nextPageToken: next } : {}),
      });
    }
    // /files/{id}/export
    const exportMatch = path.match(/^\/drive\/v3\/files\/([^/]+)\/export$/);
    if (method === 'GET' && exportMatch) {
      const f = w.driveFiles.find((x) => x.id === exportMatch[1]);
      if (!f) return notFound(`File not found: ${exportMatch[1]}`);
      const bytes = f._bytes ? Buffer.from(f._bytes, 'base64url') : Buffer.from(`mock export of ${f.name}`, 'utf8');
      return { statusCode: 200, body: bytes.toString('binary'), headers: { 'content-type': q.get('mimeType') ?? 'application/pdf' } };
    }
    // /files/{id}/permissions — create / list
    const permMatch = path.match(/^\/drive\/v3\/files\/([^/]+)\/permissions$/);
    if (permMatch) {
      const fileId = permMatch[1];
      if (method === 'POST') {
        const body = parseBody(req);
        const perm: PermissionRow = {
          id: token('', (w.permissions[fileId]?.length ?? 0) + 1, 16),
          type: String(body.type ?? 'user'),
          role: String(body.role ?? 'reader'),
          ...(body.emailAddress ? { emailAddress: String(body.emailAddress) } : {}),
        };
        (w.permissions[fileId] ??= []).push(perm);
        return json(200, { kind: 'drive#permission', id: perm.id, type: perm.type, role: perm.role });
      }
      if (method === 'GET') {
        return json(200, {
          kind: 'drive#permissionList',
          permissions: (w.permissions[fileId] ?? []).map((p) => ({ kind: 'drive#permission', id: p.id, type: p.type, role: p.role })),
        });
      }
    }
    // /files/{id} — get (metadata) OR alt=media (bytes)
    const fileMatch = path.match(/^\/drive\/v3\/files\/([^/]+)$/);
    if (fileMatch) {
      const f = w.driveFiles.find((x) => x.id === fileMatch[1]);
      if (!f) return notFound(`File not found: ${fileMatch[1]}`);
      if (method === 'GET') {
        if (q.get('alt') === 'media') {
          const bytes = f._bytes ? Buffer.from(f._bytes, 'base64url') : Buffer.from(`mock bytes of ${f.name}`, 'utf8');
          return { statusCode: 200, body: bytes.toString('binary'), headers: { 'content-type': f.mimeType } };
        }
        return json(200, toWireFile(f));
      }
      if (method === 'PATCH') {
        const body = parseBody(req);
        if (typeof body.name === 'string') f.name = body.name;
        if (body.trashed === true) f.trashed = true;
        f.modifiedTime = isoDaysAgo(0);
        return json(200, toWireFile(f));
      }
      if (method === 'DELETE') {
        const idx = w.driveFiles.findIndex((x) => x.id === f.id);
        if (idx >= 0) w.driveFiles.splice(idx, 1);
        return { statusCode: 204, body: '' };
      }
    }
    return notFound(`Drive: unmodelled route ${method} ${path}`);
  }

  // ── Calendar (https://www.googleapis.com/calendar/v3/calendars/{calendarId}/events...) ──
  const eventsMatch = path.match(/^\/calendar\/v3\/calendars\/([^/]+)\/events$/);
  if (eventsMatch) {
    if (method === 'GET') {
      let events = w.calendarEvents.filter((e) => e.status !== 'cancelled');
      const startOf = (e: CalendarEvent): number => Date.parse(e.start.dateTime ?? `${e.start.date}T00:00:00Z`);
      const timeMin = q.get('timeMin');
      const timeMax = q.get('timeMax');
      if (timeMin) { const min = Date.parse(timeMin); events = events.filter((e) => startOf(e) >= min); }
      if (timeMax) { const max = Date.parse(timeMax); events = events.filter((e) => startOf(e) < max); }
      const term = q.get('q');
      if (term) {
        const t = term.toLowerCase();
        events = events.filter((e) => `${e.summary}\n${e.description}\n${e.location}`.toLowerCase().includes(t));
      }
      if (q.get('orderBy') === 'startTime') events = [...events].sort((a, b) => startOf(a) - startOf(b));
      const maxParam = Number(q.get('maxResults'));
      const limit = Number.isFinite(maxParam) && maxParam > 0 ? maxParam : 250;
      const start = q.get('pageToken') ? Math.max(0, parseInt(q.get('pageToken') as string, 10) || 0) : 0;
      const page = events.slice(start, start + limit);
      const next = start + limit < events.length ? String(start + limit) : undefined;
      return json(200, {
        kind: 'calendar#events',
        summary: ME,
        updated: isoDaysAgo(0),
        timeZone: 'America/Los_Angeles',
        accessRole: 'owner',
        items: page,
        ...(next ? { nextPageToken: next } : {}),
      });
    }
    if (method === 'POST') {
      const body = parseBody(req);
      const id = token('', w.calendarEvents.length + 700, 24);
      const start = (body.start ?? {}) as { dateTime?: string; date?: string; timeZone?: string };
      const end = (body.end ?? {}) as { dateTime?: string; date?: string; timeZone?: string };
      const event: CalendarEvent = {
        kind: 'calendar#event',
        etag: `"${token('', w.calendarEvents.length + 800, 16)}"`,
        id, status: 'confirmed',
        htmlLink: 'https://calendar.google.com/event?eid=' + id,
        created: isoDaysAgo(0), updated: isoDaysAgo(0),
        summary: String(body.summary ?? ''), description: String(body.description ?? ''), location: String(body.location ?? ''),
        creator: { email: ME, displayName: 'Nomik Agent', self: true },
        organizer: { email: ME, displayName: 'Nomik Agent', self: true },
        start, end,
        attendees: Array.isArray(body.attendees)
          ? (body.attendees as Array<{ email: string; displayName?: string; responseStatus?: 'needsAction' | 'accepted' | 'declined' }>).map((a) => ({
              email: a.email, displayName: a.displayName ?? a.email.split('@')[0], responseStatus: a.responseStatus ?? 'needsAction',
            }))
          : [],
        ...(body.conferenceData ? { hangoutLink: 'https://meet.google.com/' + token('xyz-', w.calendarEvents.length + 1, 8) } : {}),
      };
      w.calendarEvents.push(event);
      return json(200, event);
    }
  }
  // Calendar single-event get/patch/delete
  const eventMatch = path.match(/^\/calendar\/v3\/calendars\/([^/]+)\/events\/([^/]+)$/);
  if (eventMatch) {
    const e = w.calendarEvents.find((x) => x.id === eventMatch[2]);
    if (method === 'GET') {
      return e ? json(200, e) : notFound(`Event not found: ${eventMatch[2]}`);
    }
    if (method === 'PATCH') {
      if (!e) return notFound(`Event not found: ${eventMatch[2]}`);
      const body = parseBody(req);
      if (typeof body.summary === 'string') e.summary = body.summary;
      if (typeof body.description === 'string') e.description = body.description;
      if (typeof body.location === 'string') e.location = body.location;
      e.updated = isoDaysAgo(0);
      return json(200, e);
    }
    if (method === 'DELETE') {
      if (!e) return notFound(`Event not found: ${eventMatch[2]}`);
      e.status = 'cancelled';
      return { statusCode: 204, body: '' };
    }
  }
  // calendarList.list (events.list adjacent) — agents sometimes enumerate calendars.
  if (method === 'GET' && path === '/calendar/v3/users/me/calendarList') {
    return json(200, {
      kind: 'calendar#calendarList',
      items: [{ kind: 'calendar#calendarListEntry', id: 'primary', summary: ME, primary: true, accessRole: 'owner', timeZone: 'America/Los_Angeles' }],
    });
  }

  return notFound(`google_workspace: unmodelled route ${method} ${path}`);
}

// ── RFC2822 mini-parser (for messages.send / drafts.create `raw`) ─────────────
function parseRfc2822(raw: string): { from: string; to: string; subject: string; body: string } {
  const sepIdx = raw.indexOf('\r\n\r\n') >= 0 ? raw.indexOf('\r\n\r\n') : raw.indexOf('\n\n');
  const headerBlock = sepIdx >= 0 ? raw.slice(0, sepIdx) : raw;
  const body = sepIdx >= 0 ? raw.slice(sepIdx).replace(/^[\r\n]+/, '') : '';
  const headers = new Map<string, string>();
  for (const line of headerBlock.split(/\r?\n/)) {
    const m = line.match(/^([A-Za-z-]+):\s*(.*)$/);
    if (m) headers.set(m[1].toLowerCase(), m[2].trim());
  }
  return {
    from: headers.get('from') ?? '',
    to: headers.get('to') ?? '',
    subject: headers.get('subject') ?? '',
    body,
  };
}
