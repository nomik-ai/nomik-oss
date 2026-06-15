// WS-CONNECTORS-SDK — Google Workspace client helper.
//
// One factory returns all 3 service clients (Gmail + Drive + Calendar); each
// action picks the one(s) it needs. Two auth shapes are supported, selected by
// the binding's auth mode (ctx.authMode):
//
//   • 'oauth'      (per-user)     — a user's access token (refreshed by
//                                   oauthRefresh). The agent acts AS that one
//                                   consenting user.
//   • 'google_dwd' (company-wide) — domain-wide delegation: a service account a
//                                   super-admin authorized impersonates a user
//                                   in the domain. The agent acts AS `subject`
//                                   (the connection's default mailbox, or an
//                                   explicit override). See dwdSetup.ts +
//                                   WS-CONNECTORS-google-workspace-domain-wide.md.
//
// Mock injection via __setGoogleWorkspaceClientFactory follows the SDK-wrapped
// seam pattern; the factory now receives the built google auth client (OAuth2
// or JWT) — mocks ignore it and return a fake client.

import { google } from 'googleapis';
import type { gmail_v1, drive_v3, calendar_v3 } from 'googleapis';
import type { ConnectorActionContext } from '../../types';

// The scope ceiling for the full SDK passthrough — MUST match the connector's
// declared oauth scopes (registry.ts) so per-user and company-wide bindings have
// identical capability. For DWD, the customer's Admin-Console authorization is
// the real ceiling: a scope not authorized there fails at Google regardless.
export const GOOGLE_WORKSPACE_SCOPES = [
  'https://www.googleapis.com/auth/gmail.send',
  'https://www.googleapis.com/auth/gmail.modify',
  'https://www.googleapis.com/auth/drive',
  'https://www.googleapis.com/auth/calendar',
];

interface OAuthCredential {
  access_token?: string;
  refresh_token?: string;
}

/** The vault blob a 'google_dwd' binding stores (produced by dwdSetup deriver). */
export interface DwdCredential {
  sa_key: { client_email: string; private_key: string; [k: string]: unknown };
  domain?: string;
  /** Mailbox the agent impersonates by default (e.g. agents@company.com). */
  default_subject: string;
}

export interface GoogleWorkspaceClient {
  gmail: gmail_v1.Gmail;
  drive: drive_v3.Drive;
  calendar: calendar_v3.Calendar;
}

// Receives the built google auth client (OAuth2Client or JWT). Typed loose to
// avoid a google-auth-library type import here; the default factory just hands
// it to the service constructors.
export type GoogleWorkspaceClientFactory = (auth: unknown) => GoogleWorkspaceClient;

const defaultFactory: GoogleWorkspaceClientFactory = (auth) => ({
  gmail: google.gmail({ version: 'v1', auth: auth as never }),
  drive: google.drive({ version: 'v3', auth: auth as never }),
  calendar: google.calendar({ version: 'v3', auth: auth as never }),
});

let factory: GoogleWorkspaceClientFactory = defaultFactory;

export function __setGoogleWorkspaceClientFactory(f: GoogleWorkspaceClientFactory | null): void {
  factory = f ?? defaultFactory;
}

function isDwdCredential(authMode: string | undefined, cred: unknown): cred is DwdCredential {
  if (authMode === 'google_dwd') return true;
  return !!cred && typeof cred === 'object' && 'sa_key' in (cred as Record<string, unknown>);
}

/** Build the 3 service clients for an action invocation. For 'google_dwd'
 *  bindings, `subjectOverride` lets a caller (poller per watched mailbox, or a
 *  future per-action `as_user`) impersonate a specific user; otherwise the
 *  connection's default_subject is used. Ignored for 'oauth' bindings. */
export function getGoogleWorkspaceClient(ctx: ConnectorActionContext, subjectOverride?: string): GoogleWorkspaceClient {
  const cred = ctx.credential as OAuthCredential | DwdCredential | string | null;

  if (isDwdCredential(ctx.authMode, cred)) {
    const dwd = cred as DwdCredential;
    const subject = (subjectOverride && subjectOverride.trim()) || dwd.default_subject;
    if (!subject) {
      throw new Error('google_workspace(dwd): no subject to impersonate (set default_subject or pass as_user)');
    }
    if (!dwd.sa_key?.client_email || !dwd.sa_key?.private_key) {
      throw new Error('google_workspace(dwd): malformed service-account key (missing client_email/private_key)');
    }
    const auth = new google.auth.JWT({
      email: dwd.sa_key.client_email,
      key: dwd.sa_key.private_key,
      scopes: GOOGLE_WORKSPACE_SCOPES,
      subject,
    });
    return factory(auth);
  }

  // Per-user OAuth path.
  let token: string;
  if (cred && typeof cred === 'object' && typeof (cred as OAuthCredential).access_token === 'string' && (cred as OAuthCredential).access_token) {
    token = (cred as OAuthCredential).access_token as string;
  } else if (typeof cred === 'string' && cred) {
    token = cred;
  } else {
    throw new Error('google_workspace: missing access_token in binding credential');
  }
  const auth = new google.auth.OAuth2();
  auth.setCredentials({ access_token: token });
  return factory(auth);
}
