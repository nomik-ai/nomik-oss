// WS-CONNECTORS-SDK — Airtable client helper. Uses the official `airtable`
// SDK. Auth = Personal Access Token (PAT) from the binding's vault payload.
// A binding can pin a default baseId via vault; actions accept per-call
// base_id overrides.

import Airtable from 'airtable';
type AirtableBase = ReturnType<Airtable['base']>;
import type { ConnectorActionContext } from '../../types';

interface ApiKeyCredential {
  apiKey?: string;
  baseId?: string;
}

export interface AirtableContext {
  airtable: Airtable;
  /** Raw PAT from the vault — exposed only for the Meta API (list_tables),
   *  which the SDK's base() doesn't surface. Carried here rather than
   *  reached for via `(airtable as any)._apiKey` (SDK private). */
  apiKey: string;
  /** Default base id from the vault payload, OR undefined. Actions that need
   *  a base id fall back to this when input.base_id is missing. */
  defaultBaseId: string | undefined;
}

export type AirtableClientFactory = (apiKey: string) => Airtable;
const defaultFactory: AirtableClientFactory = (apiKey) => new Airtable({ apiKey });

let factory: AirtableClientFactory = defaultFactory;

export function __setAirtableClientFactory(f: AirtableClientFactory | null): void {
  factory = f ?? defaultFactory;
}

export function getAirtableContext(ctx: ConnectorActionContext): AirtableContext {
  const cred = ctx.credential as ApiKeyCredential | null;
  if (!cred || typeof cred !== 'object') throw new Error('airtable: missing credential');
  if (typeof cred.apiKey !== 'string' || !cred.apiKey) throw new Error('airtable: missing apiKey in binding credential');
  return {
    airtable: factory(cred.apiKey),
    apiKey: cred.apiKey,
    defaultBaseId: typeof cred.baseId === 'string' && cred.baseId ? cred.baseId : undefined,
  };
}

/** Resolve base id from input → vault default → throw. */
export function resolveBaseId(ctx: AirtableContext, input: { base_id?: string }): AirtableBase {
  const id = input.base_id ?? ctx.defaultBaseId;
  if (!id) throw new Error('airtable: base_id required (not in vault payload AND not in input)');
  return ctx.airtable.base(id);
}
