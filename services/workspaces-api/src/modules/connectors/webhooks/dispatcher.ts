// 🟢 DOMAIN — per-kind webhook dispatcher.
//
// Single lookup table that the inbound-webhook route uses to find the right
// verifier + classifier for a given connector kind. Each entry shape:
//   verify(rawBody, headers, secret, opts?) → boolean
//   classify(payload, headers) → { class, reason }
//
// Keeps the receiver controller kind-agnostic — adding a new kind = drop
// a new adapter `webhook.ts` + add one row here.

import type { ConnectorKind } from '../types';
import type { EventClass } from '@nomik/platform/events';

import { verifyStripeSignature, classifyStripeEvent } from '../adapters/stripe/webhook';
import { verifyGithubSignature, classifyGithubEvent } from '../adapters/github/webhook';
import { verifySlackSignature, classifySlackEvent } from '../adapters/slack/webhook';
import { verifyHubspotSignature, classifyHubspotEvent } from '../adapters/hubspot/webhook';
import { verifyNotionSignature, classifyNotionEvent } from '../adapters/notion/webhook';
import { verifyLinearSignature, classifyLinearEvent } from '../adapters/linear/webhook';
import { verifyGoogleWorkspaceSignature, classifyGoogleWorkspaceEvent } from '../adapters/google_workspace/webhook';
import { verifySalesforceSignature, classifySalesforceEvent } from '../adapters/salesforce/webhook';
import { verifyJiraSignature, classifyJiraEvent } from '../adapters/jira/webhook';
import { verifyIntercomSignature, classifyIntercomEvent } from '../adapters/intercom/webhook';
import { verifyZendeskSignature, classifyZendeskEvent } from '../adapters/zendesk/webhook';
import { verifyTwilioSignature, classifyTwilioEvent } from '../adapters/twilio/webhook';
import { verifyWhatsappSignature, classifyWhatsappEvent } from '../adapters/whatsapp/webhook';
import { verifyCloudflareSignature, classifyCloudflareEvent } from '../adapters/cloudflare/webhook';
import { verifyMercurySignature, classifyMercuryEvent } from '../adapters/mercury/webhook';
import { verifyBrexSignature, classifyBrexEvent } from '../adapters/brex/webhook';
import { verifyRampSignature, classifyRampEvent } from '../adapters/ramp/webhook';
import { verifyWiseSignature, classifyWiseEvent } from '../adapters/wise/webhook';
import { verifyRevolutSignature, classifyRevolutEvent } from '../adapters/revolut/webhook';
import { verifyPlaidSignature, classifyPlaidEvent } from '../adapters/plaid/webhook';
import { verifyGocardlessSignature, classifyGocardlessEvent } from '../adapters/gocardless/webhook';
import { verifyLemonSqueezySignature, classifyLemonSqueezyEvent } from '../adapters/lemon_squeezy/webhook';
import { verifyPaddleSignature, classifyPaddleEvent } from '../adapters/paddle/webhook';
import { verifySupabaseSignature, classifySupabaseEvent } from '../adapters/supabase/webhook';
import { verifyAirtableSignature, classifyAirtableEvent } from '../adapters/airtable/webhook';
import { verifyQontoSignature, classifyQontoEvent } from '../adapters/qonto/webhook';
import { verifyZapierSignature, classifyZapierEvent } from '../adapters/zapier/webhook';
import { verifyVapiSignature, classifyVapiEvent } from '../adapters/vapi/webhook';
import { verifyLiveKitSignature, classifyLiveKitEvent } from '../adapters/livekit_voice/webhook';

export interface VerifyContext {
  rawBody: string | Buffer;
  headers: Record<string, string | undefined>;
  /** Full request URL (origin + path) — Twilio needs it; others ignore. */
  fullUrl?: string;
  /** Parsed form params — Twilio needs these; others ignore. */
  formParams?: Record<string, string>;
  /** Body parsed once (after JSON.parse). Used by classifiers; verifiers
   *  use the raw body. */
  payload?: Record<string, unknown>;
  /** HTTP method + uri — HubSpot v3 signs over them. */
  method?: string;
  requestUri?: string;
  /** Per-kind Google audience override (Pub/Sub JWT). */
  audience?: string;
  /** Replay-window override for tests. */
  freshnessSeconds?: number;
  now?: () => number;
}

export interface ClassifyContext {
  payload: Record<string, unknown>;
  headers: Record<string, string | undefined>;
  formParams?: Record<string, string>;
}

// Tier 2: verifiers can now be async (JWKS-fetching verifiers — Google
// Workspace + Plaid). Sync verifiers (the other 26) continue to satisfy
// this type by returning a boolean directly.
export type VerifyFn = (signingSecret: string, ctx: VerifyContext) => boolean | Promise<boolean>;
// `sourceEvent` (optional) is the RAW provider event name (e.g. 'invoice.payment_failed',
// 'pull_request.opened') — NOT kind-prefixed (the receiver prefixes it with the connector
// kind on the envelope). Adapters that collapse many provider events into one coarse `reason`
// (e.g. Stripe → 'dunning_or_churn') set this so a workflow trigger can still match the exact
// upstream event. Adapters that don't set it fall back to coarse `type` matching.
export type ClassifyFn = (ctx: ClassifyContext) => { class: EventClass; reason: string; sourceEvent?: string };

interface WebhookHandlers {
  verify: VerifyFn;
  classify: ClassifyFn;
}

const HANDLERS: Partial<Record<ConnectorKind, WebhookHandlers>> = {
  stripe: {
    verify: (secret, ctx) => verifyStripeSignature(ctx.rawBody, ctx.headers['stripe-signature'] ?? '', secret, { freshnessSeconds: ctx.freshnessSeconds, now: ctx.now }),
    classify: (ctx) => classifyStripeEvent(String((ctx.payload as any)?.type ?? ''), ctx.payload),
  },
  github: {
    verify: (secret, ctx) => verifyGithubSignature(ctx.rawBody, ctx.headers['x-hub-signature-256'] ?? '', secret),
    classify: (ctx) => classifyGithubEvent(String(ctx.headers['x-github-event'] ?? ''), ctx.payload),
  },
  slack: {
    verify: (secret, ctx) => verifySlackSignature(ctx.rawBody, ctx.headers['x-slack-signature'] ?? '', ctx.headers['x-slack-request-timestamp'] ?? '', secret, { freshnessSeconds: ctx.freshnessSeconds, now: ctx.now }),
    classify: (ctx) => classifySlackEvent(ctx.payload),
  },
  hubspot: {
    verify: (secret, ctx) => verifyHubspotSignature(ctx.rawBody, ctx.headers['x-hubspot-signature-v3'] ?? '', ctx.headers['x-hubspot-request-timestamp'] ?? '', ctx.method ?? 'POST', ctx.requestUri ?? '', secret, { freshnessSeconds: ctx.freshnessSeconds, now: ctx.now }),
    classify: (ctx) => {
      const arr = (ctx.payload as any)?.[0] ?? ctx.payload;
      return classifyHubspotEvent(arr ?? {});
    },
  },
  notion: {
    verify: (secret, ctx) => verifyNotionSignature(ctx.rawBody, ctx.headers['x-notion-signature'] ?? '', secret),
    classify: (ctx) => classifyNotionEvent(ctx.payload as any),
  },
  linear: {
    verify: (secret, ctx) => verifyLinearSignature(ctx.rawBody, ctx.headers['linear-signature'] ?? '', secret),
    classify: (ctx) => classifyLinearEvent(ctx.payload as any),
  },
  google_workspace: {
    // Tier 2.2 — async crypto verify (JWKS fetch + jwtVerify). The receiver
    // awaits the verify result so this lands as a 401 + audit row on any
    // signature / claim failure.
    verify: (_secret, ctx) => verifyGoogleWorkspaceSignature(ctx.headers['authorization'] ?? '', ctx.audience ?? ''),
    classify: (ctx) => classifyGoogleWorkspaceEvent((ctx.payload as any)?.message?.data ? JSON.parse(Buffer.from(String((ctx.payload as any).message.data), 'base64').toString('utf8')) : {}),
  },
  salesforce: {
    verify: (secret, ctx) => verifySalesforceSignature(ctx.rawBody, ctx.headers['x-salesforce-signature'] ?? '', secret),
    classify: (ctx) => classifySalesforceEvent(ctx.payload as any),
  },
  jira: {
    verify: (secret, ctx) => verifyJiraSignature(ctx.rawBody, ctx.headers['x-hub-signature'] ?? '', secret),
    classify: (ctx) => classifyJiraEvent(ctx.payload as any),
  },
  intercom: {
    verify: (secret, ctx) => verifyIntercomSignature(ctx.rawBody, ctx.headers['x-hub-signature'] ?? '', secret),
    classify: (ctx) => classifyIntercomEvent(ctx.payload as any),
  },
  zendesk: {
    verify: (secret, ctx) => verifyZendeskSignature(ctx.rawBody, ctx.headers['x-zendesk-webhook-signature-256'] ?? '', ctx.headers['x-zendesk-webhook-signature-timestamp'] ?? '', secret, { freshnessSeconds: ctx.freshnessSeconds, now: ctx.now }),
    classify: (ctx) => classifyZendeskEvent(ctx.payload as any),
  },
  twilio: {
    verify: (authToken, ctx) => verifyTwilioSignature(ctx.fullUrl ?? '', ctx.formParams ?? {}, ctx.headers['x-twilio-signature'] ?? '', authToken),
    classify: (ctx) => classifyTwilioEvent((ctx.formParams ?? {}) as any),
  },
  whatsapp: {
    verify: (secret, ctx) => verifyWhatsappSignature(ctx.rawBody, ctx.headers['x-hub-signature-256'] ?? '', secret),
    classify: (ctx) => classifyWhatsappEvent(ctx.payload as any),
  },
  cloudflare: {
    verify: (secret, ctx) => verifyCloudflareSignature(ctx.rawBody, ctx.headers['x-webhook-signature'], ctx.headers['cf-webhook-auth'], secret),
    classify: (ctx) => classifyCloudflareEvent(ctx.payload as any),
  },
  mercury: {
    verify: (secret, ctx) => verifyMercurySignature(ctx.rawBody, ctx.headers['x-mercury-webhook-signature'] ?? '', secret),
    classify: (ctx) => classifyMercuryEvent(ctx.payload as any),
  },
  brex: {
    verify: (secret, ctx) => verifyBrexSignature(ctx.rawBody, ctx.headers['webhook-signature'] ?? '', secret),
    classify: (ctx) => classifyBrexEvent(ctx.payload as any),
  },
  ramp: {
    verify: (secret, ctx) => verifyRampSignature(ctx.rawBody, ctx.headers['x-ramp-webhook-signature'] ?? '', secret),
    classify: (ctx) => classifyRampEvent(ctx.payload as any),
  },
  wise: {
    verify: (secret, ctx) => verifyWiseSignature(ctx.rawBody, ctx.headers['x-signature-sha256'] ?? ctx.headers['x-signature'] ?? '', secret),
    classify: (ctx) => classifyWiseEvent(ctx.payload as any),
  },
  revolut: {
    verify: (secret, ctx) => verifyRevolutSignature(ctx.rawBody, ctx.headers['revolut-signature'] ?? '', ctx.headers['revolut-request-timestamp'] ?? '', secret, { freshnessSeconds: ctx.freshnessSeconds, now: ctx.now }),
    classify: (ctx) => classifyRevolutEvent(ctx.payload as any),
  },
  plaid: {
    verify: (_secret, ctx) => verifyPlaidSignature(ctx.rawBody, ctx.headers['plaid-verification'] ?? ''),
    classify: (ctx) => classifyPlaidEvent(ctx.payload as any),
  },
  gocardless: {
    verify: (secret, ctx) => verifyGocardlessSignature(ctx.rawBody, ctx.headers['webhook-signature'] ?? '', secret),
    classify: (ctx) => {
      const first = (ctx.payload as any)?.events?.[0] ?? {};
      return classifyGocardlessEvent(first);
    },
  },
  lemon_squeezy: {
    verify: (secret, ctx) => verifyLemonSqueezySignature(ctx.rawBody, ctx.headers['x-signature'] ?? '', secret),
    classify: (ctx) => classifyLemonSqueezyEvent(String(ctx.headers['x-event-name'] ?? (ctx.payload as any)?.meta?.event_name ?? '')),
  },
  paddle: {
    verify: (secret, ctx) => verifyPaddleSignature(ctx.rawBody, ctx.headers['paddle-signature'] ?? '', secret, { freshnessSeconds: ctx.freshnessSeconds, now: ctx.now }),
    classify: (ctx) => classifyPaddleEvent(String((ctx.payload as any)?.event_type ?? '')),
  },
  supabase: {
    verify: (secret, ctx) => verifySupabaseSignature(ctx.rawBody, ctx.headers['x-webhook-signature'], ctx.headers['authorization'], secret),
    classify: (ctx) => classifySupabaseEvent(ctx.payload as any),
  },
  airtable: {
    verify: (secret, ctx) => verifyAirtableSignature(ctx.rawBody, ctx.headers['x-airtable-content-mac'] ?? '', secret),
    classify: (ctx) => classifyAirtableEvent(ctx.payload as any),
  },
  qonto: {
    verify: (secret, ctx) => verifyQontoSignature(ctx.rawBody, ctx.headers['x-qonto-signature'] ?? '', secret),
    classify: (ctx) => classifyQontoEvent(ctx.payload as any),
  },
  zapier: {
    verify: (secret, ctx) => verifyZapierSignature(ctx.rawBody, ctx.headers['x-zapier-signature'] ?? '', secret, { freshnessSeconds: ctx.freshnessSeconds, now: ctx.now }),
    classify: (ctx) => classifyZapierEvent(ctx.payload),
  },
  vapi: {
    verify: (secret, ctx) => verifyVapiSignature(ctx.rawBody, ctx.headers['x-vapi-secret'] ?? '', secret),
    classify: (ctx) => classifyVapiEvent(ctx.payload as any),
  },
  livekit_voice: {
    // LiveKit signs the body hash into an HS256 JWT in the Authorization header.
    // apiKey is the connector binding's stored signing secret here.
    verify: (apiSecret, ctx) => verifyLiveKitSignature(apiSecret, ctx.headers['authorization'] ?? '', ctx.rawBody),
    classify: (ctx) => classifyLiveKitEvent(ctx.payload),
  },
};

export function getWebhookHandlers(kind: ConnectorKind): WebhookHandlers | undefined {
  return HANDLERS[kind];
}

/** Kinds that have an inbound webhook surface registered. Used by the
 *  receiver-route 404 path + the catalog endpoint's emits[] filter. */
export function listInboundCapableKinds(): ConnectorKind[] {
  return Object.keys(HANDLERS) as ConnectorKind[];
}
