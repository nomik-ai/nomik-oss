// WS-CONNECTORS — Google Workspace domain-wide delegation (company-wide) setup.
//
// The CredentialDeriver for (google_workspace, google_dwd). The customer's
// super-admin does the one-time Google side ONCE (create a service account →
// Admin Console → Domain-wide Delegation → authorize the SA client ID for the
// connector scopes). They then paste the SA key + domain + a default mailbox
// here. We TEST-IMPERSONATE that mailbox before activating, so a mis-authorized
// SA fails at connect (loud) instead of silently at first action.
//
// The derived payload (SA key + domain + default_subject) is what the controller
// encrypts to the vault; getGoogleWorkspaceClient builds an impersonating JWT
// client from it at dispatch time. See WS-CONNECTORS-google-workspace-domain-wide.md.

import { google } from 'googleapis';
import { registerDeriver, type CredentialDeriver } from '../../credentialDerivers';
import { GOOGLE_WORKSPACE_SCOPES, type DwdCredential } from './client';

interface ServiceAccountKey {
  client_email: string;
  private_key: string;
  [k: string]: unknown;
}

export interface GoogleWorkspaceDwdInput {
  /** The service-account JSON key — as the raw JSON string or a parsed object. */
  service_account_key: string | Record<string, unknown>;
  /** The Workspace primary domain (e.g. `company.com`). Optional — inferred from
   *  default_subject if omitted. Surfaced as the binding tier label. */
  domain?: string;
  /** A real mailbox in the domain the agent impersonates by default. */
  default_subject: string;
}

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/** Test-impersonation seam — replaced in unit tests so they never hit Google.
 *  Returns {ok} after a cheap read against the impersonated mailbox. */
export type DwdVerifier = (saKey: ServiceAccountKey, subject: string) => Promise<{ ok: boolean; email?: string; error?: string }>;

const defaultVerifier: DwdVerifier = async (saKey, subject) => {
  try {
    const auth = new google.auth.JWT({
      email: saKey.client_email,
      key: saKey.private_key,
      scopes: GOOGLE_WORKSPACE_SCOPES, // request the full connector set → validates the WHOLE authorization
      subject,
    });
    const gmail = google.gmail({ version: 'v1', auth });
    const r = await gmail.users.getProfile({ userId: 'me' });
    return { ok: true, email: r.data.emailAddress ?? undefined };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
};

let verifier: DwdVerifier = defaultVerifier;
export function __setGoogleWorkspaceDwdVerifier(v: DwdVerifier | null): void {
  verifier = v ?? defaultVerifier;
}

export const googleWorkspaceDwdDeriver: CredentialDeriver<GoogleWorkspaceDwdInput, DwdCredential> = {
  kind: 'google_workspace',
  authMode: 'google_dwd',

  async derive(input, _ctx) {
    if (!input || typeof input !== 'object') {
      return { ok: false, reason: 'invalid_input', providerError: 'request body is required' };
    }

    let saKey: ServiceAccountKey;
    try {
      const raw = input.service_account_key;
      saKey = (typeof raw === 'string' ? JSON.parse(raw) : raw) as ServiceAccountKey;
    } catch {
      return { ok: false, reason: 'invalid_input', providerError: 'service_account_key is not valid JSON' };
    }
    if (!saKey || typeof saKey !== 'object' || typeof saKey.client_email !== 'string' || typeof saKey.private_key !== 'string') {
      return { ok: false, reason: 'invalid_input', providerError: 'service_account_key must include client_email + private_key' };
    }

    const defaultSubject = typeof input.default_subject === 'string' ? input.default_subject.trim() : '';
    if (!EMAIL_RE.test(defaultSubject)) {
      return { ok: false, reason: 'invalid_input', providerError: 'default_subject must be a user email in your Workspace domain' };
    }
    const domain = (typeof input.domain === 'string' && input.domain.trim())
      || (defaultSubject.split('@')[1] ?? '');

    // Prove the SA can actually impersonate in this domain BEFORE we persist /
    // activate. A mis-authorized SA surfaces Google's own error (typically
    // "unauthorized_client") so the operator can fix the Admin-Console grant.
    const check = await verifier(saKey, defaultSubject);
    if (!check.ok) {
      return {
        ok: false,
        reason: 'invalid_credential',
        providerError: check.error ?? 'domain-wide delegation test failed — check the Admin Console authorization + scopes',
      };
    }

    return {
      ok: true,
      payload: { sa_key: saKey, domain, default_subject: defaultSubject },
      tierDetected: `Domain-wide: ${domain}`,
    };
  },
};

// Self-register at import (registry.ts side-effect-imports this module at boot).
// Node module caching makes this run exactly once per process.
registerDeriver(googleWorkspaceDwdDeriver);
