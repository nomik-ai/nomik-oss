// Pluggable email sender — every service uses this one entrypoint.
//
// Why this lives in @nomik/platform:
//   - the verify-email + password-reset flow (accounts-api) and the workspace-
//     invite flow (workspaces-api) both need to send mail; one shared sender
//     keeps the from-address + provider selection in one place and prevents
//     three half-built sender stacks.
//
// Providers:
//   - DevConsoleProvider (default): pretty-prints the message to stdout. In
//     dev this IS the send — the log line is the artifact. Never throws.
//   - ResendProvider: real provider (https://resend.com). Fail-LOUD: any
//     non-2xx HTTP from Resend throws so the caller decides what to do.
//   - CaptureProvider: in-memory test outbox.
//
// Attachments: any EmailMessage may carry `attachments` (filename + bytes).
// Resend base64-encodes them inline; dev-console notes filename + size. This
// is what lets the invoicing engine email a branded PDF through the one pipe.
//
// Two send entrypoints:
//   - sendEmail(msg)            — low-level. Raw subject + body (+ html?).
//   - sendTemplated({to, template, props}) — preferred. Renders the typed
//     template, hands off to sendEmail. Most call sites should use this.
//
// Two optional hooks (installed via setSuppressionCheck / setIdempotencyStore):
//   - SuppressionCheck   — if the recipient is on the bounce/complaint list,
//                          sendEmail throws BEFORE the provider call.
//   - IdempotencyStore   — if msg.idempotencyKey is set, the store
//                          atomically reserves the key. If it was reserved
//                          earlier, sendEmail returns without dispatching
//                          (no-op replay).
// Hooks are fail-OPEN: if an attached hook throws, we log and proceed with
// the send. Failing closed here would let one Redis blip take signup offline.
//
// Configuration:
//   EMAIL_PROVIDER     - 'dev-console' (default) | 'resend'
//   EMAIL_FROM         - From-address; falls back to 'no-reply@localhost'
//   RESEND_API_KEY     - required when EMAIL_PROVIDER=resend
//   EMAIL_CAPTURE_FILE - optional; if set, every successfully sent message is
//                        also appended as one JSON line to this path. Used by
//                        the email-flow HTTP round-trip test to recover the
//                        verify / password-reset tokens out-of-band. NOT for
//                        production use — it's a write-side observer.
//
// Tests can override the provider via setEmailProvider() (CaptureProvider
// drains in-memory messages for assertions); see test/email-flow-test.mjs.

import { appendFileSync } from 'node:fs';
import { renderTemplate, type TemplateMap, type TemplateName } from './templates';

// A binary attachment (e.g. an invoice PDF). Carried by value — Resend
// base64-encodes the bytes inline; the dev-console provider just notes it.
export interface EmailAttachment {
  readonly filename: string;
  readonly content: Uint8Array;
  // MIME type, e.g. 'application/pdf'. Optional — Resend infers from filename.
  readonly contentType?: string;
}

export interface EmailMessage {
  readonly to: string;
  readonly subject: string;
  readonly body: string;
  readonly html?: string;
  readonly replyTo?: string;
  // Optional dedupe key. When set AND an IdempotencyStore is attached, a
  // duplicate send within the store's TTL is a silent no-op. Format is the
  // caller's choice — typical shape: `verify:<userId>:<tokenSuffix>`.
  readonly idempotencyKey?: string;
  // Optional binary attachments (e.g. an invoice PDF). Resend sends them
  // base64-encoded inline; dev-console notes filename + byte count.
  readonly attachments?: readonly EmailAttachment[];
}

export interface SentEmail extends EmailMessage {
  readonly from: string;
}

export interface EmailProvider {
  send(msg: SentEmail): Promise<void>;
}

export interface SuppressionCheck {
  // Returns true if the address should NOT be sent to (hard bounce, complaint).
  isSuppressed(email: string): Promise<boolean>;
}

export interface IdempotencyStore {
  // Atomically reserve the key for `ttlSeconds`. Returns true on first-write
  // (caller should proceed with the send), false on replay (caller skips).
  reserve(key: string, ttlSeconds: number): Promise<boolean>;
  // Optional — release any underlying connection on service shutdown.
  // Implementations holding a Redis client (RedisIdempotencyStore) implement
  // this so SIGTERM-time drain doesn't leak the socket.
  close?(): Promise<void>;
}

const DEFAULT_FROM = 'no-reply@localhost';
const DEFAULT_IDEMPOTENCY_TTL_SECONDS = 24 * 60 * 60; // 24h covers token-TTL replays

export class DevConsoleProvider implements EmailProvider {
  async send(msg: SentEmail): Promise<void> {
    const bar = '─'.repeat(60);
    const replyLine = msg.replyTo ? `Reply-To: ${msg.replyTo}\n` : '';
    const htmlNote = msg.html ? `[html body: ${msg.html.length} bytes]\n${bar}\n` : '';
    const attachNote = msg.attachments?.length
      ? `Attachments: ${msg.attachments.map((a) => `${a.filename} (${a.content.length}B)`).join(', ')}\n${bar}\n`
      : '';
    // One stdout write so log collectors don't interleave with sibling lines.
    process.stdout.write(
      `\n${bar}\n📧 EMAIL [dev-console]\nFrom:    ${msg.from}\nTo:      ${msg.to}\nSubject: ${msg.subject}\n${replyLine}${bar}\n${msg.body}\n${bar}\n${htmlNote}${attachNote}\n`
    );
  }
}

export class ResendProvider implements EmailProvider {
  constructor(private readonly apiKey: string) {}

  async send(msg: SentEmail): Promise<void> {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        from: msg.from,
        to: msg.to,
        subject: msg.subject,
        text: msg.body,
        ...(msg.html ? { html: msg.html } : {}),
        ...(msg.replyTo ? { reply_to: msg.replyTo } : {}),
        ...(msg.attachments?.length
          ? {
              attachments: msg.attachments.map((a) => ({
                filename: a.filename,
                content: Buffer.from(a.content).toString('base64'),
                ...(a.contentType ? { content_type: a.contentType } : {})
              }))
            }
          : {})
      })
    });
    if (!res.ok) {
      let detail = '';
      try { detail = await res.text(); } catch { /* ignore */ }
      throw new Error(`ResendProvider: ${res.status} ${res.statusText} ${detail}`.trim());
    }
  }
}

export class CaptureProvider implements EmailProvider {
  readonly outbox: SentEmail[] = [];
  async send(msg: SentEmail): Promise<void> {
    this.outbox.push(msg);
  }
  drain(): SentEmail[] {
    const drained = this.outbox.slice();
    this.outbox.length = 0;
    return drained;
  }
}

let overrideProvider: EmailProvider | null = null;
let cachedProvider: EmailProvider | null = null;
let cachedKey = '';
let suppressionCheck: SuppressionCheck | null = null;
let idempotencyStore: IdempotencyStore | null = null;

// Test/runtime override. Pass `null` to clear and fall back to env selection.
export function setEmailProvider(p: EmailProvider | null): void {
  overrideProvider = p;
  cachedProvider = null;
  cachedKey = '';
}

// Install the suppression check. Concrete impl lives in
// services/accounts-api/src/infrastructure/email/PostgresSuppressionList.ts
// and is wired at service bootstrap. Pass `null` to disable.
export function setSuppressionCheck(s: SuppressionCheck | null): void {
  suppressionCheck = s;
}

// Install the idempotency store. Concrete impl is in
// `./idempotency.ts` (Redis-backed). Pass `null` to disable.
export function setIdempotencyStore(s: IdempotencyStore | null): void {
  idempotencyStore = s;
}

// Drain the installed idempotency store and clear the slot. Services call
// this from their installGracefulShutdown onDrain so a SIGTERM closes the
// Redis socket cleanly instead of being severed by process.exit. No-op when
// no store is installed or the store doesn't implement close().
export async function closeIdempotencyStore(): Promise<void> {
  const s = idempotencyStore;
  idempotencyStore = null;
  if (s?.close) {
    try { await s.close(); } catch { /* best-effort drain */ }
  }
}

function resolveProvider(): EmailProvider {
  if (overrideProvider) return overrideProvider;
  const name = (process.env.EMAIL_PROVIDER || 'dev-console').trim().toLowerCase();
  const key = `${name}:${process.env.RESEND_API_KEY || ''}`;
  if (cachedProvider && cachedKey === key) return cachedProvider;
  cachedKey = key;
  if (name === 'resend') {
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) throw new Error('EMAIL_PROVIDER=resend requires RESEND_API_KEY');
    cachedProvider = new ResendProvider(apiKey);
  } else if (name === 'dev-console' || name === 'console' || name === 'dev') {
    cachedProvider = new DevConsoleProvider();
  } else {
    throw new Error(`Unknown EMAIL_PROVIDER: ${name} (expected 'dev-console' or 'resend')`);
  }
  return cachedProvider;
}

export class EmailSuppressedError extends Error {
  constructor(public readonly recipient: string) {
    super(`sendEmail: recipient '${recipient}' is on the suppression list`);
    this.name = 'EmailSuppressedError';
  }
}

export async function sendEmail(msg: EmailMessage): Promise<void> {
  if (!msg.to || !msg.subject || !msg.body) {
    throw new Error('sendEmail: to / subject / body are all required');
  }

  // Suppression: hard-bounced or complained addresses must not be re-sent.
  // Hook is fail-OPEN — a broken suppression DB shouldn't take signup offline.
  if (suppressionCheck) {
    try {
      if (await suppressionCheck.isSuppressed(msg.to)) {
        throw new EmailSuppressedError(msg.to);
      }
    } catch (err) {
      if (err instanceof EmailSuppressedError) throw err;
      // Log via stderr — DevConsole stdout is the email artifact itself.
      process.stderr.write(
        `[email] suppression check failed (fail-open, send proceeds): ${err instanceof Error ? err.message : String(err)}\n`
      );
    }
  }

  // Idempotency: if the caller passed an idempotencyKey AND a store is wired,
  // reserve it. Replay returns silently (callers needn't distinguish).
  if (msg.idempotencyKey && idempotencyStore) {
    try {
      const fresh = await idempotencyStore.reserve(msg.idempotencyKey, DEFAULT_IDEMPOTENCY_TTL_SECONDS);
      if (!fresh) return;
    } catch (err) {
      process.stderr.write(
        `[email] idempotency store failed (fail-open, send proceeds): ${err instanceof Error ? err.message : String(err)}\n`
      );
    }
  }

  const from = process.env.EMAIL_FROM || DEFAULT_FROM;
  const sent: SentEmail = { ...msg, from };
  await resolveProvider().send(sent);
  // Append-after-send so a failed send doesn't show up in the capture file.
  const capturePath = process.env.EMAIL_CAPTURE_FILE;
  if (capturePath) {
    // Summarize attachments (filename + byte count) rather than dumping the
    // raw bytes — keeps the capture file one readable JSON line per message.
    const { attachments, ...rest } = sent;
    const record = attachments?.length
      ? { ...rest, attachments: attachments.map((a) => ({ filename: a.filename, bytes: a.content.length, contentType: a.contentType })) }
      : rest;
    appendFileSync(
      capturePath,
      JSON.stringify({ ts: new Date().toISOString(), ...record }) + '\n'
    );
  }
}

export interface SendTemplatedOptions<K extends TemplateName> {
  readonly to: string;
  readonly template: K;
  readonly props: TemplateMap[K];
  readonly replyTo?: string;
  readonly idempotencyKey?: string;
}

// Preferred entrypoint for application code. Renders the typed template
// (subject + html + text) and hands off to sendEmail. Failures propagate.
export async function sendTemplated<K extends TemplateName>(
  opts: SendTemplatedOptions<K>
): Promise<void> {
  const rendered = renderTemplate(opts.template, opts.props);
  await sendEmail({
    to: opts.to,
    subject: rendered.subject,
    body: rendered.text,
    html: rendered.html,
    ...(opts.replyTo ? { replyTo: opts.replyTo } : {}),
    ...(opts.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {})
  });
}

export { renderTemplate } from './templates';
export type {
  TemplateName,
  TemplateMap,
  RenderedEmail,
  VerifyEmailProps,
  PasswordResetProps,
  WorkspaceInviteExistingProps,
  WorkspaceInviteTokenProps,
  OwnerPromotionProps
} from './templates';
