// WS-CONNECTORS — QuickBooks Online (QBO) client helper. Direct REST against
// quickbooks.api.intuit.com/v3/company/{realmId}. OAuth2 Bearer on every call;
// the company (realm) id is part of the binding credential and scopes the URL.

import type { ConnectorActionContext } from '../../types';

const QBO_BASE = 'https://quickbooks.api.intuit.com';

interface QboCredential {
  access_token?: string;
  // Intuit returns the company id as `realmId` at connect time; stored either way.
  realm_id?: string;
  realmId?: string;
}

export interface QuickbooksClient {
  request<T = any>(
    path: string,
    init?: { method?: string; body?: unknown; query?: Record<string, string | number | undefined>; signal?: AbortSignal },
  ): Promise<T>;
}

export type QuickbooksClientFactory = (token: string, realmId: string) => QuickbooksClient;

function buildUrl(realmId: string, path: string, query?: Record<string, string | number | undefined>): string {
  const clean = path.startsWith('/') ? path : `/${path}`;
  const url = new URL(`${QBO_BASE}/v3/company/${realmId}${clean}`);
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
    }
  }
  return url.toString();
}

async function parseQboResponse(r: Response): Promise<any> {
  let body: any = null;
  try {
    body = await r.json();
  } catch {
    /* fallthrough */
  }
  if (!r.ok) {
    const fault = body?.Fault?.Error?.[0];
    const msg = fault?.Message ?? fault?.Detail ?? body?.message ?? `QuickBooks API error (HTTP ${r.status})`;
    const e = new Error(msg);
    (e as any).status = r.status;
    throw e;
  }
  return body ?? {};
}

const defaultFactory: QuickbooksClientFactory = (token, realmId) => ({
  async request(path, init) {
    const r = await fetch(buildUrl(realmId, path, init?.query), {
      method: init?.method ?? 'GET',
      signal: init?.signal,
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/json',
        ...(init?.body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
    return parseQboResponse(r);
  },
});

let factory: QuickbooksClientFactory = defaultFactory;
export function __setQuickbooksClientFactory(f: QuickbooksClientFactory | null): void {
  factory = f ?? defaultFactory;
}

export function getQuickbooksClient(ctx: ConnectorActionContext): QuickbooksClient {
  const cred = ctx.credential as QboCredential | null;
  if (!cred || typeof cred !== 'object') throw new Error('quickbooks: missing credential');
  const token = cred.access_token;
  if (typeof token !== 'string' || !token) throw new Error('quickbooks: missing access_token in binding credential');
  const realmId = cred.realm_id ?? cred.realmId;
  if (typeof realmId !== 'string' || !realmId) throw new Error('quickbooks: missing realm_id (company id) in binding credential');
  return factory(token, realmId);
}
