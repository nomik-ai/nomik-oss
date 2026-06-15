// 📁 CONFIGURATION — committed per-env config (non-secret) + .env secrets.
//
// Non-secret config lives in `config/*.yaml` (committed, layered by APP_ENV);
// secrets stay in `.env` and are referenced from the YAML via ${VAR}. The merged
// result is validated by the schema below and FAILS FAST at boot. This is the
// single source of truth — the old split between this file and the inline
// process.env reads in server.ts is gone. See docs/specs/CONFIG-SYSTEM.md.
import 'dotenv/config';
import { z } from 'zod';
import {
  loadServiceConfig,
  findConfigDir,
  zPort,
  zBool,
  zNonEmpty,
  zStringArray,
} from '@nomik/platform';
import { canonicalizePublicUrl } from './canonicalizeUrl';

const stripTrailingSlash = (u: string) => u.replace(/\/+$/, '');

// Strip a trailing slash, then rewrite the retired console.nomik.ai host to its
// successor — so a stale APP_URL can never embed a dead host in an email link or
// an SSO redirect. See canonicalizeUrl.ts. Used for every outward-facing URL.
const normalizeUrl = (u: string) => canonicalizePublicUrl(stripTrailingSlash(u));

const schema = z.object({
  port: zPort.default(3101),
  host: z.string().default('localhost'),

  database: z.object({
    host: z.string().default('localhost'),
    port: zPort.default(15432),
    database: z.string().default('agentworkspace_auth'),
    username: z.string().default('agentworkspace_app'),
    password: z.string().default('postgres'),
    url: zNonEmpty.optional(),
  }),

  jwt: z.object({
    // RS256 signer keypair — required (accounts-api is the only minter).
    privateKey: zNonEmpty,
    publicKey: zNonEmpty,
    issuer: zNonEmpty.default('agentworkspace-auth'),
    audience: zNonEmpty.default('agentworkspace-users'),
    accessExpiry: zNonEmpty.default('30m'),
    refreshExpiry: zNonEmpty.default('24h'),
    sessionAbsoluteExpiry: zNonEmpty.default('30d'),
    signerTtlMs: z.coerce.number().int().positive().default(300_000),
    refreshReuseGraceMs: z.coerce.number().int().nonnegative().default(10_000),
  }),

  cors: z.object({
    origins: zStringArray.default(['http://localhost:3105']),
  }),

  appUrl: zNonEmpty.default('http://localhost:3105'),

  email: z.object({
    provider: z.string().default('dev-console'),
    from: z.string().default('Nomik <hello@send.nomik.ai>'),
    replyTo: z.string().default('support@nomik.ai'),
  }),

  // Web Push (VAPID). Public key ships to the browser (non-secret); private key is
  // a secret referenced from the YAML as ${VAPID_PRIVATE_KEY}. Empty ⇒ the push
  // channel is disabled fleet-wide and the FE never prompts (in-app + email still
  // deliver). Generate a pair with `node scripts/setup/gen-vapid-keys.mjs`.
  push: z.object({
    vapidPublicKey: z.string().default(''),
    vapidPrivateKey: z.string().default(''),
    vapidSubject: z.string().default('mailto:support@nomik.ai'),
  }).default({}),

  // workspaces-api base URL — accounts-api calls it over s2s to complete the GDPR
  // personal-data erase (connector credentials + notification PII live there).
  // SECURITY-FIXES Ticket 1. Non-secret → config/*.yaml; defaults to the local port.
  workspacesApiUrl: zNonEmpty.default('http://localhost:3103'),

  cookies: z.object({
    secure: zBool.default(false),
    sameSite: z.enum(['lax', 'strict', 'none']).default('lax'),
    domain: z.string().optional(),
  }),

  sso: z.object({
    callbackBaseUrl: zNonEmpty.default('http://localhost:3101'),
    allowedReturnOrigins: zStringArray.default(['http://localhost:3105']),
    defaultReturnUrl: zNonEmpty.default('http://localhost:3105/'),
    errorPageUrl: zNonEmpty.default('http://localhost:3105/sso/error'),
    google: z.object({
      enabled: zBool.default(false),
      clientId: z.string().default(''),
      clientSecret: z.string().default(''),
    }),
  }),
});

const raw = loadServiceConfig({
  service: 'accounts-api',
  configDir: findConfigDir(__dirname),
  schema,
});

// Normalize derived fields + keep the public shape stable for consumers. Every
// outward-facing URL (email links, SSO returns/errors, allowed origins) is run
// through normalizeUrl so the retired console host never reaches a user.
const config = {
  ...raw,
  appUrl: normalizeUrl(raw.appUrl),
  // VAPID keys are secrets (private) + a non-secret public key — read straight from
  // process.env here (the only file allowed to, per the `tokens` block below) rather
  // than via a YAML ${VAR} so an UNSET var stays '' (push disabled) instead of the
  // unsubstituted literal. Empty public/private ⇒ WebPushSender no-ops the channel.
  push: {
    vapidPublicKey: process.env.VAPID_PUBLIC_KEY ?? raw.push.vapidPublicKey,
    vapidPrivateKey: process.env.VAPID_PRIVATE_KEY ?? raw.push.vapidPrivateKey,
    vapidSubject: process.env.VAPID_SUBJECT ?? raw.push.vapidSubject,
  },
  sso: {
    ...raw.sso,
    callbackBaseUrl: normalizeUrl(raw.sso.callbackBaseUrl),
    defaultReturnUrl: normalizeUrl(raw.sso.defaultReturnUrl),
    errorPageUrl: normalizeUrl(raw.sso.errorPageUrl),
    allowedReturnOrigins: raw.sso.allowedReturnOrigins.map(normalizeUrl),
  },
  workspacesApiUrl: stripTrailingSlash(raw.workspacesApiUrl),
};

export type AppConfig = typeof config;
export type SsoConfig = AppConfig['sso'];

// Fail-fast if an SSO provider is enabled but missing credentials — the
// alternative is shipping a deploy that 502s on every callback.
if (config.sso.google.enabled && (!config.sso.google.clientId || !config.sso.google.clientSecret)) {
  throw new Error(
    'SSO_GOOGLE_ENABLED=true but SSO_GOOGLE_CLIENT_ID / SSO_GOOGLE_CLIENT_SECRET is missing',
  );
}

// ── Service-layer config consumed directly by infra/presentation modules.
// These were scattered process.env reads before W8 (config centralization);
// env var names + defaults are unchanged. process.env is read ONLY in this file.
export const tokens = {
  // NOT `Number(...) || 10_000` — 0 is a VALID value (G-SM-2: tests zero the
  // grace to prove family-kill deterministically) and `||` swallows it.
  refreshReuseGraceMs: /^\d+$/.test(process.env.REFRESH_REUSE_GRACE_MS ?? '')
    ? Number(process.env.REFRESH_REUSE_GRACE_MS)
    : 10_000,
  signerTtlMs: Number(process.env.JWT_SIGNER_TTL_MS) || 5 * 60 * 1000,
  accessExpiry: process.env.JWT_ACCESS_EXPIRY || '30m',
  refreshExpiry: process.env.JWT_REFRESH_EXPIRY || '24h',
};

export const cookies = {
  secure: process.env.COOKIE_SECURE === 'true' || process.env.NODE_ENV === 'production',
  sameSite: (process.env.COOKIE_SAMESITE || 'lax') as 'lax' | 'strict' | 'none',
  domain: process.env.COOKIE_DOMAIN || undefined,
};

export default config;
