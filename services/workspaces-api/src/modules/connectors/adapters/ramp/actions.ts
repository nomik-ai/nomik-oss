// WS-CONNECTORS-SDK — Ramp connector action (full REST passthrough).
//
// One HTTP passthrough reaches any Ramp Developer API v1 endpoint
// (api.ramp.com/developer/v1), not a curated slice. The client owns bearer auth.

import type { ConnectorActionDefinition } from '../../types';
import { makeRestPassthroughAction, type RestPassthroughInput } from '../../restPassthrough';
import { fromMinor, money, str, type Money } from '../../moneyClassify';
import { getRampClient } from './client';

// Mandate metering (verified against docs.ramp.com): Ramp models outbound payment
// as BILL PAY — POST /developer/v1/bills — there's no standalone transfer. The
// total is SPLIT across `line_items[].amount`, each a MINOR-unit integer (cents,
// per Ramp's changelog clarification), currency at `invoice_currency`, payee at
// `vendor_id`. We SUM the line items; if ANY line is malformed we return null
// (hold) rather than meter a partial total — conservative-by-default.
function rampClassifyAmount(input: RestPassthroughInput): Money | null {
  if ((input.method ?? 'GET').toUpperCase() !== 'POST') return null;
  if (!/\/bills\b/i.test((input.path ?? '').split('?')[0])) return null;
  const b = input.body;
  if (!b || typeof b !== 'object') return null;
  const body = b as Record<string, unknown>;
  const items = body.line_items;
  if (!Array.isArray(items) || items.length === 0) return null;
  let totalMinor = 0;
  for (const it of items) {
    if (!it || typeof it !== 'object') return null;
    const raw = (it as Record<string, unknown>).amount;
    const n = typeof raw === 'string' ? Number(raw) : typeof raw === 'number' ? raw : NaN;
    if (!Number.isInteger(n) || n <= 0) return null; // any bad/zero line → hold the whole bill
    totalMinor += n;
  }
  const currency = str(body.invoice_currency) ?? str(body.currency);
  return money(fromMinor(totalMinor, currency), str(body.vendor_id), currency);
}

export const rampRequestAction: ConnectorActionDefinition<RestPassthroughInput> = {
  ...makeRestPassthroughAction({
    kind: 'ramp',
    description:
      'Call ANY Ramp Developer API v1 endpoint (base https://api.ramp.com/developer/v1). Provide `path`, optional ' +
      '`method` (default GET), `query`, and `body`. Examples — list transactions: ' +
      '{path:"/transactions", query:{page_size:50}}; list cards: {path:"/cards"}; list bills: {path:"/bills"}. ' +
      'Reference: docs.ramp.com/developer-api.',
    getClient: (ctx) => getRampClient(ctx),
  }),
  classifyAmount: rampClassifyAmount,
};

export const rampActions: ReadonlyArray<ConnectorActionDefinition> = Object.freeze([
  rampRequestAction as unknown as ConnectorActionDefinition,
]);
