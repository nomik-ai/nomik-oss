// WS-CONNECTORS-SDK — Google Workspace connector actions (full SDK passthrough).
//
// One OAuth grant unlocks three product surfaces (Gmail / Drive / Calendar) via
// googleapis, which already implements every method of each API. Rather than
// hand-wrap a curated slice, we expose ONE generic passthrough action per
// surface: the agent names the googleapis method path + its request object and
// the handler dispatches it. This yields 100% API coverage (developers.google.com
// Gmail v1 / Drive v3 / Calendar v3) with three tools instead of dozens, and a
// new googleapis method works the day it ships — no code change.
//
// The provider scopes granted at connect time (registry.ts) are the real
// capability cap: gmail.send + gmail.modify + drive + calendar. A method needing
// a scope we didn't request (e.g. gmail.settings.*) fails at Google and surfaces
// as `external-error` — the agent reads the message and adapts.

import { z } from 'zod';
import type { ConnectorActionDefinition } from '../../types';
import { makeSdkPassthroughAction, type SdkPassthroughInput } from '../../sdkPassthrough';
import { getGoogleWorkspaceClient } from './client';
import { buildDeliverPayload, type DocumentFetchSpec } from '../../documentDelivery';

// Native Google-doc types can't be downloaded as bytes — they must be EXPORTED to a
// concrete format (Docs/Slides → PDF, Sheets → XLSX). Everything else downloads as-is.
const GOOGLE_EXPORT: Record<string, [string, string]> = {
  'application/vnd.google-apps.document': ['application/pdf', 'pdf'],
  'application/vnd.google-apps.presentation': ['application/pdf', 'pdf'],
  'application/vnd.google-apps.spreadsheet': ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'xlsx'],
  'application/vnd.google-apps.drawing': ['image/png', 'png'],
};

// Google Workspace inherits the UNIVERSAL read/write split from
// resolveRiskCategory (risk.ts): reads (list/get/search/query/etc.) → null
// = free; writes (send/create/update/delete) → 'outbound' from CONNECTOR_RISK.
// No per-action wiring needed for the split itself; this comment exists so
// future maintainers know NOT to re-add a per-action classifier here.

// REQUIRED-KEY refinements per googleapis surface — Gmail's users.* methods
// all need `userId`; Calendar's most methods need `calendarId`; Drive's
// most methods need `fileId`. We surface a clear platform-side validation
// error when the agent omits these (instead of letting the provider return a
// vague "Missing required parameters: X" external-error that the agent has
// to decode). Returns null when input is OK; an error string to reject.
function requireUserIdForUsersMethods(input: SdkPassthroughInput): string | null {
  if (!input.method.startsWith('users.')) return null;
  const params = input.params as { userId?: unknown } | undefined;
  if (params && typeof params.userId === 'string' && params.userId.length > 0) return null;
  return `gmail_api: method "${input.method}" requires params.userId (use "me" for the authenticated user, e.g. params: {userId: "me", ...}).`;
}
function requireFileIdForDriveScopedMethods(input: SdkPassthroughInput): string | null {
  // files.get/update/copy/delete/export and revisions.*/comments.*/replies.*
  // all need fileId. files.list/create/generateIds, drives.list, about.get,
  // permissions.list (when listing all) do NOT — they're query/list endpoints.
  const fileIdRequiredFiles =
    ['files.get', 'files.update', 'files.copy', 'files.delete', 'files.export', 'files.emptyTrash', 'files.watch'].includes(input.method);
  const needsFileId =
    fileIdRequiredFiles ||
    input.method.startsWith('revisions.') ||
    input.method.startsWith('comments.') ||
    input.method.startsWith('replies.') ||
    // permissions.* writes need fileId; list also takes fileId per Drive v3 docs.
    (input.method.startsWith('permissions.') && input.method !== 'permissions');
  if (!needsFileId) return null;
  const params = input.params as { fileId?: unknown } | undefined;
  if (params && typeof params.fileId === 'string' && params.fileId.length > 0) return null;
  return `drive_api: method "${input.method}" requires params.fileId (the Drive file id, e.g. params: {fileId: "<id>", ...}).`;
}
function requireCalendarIdForCalendarMethods(input: SdkPassthroughInput): string | null {
  // events.*, acl.*, calendars.get/patch/delete all need calendarId. events.list /
  // events.insert / events.quickAdd / events.get / events.patch / events.delete
  // / events.move / events.instances; acl.list / acl.insert / acl.delete /
  // acl.patch; calendars.get / calendars.patch / calendars.delete.
  const needsCalendarId =
    input.method.startsWith('events.') ||
    input.method.startsWith('acl.') ||
    ['calendars.get', 'calendars.patch', 'calendars.delete', 'calendars.clear'].includes(input.method);
  if (!needsCalendarId) return null;
  const params = input.params as { calendarId?: unknown } | undefined;
  if (params && typeof params.calendarId === 'string' && params.calendarId.length > 0) return null;
  return `calendar_api: method "${input.method}" requires params.calendarId (use "primary" for the main calendar, e.g. params: {calendarId: "primary", ...}).`;
}

// googleapis methods return a GaxiosResponse envelope — the payload is `.data`.
const unwrapData = (raw: unknown): unknown =>
  raw && typeof raw === 'object' && 'data' in raw ? (raw as { data: unknown }).data : raw;

// Company-wide (domain-wide delegation) connections can act as ANY user in the
// org. `as_user` picks whose mailbox/calendar/drive this call runs against;
// it's ignored for single-user OAuth connections (which can only act as the one
// consenting user). Merged into each surface's passthrough input via `extraInput`.
const gwExtraInput = z.object({
  as_user: z
    .string()
    .email()
    .optional()
    .describe(
      'Company-wide (domain-wide delegation) connections only: act as THIS user’s mailbox/calendar/drive ' +
        '(e.g. "alice@yourco.com"). Defaults to the connection’s default mailbox. Ignored for single-user OAuth connections.',
    ),
});
const asUserOf = (input: unknown): string | undefined =>
  (input as { as_user?: string } | null)?.as_user;

// ── Gmail ──────────────────────────────────────────────────────────────────
export const gmailApiAction = makeSdkPassthroughAction({
  name: 'gmail_api',
  kind: 'google_workspace',
  description:
    'Call ANY Gmail API v1 method. `method` is the resource path on the Gmail client — e.g. ' +
    '"users.messages.list", "users.messages.get", "users.messages.send", "users.messages.modify", ' +
    '"users.drafts.create", "users.drafts.send", "users.threads.get", "users.threads.modify", ' +
    '"users.labels.list", "users.labels.create", "users.history.list", "users.getProfile", ' +
    '"users.messages.attachments.get", "users.settings.filters.create". `params` is the exact ' +
    'googleapis request object — almost always include userId:"me"; add query params and/or ' +
    'requestBody for writes. Examples — list unread: {method:"users.messages.list", params:{userId:"me", q:"is:unread", maxResults:20}}; ' +
    'send: {method:"users.messages.send", params:{userId:"me", requestBody:{raw:"<base64url RFC2822 message>"}}}; ' +
    'create draft: {method:"users.drafts.create", params:{userId:"me", requestBody:{message:{raw:"<base64url>"}}}}. ' +
    'Reference: developers.google.com/gmail/api/reference/rest.',
  getClient: (ctx, input) => getGoogleWorkspaceClient(ctx, asUserOf(input)).gmail,
  unwrap: unwrapData,
  extraInput: gwExtraInput,
  refineInput: requireUserIdForUsersMethods,
});

// ── Drive ──────────────────────────────────────────────────────────────────
export const driveApiAction = makeSdkPassthroughAction({
  name: 'drive_api',
  kind: 'google_workspace',
  description:
    'Call ANY Drive API v3 method. `method` is the resource path on the Drive client — e.g. ' +
    '"files.list", "files.get", "files.create", "files.update", "files.copy", "files.delete", ' +
    '"files.export", "files.generateIds", "permissions.create", "permissions.list", "permissions.delete", ' +
    '"comments.create", "comments.list", "replies.create", "revisions.list", "drives.list", "about.get". ' +
    '`params` is the googleapis request object; for reads set `fields` to project only what you need. ' +
    'Examples — search: {method:"files.list", params:{q:"name contains \'budget\'", fields:"files(id,name,mimeType,webViewLink)"}}; ' +
    'create folder: {method:"files.create", params:{requestBody:{name:"Reports", mimeType:"application/vnd.google-apps.folder"}}}; ' +
    'share: {method:"permissions.create", params:{fileId:"<id>", requestBody:{role:"reader", type:"user", emailAddress:"a@b.com"}}}. ' +
    'Avoid alt:"media" downloads of large files — they return raw bytes into context. ' +
    'Reference: developers.google.com/drive/api/reference/rest/v3.',
  getClient: (ctx, input) => getGoogleWorkspaceClient(ctx, asUserOf(input)).drive,
  unwrap: unwrapData,
  extraInput: gwExtraInput,
  refineInput: requireFileIdForDriveScopedMethods,
});

// ── Calendar ─────────────────────────────────────────────────────────────────
export const calendarApiAction = makeSdkPassthroughAction({
  name: 'calendar_api',
  kind: 'google_workspace',
  description:
    'Call ANY Calendar API v3 method. `method` is the resource path on the Calendar client — e.g. ' +
    '"events.list", "events.get", "events.insert", "events.patch", "events.delete", "events.quickAdd", ' +
    '"events.move", "events.instances", "calendars.get", "calendars.insert", "calendarList.list", ' +
    '"acl.list", "acl.insert", "freebusy.query", "settings.list", "colors.get". `params` is the ' +
    'googleapis request object — most methods need calendarId (use "primary" for the main calendar). ' +
    'Examples — quick add: {method:"events.quickAdd", params:{calendarId:"primary", text:"Lunch with Sam tomorrow 1pm"}}; ' +
    'list upcoming: {method:"events.list", params:{calendarId:"primary", timeMin:"<ISO8601>", singleEvents:true, orderBy:"startTime", maxResults:25}}; ' +
    'create with Meet: {method:"events.insert", params:{calendarId:"primary", conferenceDataVersion:1, requestBody:{summary:"Sync", start:{dateTime:"<ISO>"}, end:{dateTime:"<ISO>"}, conferenceData:{createRequest:{requestId:"x", conferenceSolutionKey:{type:"hangoutsMeet"}}}}}}. ' +
    'Reference: developers.google.com/calendar/api/v3/reference.',
  getClient: (ctx, input) => getGoogleWorkspaceClient(ctx, asUserOf(input)).calendar,
  unwrap: unwrapData,
  extraInput: gwExtraInput,
  refineInput: requireCalendarIdForCalendarMethods,
});

// ── DELIVER-CONTRACT: download a Drive file (reference impl of the doc deliver path) ──
// Returns { documentId, filename, mimeType, sizeBytes, url } (NOT the content). The agent's
// download tool fetches `url` → the byte-route re-dispatches the SDK byte-fetch encoded in
// the ref (files.get?alt=media for binary files; files.export for native Google docs) →
// streams the bytes → the agent READS them. Server delivers, agent reads. (documentDelivery.ts)
export const driveDownloadFileAction: ConnectorActionDefinition = {
  name: 'drive_download_file',
  description:
    'Download a Google Drive file by its fileId — DELIVERS the file to you (returns {documentId, filename, mimeType, sizeBytes, url}); then READ it yourself by fetching the url (the server does not read the content). Native Google Docs/Sheets/Slides are exported (PDF/XLSX); other files download as-is. Read-only.',
  inputSchema: z.object({ fileId: z.string().min(1) }).strict() as ConnectorActionDefinition['inputSchema'],
  handler: async (rawInput, ctx) => {
    const input = rawInput as { fileId: string };
    const drive = getGoogleWorkspaceClient(ctx, undefined).drive;
    const meta = await drive.files.get({ fileId: input.fileId, fields: 'name,mimeType,size', supportsAllDrives: true });
    const m = (meta as { data?: { name?: string; mimeType?: string; size?: string } }).data ?? {};
    const srcMime = m.mimeType ?? 'application/octet-stream';
    const exp = GOOGLE_EXPORT[srcMime];
    let filename = m.name ?? input.fileId;
    let mimeType = srcMime;
    let fetch: DocumentFetchSpec;
    if (exp) {
      // native Google doc → export to a concrete format
      mimeType = exp[0];
      filename = `${filename}.${exp[1]}`;
      fetch = { action: 'drive_api', method: 'files.export', params: { fileId: input.fileId, mimeType: exp[0] } };
    } else {
      fetch = { action: 'drive_api', method: 'files.get', params: { fileId: input.fileId, alt: 'media', supportsAllDrives: true } };
    }
    const payload = buildDeliverPayload({
      workspaceId: ctx.workspaceId,
      kind: 'google_workspace',
      bindingId: ctx.bindingId,
      filename,
      mimeType,
      sizeBytes: Number(m.size ?? 0),
      fetch,
    });
    return { data: payload };
  },
};

// DELIVER-CONTRACT: download a Gmail attachment (2nd reference; same deliver path as Drive).
// The agent gets {messageId, attachmentId, filename, mimeType} from a message's parts (via
// gmail_api messages.get), then calls this to DELIVER the attachment; the byte-route
// re-dispatches users.messages.attachments.get (returns {data: base64url, size}) → streams.
export const gmailDownloadAttachmentAction: ConnectorActionDefinition = {
  name: 'gmail_download_attachment',
  description:
    'Download a Gmail attachment — DELIVERS the file (returns {documentId, filename, mimeType, sizeBytes, url}); then READ it yourself by fetching the url (the server does not read the content). Get messageId + attachmentId + filename from the message parts first (gmail_api messages.get, payload.parts[].body.attachmentId + filename + mimeType). Read-only.',
  inputSchema: z.object({
    messageId: z.string().min(1),
    attachmentId: z.string().min(1),
    filename: z.string().min(1),
    mimeType: z.string().optional(),
    userId: z.string().optional(),
  }).strict() as ConnectorActionDefinition['inputSchema'],
  handler: async (rawInput, _ctx) => {
    const input = rawInput as { messageId: string; attachmentId: string; filename: string; mimeType?: string; userId?: string };
    const userId = input.userId ?? 'me';
    const payload = buildDeliverPayload({
      workspaceId: _ctx.workspaceId,
      kind: 'google_workspace',
      bindingId: _ctx.bindingId,
      filename: input.filename,
      mimeType: input.mimeType ?? 'application/octet-stream',
      sizeBytes: 0, // unknown until fetched; the byte-route streams the real size
      fetch: { action: 'gmail_api', method: 'users.messages.attachments.get', params: { userId, messageId: input.messageId, id: input.attachmentId } },
    });
    return { data: payload };
  },
};

// ERGONOMIC WRAPPER — the Gmail API only accepts a base64url RFC2822 blob in
// `message.raw`; neither the API nor the googleapis SDK builds the MIME for you.
// That friction makes a stochastic agent route around "draft in Gmail" to a local
// file. This curated action takes plain {to, subject, body} and builds the MIME +
// base64 server-side, so drafting is the low-effort path. Same wrap-the-passthrough
// pattern as gmail_download_attachment / drive_download_file above.
// CR-easier-email-draft-action (2026-06-05).
function rfc2822(to: string, subject: string, body: string, cc?: string, bcc?: string): string {
  const headers = [
    `To: ${to}`,
    cc ? `Cc: ${cc}` : null,
    bcc ? `Bcc: ${bcc}` : null,
    `Subject: ${subject}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: 8bit',
  ].filter(Boolean).join('\r\n');
  return Buffer.from(`${headers}\r\n\r\n${body}`, 'utf8').toString('base64url');
}
interface MimeAttachment { filename: string; mimeType: string; contentB64: string }
// Build a multipart/mixed RFC2822 message (text body + base64 attachment parts) and base64url it.
// This is the part hand-rolling base64 makes painful — the whole point of draft_email's attachments.
function multipartRfc2822(to: string, subject: string, body: string, atts: MimeAttachment[], cc?: string, bcc?: string): string {
  const boundary = '=_nomik_mixed_boundary_=';
  const head = [
    `To: ${to}`, cc ? `Cc: ${cc}` : null, bcc ? `Bcc: ${bcc}` : null,
    `Subject: ${subject}`, 'MIME-Version: 1.0', `Content-Type: multipart/mixed; boundary="${boundary}"`,
  ].filter(Boolean).join('\r\n');
  const textPart = [`--${boundary}`, 'Content-Type: text/plain; charset="UTF-8"', 'Content-Transfer-Encoding: 8bit', '', body].join('\r\n');
  const attParts = atts.map((a) => [
    `--${boundary}`,
    `Content-Type: ${a.mimeType}; name="${a.filename}"`,
    `Content-Disposition: attachment; filename="${a.filename}"`,
    'Content-Transfer-Encoding: base64', '',
    (a.contentB64.match(/.{1,76}/g) ?? [a.contentB64]).join('\r\n'),
  ].join('\r\n')).join('\r\n');
  return Buffer.from(`${head}\r\n\r\n${textPart}\r\n${attParts}\r\n--${boundary}--\r\n`, 'utf8').toString('base64url');
}
export const gmailDraftEmailAction: ConnectorActionDefinition = {
  name: 'draft_email',
  description:
    'Create a Gmail DRAFT from plain fields — the EASY way to draft (the server builds the MIME, so you do NOT hand-build base64). Use this for "draft a reminder/email for review" instead of gmail_api users.drafts.create. It SAVES a draft only; it does NOT send (sending is a separate gated step). ' +
    'To ATTACH a file, pass `attachments` — either a Drive file by id ({filename, driveFileId}) and the server fetches its bytes, or raw bytes ({filename, mimeType, contentBase64}); the server builds the multipart MIME for you. ' +
    'Params: {to, subject, body, cc?, bcc?, attachments?, as_user?}. Returns {draftId, to, subject, attachments:[{filename, sizeBytes}]}.',
  inputSchema: z.object({
    to: z.string().min(3).describe('recipient email, e.g. "ap@acme.io"'),
    subject: z.string().min(1),
    body: z.string().min(1).describe('plain-text body'),
    cc: z.string().optional(),
    bcc: z.string().optional(),
    attachments: z.array(z.object({
      filename: z.string().min(1),
      driveFileId: z.string().optional().describe('attach a Drive file by id (server fetches the bytes)'),
      contentBase64: z.string().optional().describe('OR attach raw bytes directly (base64)'),
      mimeType: z.string().optional(),
    }).strict()).optional().describe('files to attach; each is a Drive file id OR base64 bytes'),
    as_user: z.string().email().optional().describe('domain-wide-delegation connections only — whose mailbox to draft in'),
    userId: z.string().optional(),
  }).strict() as ConnectorActionDefinition['inputSchema'],
  // A DRAFT produces no external effect (nothing is sent) → free/ungated. Sending is the gated step.
  classifyRisk: () => null,
  handler: async (rawInput, ctx) => {
    const input = rawInput as {
      to: string; subject: string; body: string; cc?: string; bcc?: string; as_user?: string; userId?: string;
      attachments?: Array<{ filename: string; driveFileId?: string; contentBase64?: string; mimeType?: string }>;
    };
    const userId = input.userId ?? 'me';
    const clients = getGoogleWorkspaceClient(ctx, input.as_user);
    const resolved: MimeAttachment[] = [];
    for (const a of input.attachments ?? []) {
      let contentB64: string | undefined;
      let mimeType = a.mimeType ?? 'application/octet-stream';
      if (typeof a.contentBase64 === 'string' && a.contentBase64) {
        contentB64 = a.contentBase64;
      } else if (typeof a.driveFileId === 'string' && a.driveFileId) {
        const meta = unwrapData(await clients.drive.files.get({ fileId: a.driveFileId, fields: 'mimeType' })) as { mimeType?: string } | undefined;
        const media = await clients.drive.files.get({ fileId: a.driveFileId, alt: 'media' }, { responseType: 'arraybuffer' });
        contentB64 = Buffer.from(unwrapData(media) as ArrayBuffer).toString('base64');
        if (!a.mimeType && meta?.mimeType) mimeType = meta.mimeType;
      } else {
        throw new Error(`draft_email: attachment "${a.filename}" needs either driveFileId or contentBase64`);
      }
      resolved.push({ filename: a.filename, mimeType, contentB64 });
    }
    const raw = resolved.length
      ? multipartRfc2822(input.to, input.subject, input.body, resolved, input.cc, input.bcc)
      : rfc2822(input.to, input.subject, input.body, input.cc, input.bcc);
    const gmail = clients.gmail;
    const res = await gmail.users.drafts.create({ userId, requestBody: { message: { raw } } });
    const data = unwrapData(res) as { id?: string; message?: { id?: string } } | undefined;
    return { data: {
      draftId: data?.id ?? null, messageId: data?.message?.id ?? null, to: input.to, subject: input.subject,
      attachments: resolved.map((r) => ({ filename: r.filename, sizeBytes: Buffer.from(r.contentB64, 'base64').length })),
      status: 'draft_created',
    } };
  },
};

export const googleWorkspaceActions: ReadonlyArray<ConnectorActionDefinition> = Object.freeze([
  gmailApiAction as ConnectorActionDefinition,
  driveApiAction as ConnectorActionDefinition,
  calendarApiAction as ConnectorActionDefinition,
  driveDownloadFileAction,
  gmailDownloadAttachmentAction,
  gmailDraftEmailAction,
]);
