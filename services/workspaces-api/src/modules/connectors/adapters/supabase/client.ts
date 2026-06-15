// WS-CONNECTORS-SDK — Supabase client helper. Uses @supabase/supabase-js.
// Each binding stores { url, serviceRoleKey } in the vault — actions hit the
// project's PostgREST + storage + RPC endpoints with the service-role key
// (full bypass-RLS access; the connector is the operator's admin surface
// into their Supabase project).
//
// 🚨 service_role key is privileged. The vault encrypts it; agents never
// see it; dispatch decrypts server-side per the standard chain (§1A).

import { createClient, SupabaseClient } from '@supabase/supabase-js';
import type { ConnectorActionContext } from '../../types';

interface ApiKeyCredential {
  url?: string;
  serviceRoleKey?: string;
}

export type SupabaseClientFactory = (url: string, serviceRoleKey: string) => SupabaseClient;
const defaultFactory: SupabaseClientFactory = (url, key) => createClient(url, key, {
  auth: { persistSession: false, autoRefreshToken: false },
});

let factory: SupabaseClientFactory = defaultFactory;

export function __setSupabaseClientFactory(f: SupabaseClientFactory | null): void {
  factory = f ?? defaultFactory;
}

export function getSupabaseClient(ctx: ConnectorActionContext): SupabaseClient {
  const cred = ctx.credential as ApiKeyCredential | null;
  if (!cred || typeof cred !== 'object') throw new Error('supabase: missing credential');
  if (typeof cred.url !== 'string' || !cred.url) throw new Error('supabase: missing url in binding credential');
  if (typeof cred.serviceRoleKey !== 'string' || !cred.serviceRoleKey) {
    throw new Error('supabase: missing serviceRoleKey in binding credential');
  }
  return factory(cred.url, cred.serviceRoleKey);
}
