// 📁 CONFIGURATION — committed per-env config (non-secret) + .env secrets.
//
// Models the deploy config this service consumes (declared == consumed): the
// server bootstrap (port / CORS / DB target / NATS / Stripe redirects / SearXNG),
// HOST-side peer service URLs, the app URL embedded into invite/promotion email
// links, the email reply-to, the connectors OAuth callback override, and the
// LiveKit endpoint. Secrets stay in `.env` via ${VAR}; fine-grained operational
// tuning (*_MS / KNOWLEDGE_* / APPROVAL_* knobs) and test-only vars (EVAL_*)
// intentionally stay in env — the same boundary poolConfig.ts draws.
// See docs/specs/CONFIG-SYSTEM.md.
import 'dotenv/config';
import { z } from 'zod';
import { loadServiceConfig, findConfigDir, zPort, zNonEmpty, zStringArray } from '@nomik/platform';

const schema = z.object({
  port: zPort.default(3103),

  cors: z.object({
    origins: zStringArray.default(['http://localhost:3105']),
  }),

  database: z.object({
    host: z.string().default('localhost'),
    port: zPort.default(15432),
    database: z.string().default('agentworkspace_auth'),
    username: z.string().default('agentworkspace_app'),
    password: z.string().default('postgres'),
  }),

  nats: z.object({
    url: zNonEmpty.default('nats://localhost:4222'),
    containerName: zNonEmpty.default('agent-v2-nats'),
  }),

  // HOST-side peer service URLs (the APIs run on the host in dev → localhost).
  // ws3ApiUrl is OPTIONAL: unset → the WS3 cap/usage billing clients stay
  // disabled (their `?? null` semantics).
  peers: z.object({
    accountsApiUrl: z.string().default('http://localhost:3101'),
    agentsApiUrl: z.string().default('http://localhost:3102'),
    runtimeApiUrl: z.string().default('http://localhost:3104'),
    ws3ApiUrl: z.string().optional(),
  }),

  // Base URL embedded into workspace-invite / owner-promotion email links.
  appUrl: zNonEmpty.default('http://localhost:3105'),

  // OIDC issuer URL stamped into WIF federation setup payloads (Anthropic /
  // Vertex jwt-bearer exchanges). Public URL — app.nomik.ai is the platform's
  // public host (operator-confirmed; the old accounts.nomik.com default in the
  // WIF files was a stale domain).
  publicIssuerUrl: zNonEmpty.default('https://app.nomik.ai'),

  email: z.object({
    // Reply-To on invite/promotion mail. Provider/from are platform-owned env
    // (the shared @nomik/platform sender reads them directly).
    replyTo: z.string().default('support@nomik.ai'),
  }),

  connectors: z.object({
    // OAuth callback base-URL OVERRIDE — unset means "derive from the request".
    callbackBaseUrl: z.string().optional(),
  }),

  // Public API base-URL OVERRIDE for generated webhook URLs (workflows). Unset
  // means "derive from the request" — same pattern as connectors.callbackBaseUrl.
  publicApiBaseUrl: z.string().optional(),

  livekit: z.object({
    // Unset → voice features disabled (keys are secrets in .env).
    url: z.string().optional(),
  }),

  stripe: z.object({
    successUrl: zNonEmpty.default('http://localhost:3105/'),
    cancelUrl: zNonEmpty.default('http://localhost:3105/'),
    portalReturnUrl: zNonEmpty.default('http://localhost:3105/'),
  }),

  search: z.object({
    searxngUrl: z.string().optional(),
  }),
});

const raw = loadServiceConfig({
  service: 'workspaces-api',
  configDir: findConfigDir(__dirname),
  schema,
});

const config = {
  ...raw,
  // Trailing slash stripped once here so every link builder can concatenate.
  appUrl: raw.appUrl.replace(/\/+$/, ''),
};

export type AppConfig = typeof config;
export default config;
