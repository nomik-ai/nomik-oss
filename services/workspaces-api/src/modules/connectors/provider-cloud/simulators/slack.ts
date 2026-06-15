// 🟣 PROVIDER-CLOUD — Slack Web API simulator (slack.com/api, RPC).
//
// RPC routing strategy: the method is the last path segment (chat.postMessage,
// conversations.list). Slack ALWAYS returns HTTP 200 with {ok:boolean, error?} —
// @slack/web-api (axios → node-http, caught by the nock layer) throws on ok:false,
// so this exercises the real error mapping. Mutable per-workspace world (postMessage
// appends). Template for RPC-style SDK simulators (slack/notion-ish).

import type { SimRequest, SimResponse } from '../interceptor';
import { getWorld } from '../state';
import { reqWorkspace, parseBody, rpcMethod, json } from '../helpers';
import { initSlackWorld } from '../world';
import { slackTs } from '../../mock/providers/_seed';

export function slackSimulator(req: SimRequest): SimResponse {
  const method = rpcMethod(req.path);
  if (!/^Bearer\s+\S+/i.test(req.headers['authorization'] ?? '')) {
    return json(200, { ok: false, error: 'not_authed' });
  }
  const w = getWorld(reqWorkspace(req), 'slack', initSlackWorld);
  const args: Record<string, unknown> = { ...Object.fromEntries(req.query), ...parseBody(req) };

  switch (method) {
    case 'auth.test':
      return json(200, { ok: true, user: 'nomik', team: 'Northwind Trading Co.', url: 'https://northwind.slack.com/' });
    case 'conversations.list':
      return json(200, { ok: true, channels: w.channels, response_metadata: { next_cursor: '' } });
    case 'users.list':
      return json(200, { ok: true, members: w.users, response_metadata: { next_cursor: '' } });
    case 'conversations.history': {
      const ch = String(args.channel ?? '');
      return json(200, { ok: true, messages: w.messages[ch] ?? [], has_more: false });
    }
    case 'chat.postMessage': {
      const ch = String(args.channel ?? '');
      if (!ch) return json(200, { ok: false, error: 'channel_not_found' });
      const msg = { type: 'message', user: 'U0NOMIK', text: String(args.text ?? ''), ts: slackTs(0, (w.messages[ch]?.length ?? 0) + 1) };
      (w.messages[ch] ??= []).push(msg);
      return json(200, { ok: true, channel: ch, ts: msg.ts, message: msg });
    }
    default:
      return json(200, { ok: false, error: 'unknown_method' });
  }
}
