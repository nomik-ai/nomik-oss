// 🟣 PROVIDER-CLOUD — Mercury public-API simulator (api.mercury.com/api/v1).
//
// Raw-fetch routing strategy (caught by the undici layer). Mercury's error
// envelope is {errors:[{message}]} (parseMercuryResponse reads errors[0].message).
// Mutable per-workspace world; outbound send mutates. Template for REST-passthrough
// simulators (path IS the wire path).

import type { SimRequest, SimResponse } from '../interceptor';
import { getWorld } from '../state';
import { reqWorkspace, hasBearer, parseBody, json } from '../helpers';
import { initMercuryWorld } from '../world';
import { token, isoDaysAgo } from '../../mock/providers/_seed';

function err(statusCode: number, message: string): SimResponse {
  return json(statusCode, { errors: [{ message }] });
}

export function mercurySimulator(req: SimRequest): SimResponse {
  if (!hasBearer(req)) return err(401, 'Unauthorized');
  const w = getWorld(reqWorkspace(req), 'mercury', initMercuryWorld);
  const { method, path } = req;

  if (method === 'GET' && path === '/api/v1/accounts') {
    return json(200, { accounts: w.accounts });
  }
  const tx = path.match(/^\/api\/v1\/account\/([^/]+)\/transactions$/);
  if (method === 'GET' && tx) {
    return json(200, { total: w.transactions.length, transactions: w.transactions });
  }
  const acct = path.match(/^\/api\/v1\/account\/([^/]+)$/);
  if (method === 'GET' && acct) {
    const a = w.accounts.find((x) => x.id === acct[1]);
    return a ? json(200, a) : err(404, `Account not found: ${acct[1]}`);
  }
  // Outbound payment (write) — POST /account/{id}/request-send-money
  const send = path.match(/^\/api\/v1\/account\/([^/]+)\/(request-send-money|transactions)$/);
  if (method === 'POST' && send) {
    const b = parseBody(req);
    const t = {
      id: token('txn_', w.transactions.length + 1, 20),
      amount: -(Number(b.amount) || 0),
      status: 'pending',
      counterpartyName: String(b.recipientId ?? 'recipient'),
      kind: 'externalTransfer',
      createdAt: isoDaysAgo(0),
      note: String(b.note ?? ''),
    };
    w.transactions.push(t);
    return json(200, t);
  }
  return err(404, `Not found: ${method} ${path}`);
}
