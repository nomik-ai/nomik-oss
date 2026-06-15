// WS-CONNECTORS-SDK — Qonto connector action (full REST passthrough).
//
// One HTTP passthrough reaches any Qonto API v2 endpoint (thirdparty.qonto.com/v2),
// not a curated slice. The client owns login:secret auth + error parsing.

import type { ConnectorActionDefinition } from '../../types';
import { makeRestPassthroughAction, type RestPassthroughInput } from '../../restPassthrough';
import { getQontoClient } from './client';

// Qonto money-discriminator (shapes verified against api-doc.qonto.com): a
// transfer-creating POST carries the spend; every other call moves no money.
// CONSERVATIVE by design — fires only on a clear single transfer with a numeric
// amount; a multi-transfer batch or any unrecognised shape returns null so the
// call HOLDS for approval rather than risk metering the wrong amount against a
// mandate. Server-side (not agent-declared) so the agent can't understate it.
const TRANSFER_PATH = /\/(external_transfers|international_transfers|sepa_transfers)\b/i;
const TRANSFER_ARRAY_KEYS = ['external_transfers', 'international_transfers', 'sepa_transfers', 'transfers'];

function parseQontoTransfer(o: unknown): { amount: number; payee?: string; currency?: string } | null {
  if (!o || typeof o !== 'object') return null;
  const t = o as Record<string, unknown>;
  // Qonto returns/accepts amount as a STRING (e.g. "12.55").
  const amt = typeof t.amount === 'string' ? parseFloat(t.amount) : typeof t.amount === 'number' ? t.amount : NaN;
  if (!Number.isFinite(amt) || amt <= 0) return null;
  // Reject sub-cent precision (a transfer with >2dp is malformed) and amounts
  // beyond numeric(14,2) range — so a guessable input can't leak sub-cent past
  // the cap guard or reach SQL as an unhandled overflow. Return the 2dp value.
  const cents = Math.round(amt * 100);
  if (Math.abs(amt - cents / 100) > 1e-9) return null;
  if (cents > 99_999_999_999_999) return null;
  const amount = cents / 100;
  const payee =
    (typeof t.credit_account_name === 'string' && t.credit_account_name) ||
    (typeof t.credit_iban === 'string' && t.credit_iban) ||
    undefined;
  const currency = typeof t.currency === 'string' ? t.currency : undefined;
  return { amount, ...(payee ? { payee } : {}), ...(currency ? { currency } : {}) };
}

export function qontoClassifyAmount(
  input: RestPassthroughInput,
): { amount: number; payee?: string; currency?: string } | null {
  if ((input.method ?? 'GET').toUpperCase() !== 'POST') return null;
  if (!TRANSFER_PATH.test(input.path)) return null;
  const body = input.body;
  // Flat body {amount, currency, credit_*} …
  const flat = parseQontoTransfer(body);
  if (flat) return flat;
  // … or a SINGLE-item {external_transfers:[{…}]} batch (multi-item → null below).
  if (body && typeof body === 'object') {
    for (const key of TRANSFER_ARRAY_KEYS) {
      const arr = (body as Record<string, unknown>)[key];
      if (Array.isArray(arr) && arr.length === 1) {
        const one = parseQontoTransfer(arr[0]);
        if (one) return one;
      }
    }
  }
  return null;
}

export const qontoRequestAction: ConnectorActionDefinition<RestPassthroughInput> = {
  ...makeRestPassthroughAction({
    kind: 'qonto',
    description:
      'Call ANY Qonto API v2 endpoint (base https://thirdparty.qonto.com/v2). Provide `path`, optional `method` ' +
      '(default GET), `query`, and `body`. Examples — organization: {path:"/organization"}; list transactions: ' +
      '{path:"/transactions", query:{iban:"…", per_page:50}}; list beneficiaries: {path:"/beneficiaries"}. ' +
      'Reference: api-doc.qonto.com.',
    getClient: (ctx) => getQontoClient(ctx),
  }),
  classifyAmount: qontoClassifyAmount,
};

export const qontoActions: ReadonlyArray<ConnectorActionDefinition> = Object.freeze([
  qontoRequestAction as unknown as ConnectorActionDefinition,
]);
