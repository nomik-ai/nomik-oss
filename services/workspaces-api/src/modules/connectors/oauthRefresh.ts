// 🔵 APPLICATION — shared OAuth refresh-token lifecycle.
//
// Providers that mint short-lived access tokens (Google: ~1h) issue a long-
// lived `refresh_token` ONLY when the authorize URL carries
// `access_type=offline` + `prompt=consent` (see Connector.oauth.offline +
// ConnectorsController.oauthStart). This module renews the access token from
// that refresh token so a 24/7 agent fleet keeps acting without a human
// re-authenticating every hour.
//
// Connector-agnostic by construction: every OAuth connector (GitHub, Salesforce,
// Google Workspace, …) flows through the same `ensureFreshOAuthCredential` hook
// in actionDispatcher + GoogleInboxPoller. Refresh credentials never leave the
// vault — a rotated token is re-encrypted (AAD = workspaceId) and written back.

import { encryptSecret, type Database } from '@nomik/platform';
import { connectorVaultAad } from './vaultAad';
import type { Logger } from 'winston';
import type { Connector } from './types';
import { dynamicEnv } from '../../infrastructure/config/environment';

/** Renew the access token this far before its stored expiry, so an in-flight
 *  action never races the boundary. */
const EXPIRY_SKEW_MS = 5 * 60 * 1000;

/** The decrypted shape of an OAuth-mode binding credential. `expiry_date` is
 *  ms-since-epoch, stamped by the OAuth callback from the provider's
 *  `expires_in`. Absent on legacy bindings minted before offline access — those
 *  refresh once, after which the field is present. */
export interface OAuthCredentialObject {
  access_token?: string;
  refresh_token?: string;
  expiry_date?: number;
  [k: string]: unknown;
}

/** Thrown when the provider rejects the refresh. `invalidGrant` means the
 *  refresh token itself is revoked/expired — the binding can no longer act and
 *  is flipped to `broken` so the UI prompts a re-connect. */
export class OAuthRefreshError extends Error {
  readonly invalidGrant: boolean;
  constructor(message: string, invalidGrant: boolean) {
    super(message);
    this.name = 'OAuthRefreshError';
    this.invalidGrant = invalidGrant;
  }
}

function isCredObject(c: unknown): c is OAuthCredentialObject {
  return !!c && typeof c === 'object';
}

/** POST the `refresh_token` grant against the provider's token endpoint.
 *  Mirrors ConnectorsController.exchangeCode (uniform form-encoded path). */
export async function refreshOAuthToken(opts: {
  tokenUrl: string;
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}): Promise<{ access_token?: string; expires_in?: number; refresh_token?: string; [k: string]: unknown }> {
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: opts.refreshToken,
    client_id: opts.clientId,
    client_secret: opts.clientSecret,
  });
  const res = await fetch(opts.tokenUrl, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    // Google + RFC 6749 §5.2 signal an unusable refresh token as 400 invalid_grant.
    const invalidGrant = res.status === 400 && /invalid_grant/.test(text);
    throw new OAuthRefreshError(`refresh failed ${res.status}: ${text.slice(0, 200)}`, invalidGrant);
  }
  return (await res.json()) as { access_token?: string; expires_in?: number; refresh_token?: string };
}

/** Return a credential whose access token is fresh, refreshing + persisting it
 *  when near/past expiry. No-op (returns the input unchanged) for:
 *    - api-key credentials (not an object / no refresh_token)
 *    - OAuth bindings whose connector has no `oauth` config
 *    - tokens still comfortably inside their expiry window
 *    - connectors whose client id/secret env vars are unset (lets the handler
 *      attempt with the existing token and surface a provider error if dead)
 *
 *  MUST be called inside a workspace-scoped DB context (db.runInWorkspace) so
 *  the vault write-back + broken-status update respect FORCE RLS. Concurrent
 *  refreshes (two dispatches, or poller + dispatch) are tolerated: a Web-app
 *  refresh grant doesn't rotate the refresh token, so each yields an
 *  independently-valid access token — last write wins, both work. */
export async function ensureFreshOAuthCredential(
  deps: { db: Database; logger?: Logger },
  args: {
    workspaceId: string;
    bindingId: string;
    vaultRef: string;
    connector: Connector;
    credential: unknown;
    /** The binding's bound principal (null for workspace-scoped) — drives the vault AAD
     *  so a rotated personal token is re-encrypted under (ws,binding,principal). */
    boundPrincipalId: string | null;
  },
): Promise<unknown> {
  const { connector, credential } = args;
  if (!connector.oauth || !isCredObject(credential)) return credential;
  const refreshToken = typeof credential.refresh_token === 'string' ? credential.refresh_token : '';
  if (!refreshToken) return credential;

  const expiry = typeof credential.expiry_date === 'number' ? credential.expiry_date : 0;
  if (expiry && expiry > Date.now() + EXPIRY_SKEW_MS) return credential;

  const clientId = dynamicEnv(connector.oauth.clientIdEnv);
  const clientSecret = dynamicEnv(connector.oauth.clientSecretEnv);
  if (!clientId || !clientSecret) {
    deps.logger?.warn?.('oauth-refresh: client creds unset — skipping refresh', { kind: connector.kind });
    return credential;
  }

  let refreshed: { access_token?: string; expires_in?: number; refresh_token?: string };
  try {
    refreshed = await refreshOAuthToken({
      tokenUrl: connector.oauth.tokenUrl,
      clientId,
      clientSecret,
      refreshToken,
    });
  } catch (err) {
    if (err instanceof OAuthRefreshError && err.invalidGrant) {
      await deps.db
        .query(`UPDATE workspace.connector_binding SET status = 'broken' WHERE id = $1`, [args.bindingId])
        .catch(() => { /* best-effort; the throw below is the signal */ });
      deps.logger?.warn?.('oauth-refresh: refresh token rejected — binding marked broken', {
        kind: connector.kind,
        bindingId: args.bindingId,
      });
    }
    throw err;
  }
  if (!refreshed.access_token) {
    throw new OAuthRefreshError('refresh response carried no access_token', false);
  }

  const next: OAuthCredentialObject = {
    ...credential,
    access_token: refreshed.access_token,
    // Google omits refresh_token on refresh — keep the original.
    refresh_token: typeof refreshed.refresh_token === 'string' ? refreshed.refresh_token : refreshToken,
    expiry_date:
      typeof refreshed.expires_in === 'number' ? Date.now() + refreshed.expires_in * 1000 : undefined,
  };
  const ciphertext = encryptSecret(
    JSON.stringify(next),
    connectorVaultAad({ workspaceId: args.workspaceId, bindingId: args.bindingId, boundPrincipalId: args.boundPrincipalId }),
  );
  await deps.db.query(
    `UPDATE workspace.vault_secrets SET ciphertext = $3, updated_at = now()
       WHERE workspace_id = $1 AND key_name = $2`,
    [args.workspaceId, args.vaultRef, ciphertext],
  );
  deps.logger?.debug?.('oauth-refresh: rotated access token', {
    kind: connector.kind,
    bindingId: args.bindingId,
  });
  return next;
}
