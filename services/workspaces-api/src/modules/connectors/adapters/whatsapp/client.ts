// WS-CONNECTORS-SDK — WhatsApp client helper. The Meta WhatsApp Cloud API
// has no first-party Node SDK, so this is a thin REST wrapper around
// graph.facebook.com/v18.0/. Same `__set…Factory` test-seam pattern as the
// SDK-wrapped connectors so tests stay uniform.

import type { ConnectorActionContext } from '../../types';

const GRAPH_BASE = 'https://graph.facebook.com/v18.0';

interface WhatsappCredential {
  // api_key shape pasted by the operator
  accessToken?: string;
  phoneNumberId?: string;
  // OAuth callback persists snake_case
  access_token?: string;
  phone_number_id?: string;
}

export interface WhatsappClient {
  readonly phoneNumberId: string;
  /** Generic Graph API call. The literal token `{phone_number_id}` anywhere in
   *  `path` is substituted with the vault-held sender id, so the agent reaches
   *  POST {phone_number_id}/messages WITHOUT ever handling that value. */
  request<T = any>(path: string, init?: { method?: string; body?: unknown; query?: Record<string, string | number | undefined>; signal?: AbortSignal }): Promise<T>;
}

export type WhatsappClientFactory = (accessToken: string, phoneNumberId: string) => WhatsappClient;

function buildGraphUrl(path: string, phoneNumberId: string, query?: Record<string, string | number | undefined>): string {
  const resolved = path.replace(/\{phone_number_id\}/g, encodeURIComponent(phoneNumberId));
  const url = new URL(`${GRAPH_BASE}${resolved.startsWith('/') ? resolved : '/' + resolved}`);
  if (query) for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  }
  return url.toString();
}

const defaultFactory: WhatsappClientFactory = (accessToken, phoneNumberId) => ({
  phoneNumberId,
  async request(path, init) {
    const r = await fetch(buildGraphUrl(path, phoneNumberId, init?.query), {
      method: init?.method ?? 'GET',
      signal: init?.signal,
      headers: {
        authorization: `Bearer ${accessToken}`,
        accept: 'application/json',
        ...(init?.body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
    return parseGraphResponse(r);
  },
});

let factory: WhatsappClientFactory = defaultFactory;

export function __setWhatsappClientFactory(f: WhatsappClientFactory | null): void {
  factory = f ?? defaultFactory;
}

async function parseGraphResponse(r: Response): Promise<any> {
  let body: any = null;
  try { body = await r.json(); } catch { /* graph occasionally returns text on infra errors */ }
  if (!r.ok) {
    const err = body?.error;
    const msg = err?.message ?? `WhatsApp Graph API error (HTTP ${r.status})`;
    const e = new Error(msg);
    (e as any).status = r.status;
    (e as any).type = err?.type;
    (e as any).code = err?.code;
    (e as any).fbtrace_id = err?.fbtrace_id;
    throw e;
  }
  return body ?? {};
}

export function getWhatsappClient(ctx: ConnectorActionContext): WhatsappClient {
  const cred = ctx.credential as WhatsappCredential | null;
  if (!cred || typeof cred !== 'object') {
    throw new Error('whatsapp: missing credential');
  }
  const token = cred.accessToken ?? cred.access_token;
  const phoneNumberId = cred.phoneNumberId ?? cred.phone_number_id;
  if (typeof token !== 'string' || !token) {
    throw new Error('whatsapp: missing accessToken in binding credential');
  }
  if (typeof phoneNumberId !== 'string' || !phoneNumberId) {
    throw new Error('whatsapp: missing phoneNumberId in binding credential');
  }
  return factory(token, phoneNumberId);
}
