// WS-CONNECTORS-SDK — Cloudflare client helper. Direct REST against
// api.cloudflare.com/client/v4. Bearer-auth via an API token (scoped per
// Cloudflare's token-permissions matrix). Account/zone scoping baked into
// individual endpoints.

import type { ConnectorActionContext } from '../../types';

const CF_BASE = 'https://api.cloudflare.com/client/v4';

interface ApiKeyCredential {
  apiToken?: string;
  /** Default account id for actions that scope by account (Workers/KV/R2). */
  accountId?: string;
  /** Default zone id for DNS / cache actions. */
  zoneId?: string;
}

export interface CloudflareContext {
  request<T = any>(path: string, init?: { method?: string; body?: unknown; query?: Record<string, string | number | undefined>; signal?: AbortSignal }): Promise<T>;
  defaultAccountId: string | undefined;
  defaultZoneId: string | undefined;
}

export type CloudflareClientFactory = (apiToken: string) => Omit<CloudflareContext, 'defaultAccountId' | 'defaultZoneId'>;

function buildUrl(path: string, query?: Record<string, string | number | undefined>): string {
  const url = new URL(`${CF_BASE}${path.startsWith('/') ? path : '/' + path}`);
  if (query) for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  }
  return url.toString();
}

const defaultFactory: CloudflareClientFactory = (apiToken) => ({
  async request(path, init) {
    const r = await fetch(buildUrl(path, init?.query), {
      method: init?.method ?? 'GET',
      signal: init?.signal,
      headers: {
        authorization: `Bearer ${apiToken}`,
        accept: 'application/json',
        ...(init?.body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
    return parseCfResponse(r);
  },
});

let factory: CloudflareClientFactory = defaultFactory;
export function __setCloudflareClientFactory(f: CloudflareClientFactory | null): void {
  factory = f ?? defaultFactory;
}

async function parseCfResponse(r: Response): Promise<any> {
  let body: any = null;
  try { body = await r.json(); } catch { /* fallthrough */ }
  // Cloudflare wraps every response in { success, errors: [{code, message}], result, result_info }.
  if (!r.ok || body?.success === false) {
    const errs = body?.errors;
    const msg = Array.isArray(errs) && errs.length
      ? errs.map((e: any) => `${e?.code ?? '?'}: ${e?.message ?? ''}`).join('; ')
      : `Cloudflare API error (HTTP ${r.status})`;
    const e = new Error(msg);
    (e as any).status = r.status;
    (e as any).errors = errs;
    throw e;
  }
  return body ?? {};
}

export function getCloudflareContext(ctx: ConnectorActionContext): CloudflareContext {
  const cred = ctx.credential as ApiKeyCredential | null;
  if (!cred || typeof cred !== 'object') throw new Error('cloudflare: missing credential');
  if (typeof cred.apiToken !== 'string' || !cred.apiToken) throw new Error('cloudflare: missing apiToken in binding credential');
  const inner = factory(cred.apiToken);
  return {
    request: inner.request,
    defaultAccountId: typeof cred.accountId === 'string' && cred.accountId ? cred.accountId : undefined,
    defaultZoneId: typeof cred.zoneId === 'string' && cred.zoneId ? cred.zoneId : undefined,
  };
}

export function resolveAccountId(cf: CloudflareContext, input: { account_id?: string }): string {
  const id = input.account_id ?? cf.defaultAccountId;
  if (!id) throw new Error('cloudflare: account_id required (not in vault payload AND not in input)');
  return id;
}

export function resolveZoneId(cf: CloudflareContext, input: { zone_id?: string }): string {
  const id = input.zone_id ?? cf.defaultZoneId;
  if (!id) throw new Error('cloudflare: zone_id required (not in vault payload AND not in input)');
  return id;
}
