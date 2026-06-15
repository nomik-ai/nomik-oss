// WS-CONNECTORS-SDK — Slack WebClient helper.
//
// `getSlackClient` returns an authenticated WebClient. Tests can inject a
// mock via `__setSlackClientFactory` — needed because @slack/web-api uses
// axios internally (not globalThis.fetch), so stubbing fetch doesn't
// intercept SDK calls. The factory indirection lets tests mock the
// SDK-method seam without pulling in axios-mock-adapter or nock.

import { WebClient } from '@slack/web-api';
import type { ConnectorActionContext } from '../../types';

interface OAuthCredential { access_token?: string }

export type SlackClientFactory = (token: string) => WebClient;

let factory: SlackClientFactory = (token) => new WebClient(token);

/** Test-only seam. Pass a factory that returns a stub WebClient (just the
 *  methods your handler invokes — TS structural typing makes partial mocks
 *  trivial). Pass `null` to restore the production factory. */
export function __setSlackClientFactory(f: SlackClientFactory | null): void {
  factory = f ?? ((token) => new WebClient(token));
}

export function getSlackClient(ctx: ConnectorActionContext): WebClient {
  const cred = ctx.credential as OAuthCredential | string | null;
  let token: string;
  if (cred && typeof cred === 'object' && typeof cred.access_token === 'string' && cred.access_token) {
    token = cred.access_token;
  } else if (typeof cred === 'string' && cred) {
    token = cred;
  } else {
    throw new Error('slack: missing access_token in binding credential');
  }
  return factory(token);
}
