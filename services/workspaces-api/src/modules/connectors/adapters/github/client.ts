// WS-CONNECTORS-SDK — GitHub Octokit client helper.
//
// One centralized place to construct an authenticated Octokit instance from
// the vault-decrypted credential. Every action handler in adapters/github/
// actions.ts calls getOctokit(ctx.credential) → uses SDK methods.
//
// Credential shape (from OAuth callback): `{ access_token, refresh_token?, ... }`
// or — for legacy / future api_key paths — a raw string token. The helper
// accepts both for forward/backward compatibility.

import { Octokit } from '@octokit/rest';
import type { ConnectorActionContext } from '../../types';

interface OAuthCredential {
  access_token?: string;
}

export type OctokitFactory = (token: string) => Octokit;

const defaultFactory: OctokitFactory = (token) =>
  new Octokit({
    auth: token,
    userAgent: 'nomik-agent-workspace',
    // Octokit retries 5xx + rate-limit by default; we leave that on since
    // the dispatch route also catches throws and surfaces 502 to the agent.
  });

let factory: OctokitFactory = defaultFactory;

/** Test seam — pass a factory returning a stub Octokit (only the methods your
 *  call touches); pass null to restore the production factory. Mirrors the
 *  __set*ClientFactory pattern the other SDK connectors use. */
export function __setOctokitFactory(f: OctokitFactory | null): void {
  factory = f ?? defaultFactory;
}

/** Construct an authenticated Octokit instance. Throws if the credential
 *  payload has no access_token (which would indicate a binding-creation bug,
 *  not a runtime user-error — fail loud so dispatch route's 502 mapping
 *  surfaces the issue with a clear message). */
export function getOctokit(ctx: ConnectorActionContext): Octokit {
  const cred = ctx.credential as OAuthCredential | string | null;
  let token: string;
  if (cred && typeof cred === 'object' && typeof cred.access_token === 'string' && cred.access_token) {
    token = cred.access_token;
  } else if (typeof cred === 'string' && cred) {
    token = cred;
  } else {
    throw new Error('github: missing access_token in binding credential');
  }
  return factory(token);
}
