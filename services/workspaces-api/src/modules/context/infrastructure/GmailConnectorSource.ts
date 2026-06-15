// 🟡 INFRASTRUCTURE LAYER — B0 Context Genesis: the real GmailSource over a connector binding.
//
// Reuses the already-connected `google_workspace` binding (NO new OAuth): vault → decrypt →
// authed Gmail client, then implements the GmailSource port the sweep job depends on. Metadata
// is fetched via Gmail's BATCH endpoint (≤50 gets per round-trip, backoff on 429/5xx) — the
// performance path on a 15-year mailbox. `getBody` is STAGED: it refuses unless the binding holds
// a body-read scope (readonly/modify), surfacing ScopeEscalationRequired so the job re-asks (§7.1).
//
// A clean re-implementation of `scripts/genesis-engine.mjs` loadGmailClient + batchGetChunk —
// the POC proved the algorithm; this is the architected, typed, binding-native version.

import { google } from 'googleapis';
import type { gmail_v1 } from 'googleapis';
import { Database, decryptSecretMulti } from '@nomik/platform';
import type { Logger } from 'winston';
import { connectorVaultAadCandidates } from '../../connectors/vaultAad';
import { GMAIL_READONLY_SCOPE } from '../domain/sweep';
import type { MessageMeta } from '../domain/sweep';
import { ScopeEscalationRequired, type GmailSource, type GmailProfile, type MessageIdPage } from '../application/GmailSource';
import type { AttachmentMeta } from '../domain/attachment';

const GMAIL_MODIFY_SCOPE = 'https://www.googleapis.com/auth/gmail.modify';
const METADATA_HEADERS = ['From', 'To', 'Cc', 'Reply-To', 'Subject', 'Date', 'Message-ID', 'List-Id', 'List-Unsubscribe', 'In-Reply-To', 'References', 'Authentication-Results', 'ARC-Authentication-Results', 'Auto-Submitted', 'Precedence', 'X-Auto-Response-Suppress'];
const BATCH_BOUNDARY = 'genesis_batch';
const sleep = (n: number): Promise<void> => new Promise((r) => setTimeout(r, n));

/** Is a Gmail/Gaxios error worth retrying? 429 (rateLimitExceeded — "Queries per minute per user"),
 *  any 5xx, and a 403 whose reason is a rate/quota limit (NOT a permission denial). Quota errors that
 *  carry only a message (no status) are caught by the text match. Pure. */
export function isRetryableGmailError(err: unknown): boolean {
  const e = err as { code?: unknown; status?: unknown; message?: string; response?: { status?: number; data?: { error?: { status?: string; errors?: { reason?: string }[] } } } };
  const status = Number(e?.response?.status ?? e?.status ?? (typeof e?.code === 'number' ? e.code : NaN));
  if (status === 429) return true;
  if (status >= 500 && status < 600) return true;
  const blob = `${(e?.response?.data?.error?.errors ?? []).map((x) => x.reason ?? '').join(' ')} ${e?.response?.data?.error?.status ?? ''} ${e?.message ?? ''}`.toLowerCase();
  if (status === 403) return /rate|quota|exceeded|resource_exhausted/.test(blob);
  if (Number.isNaN(status)) return /\b429\b|rate.?limit|quota|exceeded|resource_exhausted/.test(blob);
  return false;
}

/** A `Retry-After` header (seconds) → ms, if present. */
function retryAfterMs(err: unknown): number | null {
  const h = (err as { response?: { headers?: Record<string, string> } })?.response?.headers?.['retry-after'];
  const secs = h ? Number(h) : NaN;
  return Number.isFinite(secs) && secs > 0 ? Math.min(60_000, secs * 1000) : null;
}

/** Run a Gmail API call with exponential backoff on rate-limit/quota/5xx. Backoff caps at 60s so it can
 *  ride out a per-MINUTE quota window (which resets ~every 60s); honors Retry-After when Gmail sends it.
 *  baseMs is injectable so tests don't actually wait. Non-retryable errors (auth, 404, …) rethrow at once. */
export async function withGmailRetry<T>(fn: () => Promise<T>, opts: { tries?: number; baseMs?: number; logger?: Logger; label?: string } = {}): Promise<T> {
  const tries = opts.tries ?? 6;
  const baseMs = opts.baseMs ?? 1000;
  for (let attempt = 0; ; attempt++) {
    try { return await fn(); }
    catch (err) {
      if (!isRetryableGmailError(err) || attempt >= tries - 1) throw err;
      const backoff = retryAfterMs(err) ?? Math.min(60_000, baseMs * 2 ** attempt);
      opts.logger?.warn?.('context.gmail.rate_limited_retry', { label: opts.label, attempt: attempt + 1, backoffMs: backoff });
      await sleep(backoff);
    }
  }
}

interface AuthLike { getAccessToken(): Promise<string | { token?: string | null }> }

export interface GmailConnectorSourceDeps {
  gmail: gmail_v1.Gmail;
  auth: AuthLike;
  grantedScopes: readonly string[];
  logger?: Logger;
}

export class GmailConnectorSource implements GmailSource {
  private readonly gmail: gmail_v1.Gmail;
  private readonly auth: AuthLike;
  private readonly granted: readonly string[];
  private readonly logger?: Logger;

  constructor(deps: GmailConnectorSourceDeps) {
    this.gmail = deps.gmail;
    this.auth = deps.auth;
    // gmail.modify ⊇ gmail.readonly for READING, so a full-connector binding can deep-read too;
    // normalize so the job's `needsEscalation(granted, [readonly])` is correct without special-casing.
    const g = [...deps.grantedScopes];
    if ((g.includes(GMAIL_MODIFY_SCOPE) || g.includes(GMAIL_READONLY_SCOPE)) && !g.includes(GMAIL_READONLY_SCOPE)) g.push(GMAIL_READONLY_SCOPE);
    this.granted = g;
    this.logger = deps.logger;
  }

  grantedScopes(): readonly string[] { return this.granted; }

  async getProfile(): Promise<GmailProfile> {
    const { data } = await withGmailRetry(() => this.gmail.users.getProfile({ userId: 'me' }), { logger: this.logger, label: 'getProfile' });
    return {
      emailAddress: (data.emailAddress || '').toLowerCase(),
      messagesTotal: Number(data.messagesTotal || 0),
      threadsTotal: Number(data.threadsTotal || 0),
    };
  }

  async listMessageIds(opts: { query?: string; pageSize?: number; pageToken?: string }): Promise<MessageIdPage> {
    // Gmail REJECTS the `q` parameter under the `gmail.metadata` scope ("Metadata scope does not
    // support 'q'") — which is exactly the fast-pass scope. So on a metadata-only grant we list
    // newest-first WITHOUT a query and let the job bound the window by maxMessages; `q` (e.g.
    // newer_than:90d) is honored only once a body-read scope (readonly/modify) is held.
    const { data } = await withGmailRetry(() => this.gmail.users.messages.list({
      userId: 'me',
      q: this.canQuery() ? opts.query : undefined,
      maxResults: opts.pageSize ?? 500,
      pageToken: opts.pageToken,
    }), { logger: this.logger, label: 'messages.list' });
    return {
      ids: (data.messages || []).map((m) => m.id || '').filter(Boolean),
      nextPageToken: data.nextPageToken || undefined,
    };
  }

  /** Whether the grant permits Gmail search queries (the `q` param) — readonly/modify, not metadata. */
  private canQuery(): boolean {
    return this.granted.includes(GMAIL_READONLY_SCOPE) || this.granted.includes(GMAIL_MODIFY_SCOPE);
  }

  /** Headers-only, batched (≤50 per HTTP round-trip). NEVER reads a body. */
  async getMetadata(ids: readonly string[]): Promise<MessageMeta[]> {
    const out: MessageMeta[] = [];
    for (let i = 0; i < ids.length; i += 50) {
      const chunk = ids.slice(i, i + 50);
      const got = await this.batchMetadata(chunk);
      for (const m of got) out.push(this.toMeta(m));
    }
    return out;
  }

  /** A FULL body for one message — STAGED: refuses without a body-read scope (§7.1). */
  async getBody(id: string): Promise<string> {
    if (!this.granted.includes(GMAIL_READONLY_SCOPE) && !this.granted.includes(GMAIL_MODIFY_SCOPE)) {
      throw new ScopeEscalationRequired(GMAIL_READONLY_SCOPE);
    }
    const { data } = await withGmailRetry(() => this.gmail.users.messages.get({ userId: 'me', id, format: 'full' }), { logger: this.logger, label: 'messages.get(body)' });
    return extractBody(data) || data.snippet || '';
  }

  /** Enumerate a message's attachment parts (filename + mime + id + size) — STAGED behind the body-read
   *  scope (an attachment is body content, §7.1). The bytes are fetched separately, only for the few. */
  async listAttachments(messageId: string): Promise<AttachmentMeta[]> {
    if (!this.granted.includes(GMAIL_READONLY_SCOPE) && !this.granted.includes(GMAIL_MODIFY_SCOPE)) {
      throw new ScopeEscalationRequired(GMAIL_READONLY_SCOPE);
    }
    const { data } = await withGmailRetry(() => this.gmail.users.messages.get({ userId: 'me', id: messageId, format: 'full' }), { logger: this.logger, label: 'messages.get(attachments)' });
    const out: AttachmentMeta[] = [];
    const walk = (p: gmail_v1.Schema$MessagePart | undefined): void => {
      if (!p) return;
      if (p.filename && p.body?.attachmentId) out.push({ attachmentId: p.body.attachmentId, filename: p.filename, mimeType: p.mimeType || 'application/octet-stream', size: p.body.size || 0 });
      for (const c of p.parts || []) walk(c);
    };
    walk(data.payload);
    return out;
  }

  /** Fetch ONE attachment's bytes (base64url → Uint8Array). Transient — turned into facts, never warehoused. */
  async getAttachment(messageId: string, attachmentId: string): Promise<Uint8Array> {
    if (!this.granted.includes(GMAIL_READONLY_SCOPE) && !this.granted.includes(GMAIL_MODIFY_SCOPE)) {
      throw new ScopeEscalationRequired(GMAIL_READONLY_SCOPE);
    }
    const { data } = await withGmailRetry(() => this.gmail.users.messages.attachments.get({ userId: 'me', messageId, id: attachmentId }), { logger: this.logger, label: 'attachments.get' });
    return new Uint8Array(Buffer.from(data.data || '', 'base64url'));
  }

  // ── Gmail batch metadata (re-impl of genesis-engine batchGetChunk) ──────────────
  private async batchMetadata(ids: string[], tries = 6): Promise<gmail_v1.Schema$Message[]> {
    const qs = METADATA_HEADERS.map((h) => 'metadataHeaders=' + h).join('&');
    const body = ids.map((id, j) =>
      `--${BATCH_BOUNDARY}\r\nContent-Type: application/http\r\nContent-ID: ${j}\r\n\r\n` +
      `GET /gmail/v1/users/me/messages/${id}?format=metadata&${qs}\r\n`).join('') + `--${BATCH_BOUNDARY}--`;
    for (let attempt = 0; attempt < tries; attempt++) {
      const token = await this.accessToken();
      const res = await fetch('https://gmail.googleapis.com/batch/gmail/v1', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': `multipart/mixed; boundary=${BATCH_BOUNDARY}` },
        body,
      });
      // Backoff caps at 60s so a per-MINUTE quota window can reset (the old 8s cap couldn't ride it out).
      if ((res.status === 429 || res.status >= 500) && attempt < tries - 1) {
        const ra = Number(res.headers.get('retry-after'));
        await sleep(Number.isFinite(ra) && ra > 0 ? Math.min(60_000, ra * 1000) : Math.min(60_000, 1000 * 2 ** attempt));
        continue;
      }
      const text = await res.text();
      const mb = (res.headers.get('content-type') || '').match(/boundary=([^;]+)/);
      const parts = mb ? text.split('--' + mb[1].trim()) : [text];
      const messages: gmail_v1.Schema$Message[] = [];
      for (const part of parts) {
        const k = part.indexOf('{'); if (k < 0) continue;
        const e = part.lastIndexOf('}'); if (e < k) continue;
        try { const o = JSON.parse(part.slice(k, e + 1)) as gmail_v1.Schema$Message; if (o.payload || o.id) messages.push(o); }
        catch { this.logger?.debug?.('context.sweep.batch_subpart_parse_failed'); }
      }
      return messages;
    }
    return [];
  }

  private async accessToken(): Promise<string> {
    const t = await this.auth.getAccessToken();
    return typeof t === 'string' ? t : (t?.token || '');
  }

  private toMeta(m: gmail_v1.Schema$Message): MessageMeta {
    const headers: Record<string, string> = {};
    for (const h of m.payload?.headers || []) if (h.name && h.value) headers[h.name.toLowerCase()] = h.value;
    return {
      id: m.id || '',
      threadId: m.threadId || '',
      internalDate: m.internalDate ? Number(m.internalDate) : undefined,
      headers,
      snippet: m.snippet || undefined,
    };
  }
}

/** Decode the first text/plain part of a Gmail message (base64url). Never persisted — the sweep
 *  classifies then discards (the §7.2 "map, not a copy" floor). */
function extractBody(m: gmail_v1.Schema$Message): string {
  const walk = (p: gmail_v1.Schema$MessagePart | undefined, mime: string): string => {
    if (!p) return '';
    if (p.mimeType === mime && p.body?.data) return Buffer.from(p.body.data, 'base64').toString('utf8');
    for (const part of p.parts || []) { const t = walk(part, mime); if (t) return t; }
    return '';
  };
  // Prefer text/plain; fall back to text/html (the distiller strips the tags) so an HTML-only message
  // yields its real content, not just the snippet.
  return walk(m.payload, 'text/plain') || walk(m.payload, 'text/html');
}

/** Build a real GmailConnectorSource from an active binding: load the credential from the vault,
 *  decrypt it, construct the authed Google client, and read the granted scopes off the binding.
 *  Runs under the caller's RLS context (the binding row read is workspace-scoped). */
export async function createGmailConnectorSource(
  db: Database,
  workspaceId: string,
  bindingId: string,
  logger?: Logger,
): Promise<GmailConnectorSource> {
  const b = (await db.query<{ credentials_vault_ref: string | null; bound_principal_id: string | null; auth_mode: string; installed_for: Record<string, unknown> | null }>(
    `SELECT credentials_vault_ref, bound_principal_id, auth_mode, installed_for
       FROM workspace.connector_binding
      WHERE id = $1 AND kind = 'google_workspace'
        AND workspace_id = current_setting('app.current_workspace', true)::uuid
      LIMIT 1`,
    [bindingId],
  )).rows[0];
  if (!b?.credentials_vault_ref) throw new Error(`no usable google_workspace binding ${bindingId}`);

  const v = (await db.query<{ ciphertext: string | Buffer }>(
    `SELECT ciphertext FROM workspace.vault_secrets
      WHERE workspace_id = current_setting('app.current_workspace', true)::uuid AND key_name = $1 LIMIT 1`,
    [b.credentials_vault_ref],
  )).rows[0];
  if (!v) throw new Error(`vault row ${b.credentials_vault_ref} missing`);

  const wire = typeof v.ciphertext === 'string' ? v.ciphertext : v.ciphertext.toString('utf8');
  const cleartext = decryptSecretMulti(wire, connectorVaultAadCandidates({ workspaceId, bindingId, boundPrincipalId: b.bound_principal_id }));
  const cred = JSON.parse(cleartext) as { access_token?: string; refresh_token?: string; sa_key?: { client_email: string; private_key: string }; default_subject?: string };

  let auth: AuthLike & { getAccessToken(): Promise<string | { token?: string | null }> };
  if (cred.sa_key) {
    auth = new google.auth.JWT({ email: cred.sa_key.client_email, key: cred.sa_key.private_key, scopes: [GMAIL_READONLY_SCOPE], subject: cred.default_subject }) as unknown as AuthLike;
  } else {
    const oauth = new google.auth.OAuth2(process.env.GOOGLE_WORKSPACE_OAUTH_CLIENT_ID, process.env.GOOGLE_WORKSPACE_OAUTH_CLIENT_SECRET);
    oauth.setCredentials({ access_token: cred.access_token, refresh_token: cred.refresh_token });
    auth = oauth as unknown as AuthLike;
  }
  const gmail = google.gmail({ version: 'v1', auth: auth as never });

  // Granted scopes from the binding's install snapshot; a legacy binding (no staged record)
  // consented to the full connector grant (gmail.modify ⊇ read) — default to that.
  const installed = (b.installed_for ?? {}) as { grantedScopes?: unknown };
  const grantedScopes = Array.isArray(installed.grantedScopes)
    ? installed.grantedScopes.filter((s): s is string => typeof s === 'string')
    : [GMAIL_MODIFY_SCOPE];

  return new GmailConnectorSource({ gmail, auth, grantedScopes, logger });
}
