// Connector descriptor table — the SINGLE SOURCE for every factory-built connector
// (MISSING-CONNECTORS spec Part B). Each row → a real registered connector calling
// the provider's OFFICIAL API. Adding a connector = adding ONE row here (plus the
// kind slug + DB-CHECK migration); the factory feeds registry + scope + risk.
//
// Auth config (oauth URLs, api_key scheme) is sourced from each provider's developer
// docs — a wrong OAuth URL is a silent prod bug, so unverified providers stay out.
//
// SEED BATCH (proves the machine + all CI gates). Tiers 1–4 from the spec are
// appended to MARKETPLACE_DESCRIPTORS in the same shape.

import type { ScopePolicy } from '../scopePolicy';
import type { Connector, ConnectorKind } from '../types';
import { type ConnectorDescriptor, makeConnectorFromDescriptor, scopePolicyFromDescriptor } from './factory';
import { TIER2_DESCRIPTORS } from './tier2';
import { TIER3A_DESCRIPTORS } from './tier3a';
import { TIER3B_DESCRIPTORS } from './tier3b';
import { TIER3C_DESCRIPTORS } from './tier3c';
import { TIER3D_DESCRIPTORS } from './tier3d';
import { TIER4A_DESCRIPTORS } from './tier4a';
import { TIER4B_DESCRIPTORS } from './tier4b';
import { TIER4C_DESCRIPTORS } from './tier4c';
import { TIER4D_DESCRIPTORS } from './tier4d';
import { TIER4E_DESCRIPTORS } from './tier4e';
import { TIER4F_DESCRIPTORS } from './tier4f';
// EU-360 (EU-360-RECIPE-AND-CONNECTOR-GAP spec) — EU-specific connectors.
import { EU1A_DESCRIPTORS } from './eu1a';
import { EU1B_DESCRIPTORS } from './eu1b';
import { EU2A_DESCRIPTORS } from './eu2a';
import { EU2B_DESCRIPTORS } from './eu2b';
import { EU2C_DESCRIPTORS } from './eu2c';
import { EU2D_DESCRIPTORS } from './eu2d';
import { EU2E_DESCRIPTORS } from './eu2e';
import { EULOWA_DESCRIPTORS } from './eulowa';
import { EU3A_DESCRIPTORS } from './eu3a';
import { EU3B_DESCRIPTORS } from './eu3b';
import { EU3C_DESCRIPTORS } from './eu3c';
import { EU3D_DESCRIPTORS } from './eu3d';
import { EULOWB_DESCRIPTORS } from './eulowb';
import { EU_EXTRA_DESCRIPTORS } from './eu_extra';

const SEED_AND_TIER1: readonly ConnectorDescriptor[] = [
  // ── api_key · workspace-shared ──────────────────────────────────────────────
  { kind: 'apollo_io', displayName: 'Apollo.io', category: 'Sales intelligence', auth: 'api_key', authScheme: 'header', authParam: 'X-Api-Key', baseURL: 'https://api.apollo.io', risk: 'data', scope: 'workspace_only', demand: 25 },
  { kind: 'klaviyo', displayName: 'Klaviyo', category: 'Marketing', auth: 'api_key', authScheme: 'header', authParam: 'Authorization', authPrefix: 'Klaviyo-API-Key ', baseURL: 'https://a.klaviyo.com', risk: 'outbound', scope: 'workspace_only', emits: ['threshold'], demand: 15 },
  { kind: 'shipstation', displayName: 'ShipStation', category: 'Shipping', auth: 'basic', baseURL: 'https://ssapi.shipstation.com', risk: 'data', scope: 'workspace_only', demand: 19 },
  { kind: 'posthog', displayName: 'PostHog', category: 'Product analytics', auth: 'api_key', authScheme: 'bearer', baseURL: 'https://app.posthog.com', risk: 'data', scope: 'workspace_only', demand: 18 },
  // ── per-member identity (CPB `either`) ──────────────────────────────────────
  { kind: 'calendly', displayName: 'Calendly', category: 'Scheduling', auth: 'api_key', authScheme: 'bearer', baseURL: 'https://api.calendly.com', risk: 'outbound', scope: 'either', tokenIdentity: 'user', emits: ['routine'], demand: 39 },
  { kind: 'linkedin', displayName: 'LinkedIn', category: 'Social', auth: 'oauth', baseURL: 'https://api.linkedin.com', oauth: { authorizeUrl: 'https://www.linkedin.com/oauth/v2/authorization', tokenUrl: 'https://www.linkedin.com/oauth/v2/accessToken', scopes: ['openid', 'profile', 'w_member_social'] }, risk: 'outbound', scope: 'either', tokenIdentity: 'user', emits: ['routine'], demand: 65 },

  // ── Tier 1 (≥10 recipes) — real endpoints, official APIs (REST/GraphQL passthrough) ──
  { kind: 'shopify', displayName: 'Shopify', category: 'E-commerce', auth: 'oauth', baseURL: 'https://{shop}.myshopify.com/admin/api/2024-10', oauth: { authorizeUrl: 'https://{shop}.myshopify.com/admin/oauth/authorize', tokenUrl: 'https://{shop}.myshopify.com/admin/oauth/access_token', scopes: ['read_orders', 'write_orders', 'read_products', 'write_products', 'read_customers'] }, risk: 'money', scope: 'workspace_only', emits: ['threshold'], demand: 77 }, // {shop} from credential
  { kind: 'docusign', displayName: 'DocuSign', category: 'E-signature', auth: 'oauth', baseURL: 'https://{server}.docusign.net/restapi/v2.1', oauth: { authorizeUrl: 'https://account.docusign.com/oauth/auth', tokenUrl: 'https://account.docusign.com/oauth/token', scopes: ['signature', 'extended'], offline: true }, risk: 'outbound', scope: 'either', tokenIdentity: 'user', emits: ['approval'], demand: 49 }, // {server} per-account
  { kind: 'instagram', displayName: 'Instagram', category: 'Social', auth: 'oauth', baseURL: 'https://graph.instagram.com', oauth: { authorizeUrl: 'https://api.instagram.com/oauth/authorize', tokenUrl: 'https://api.instagram.com/oauth/access_token', scopes: ['instagram_business_basic', 'instagram_business_content_publish'] }, risk: 'outbound', scope: 'either', tokenIdentity: 'user', demand: 45 },
  { kind: 'pipedrive', displayName: 'Pipedrive', category: 'CRM', auth: 'oauth', baseURL: 'https://api.pipedrive.com/v1', oauth: { authorizeUrl: 'https://oauth.pipedrive.com/oauth/authorize', tokenUrl: 'https://oauth.pipedrive.com/oauth/token', scopes: ['deals:full', 'persons:full', 'contacts:full'], offline: true }, risk: 'data', scope: 'workspace_only', demand: 40 },
  { kind: 'microsoft_365', displayName: 'Microsoft 365', category: 'Productivity', auth: 'oauth', baseURL: 'https://graph.microsoft.com/v1.0', oauth: { authorizeUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize', tokenUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/token', scopes: ['offline_access', 'User.Read', 'Mail.Send', 'Mail.ReadWrite', 'Calendars.ReadWrite', 'Files.ReadWrite'], offline: true }, risk: 'outbound', scope: 'either', tokenIdentity: 'user', emits: ['mention'], demand: 38 },
  { kind: 'google_business_profile', displayName: 'Google Business Profile', category: 'Local marketing', auth: 'oauth', baseURL: 'https://mybusinessaccountmanagement.googleapis.com/v1', oauth: { authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth', tokenUrl: 'https://oauth2.googleapis.com/token', scopes: ['https://www.googleapis.com/auth/business.manage'], offline: true }, risk: 'outbound', scope: 'workspace_only', demand: 37 },
  { kind: 'mailchimp', displayName: 'Mailchimp', category: 'Email marketing', auth: 'oauth', baseURL: 'https://{dc}.api.mailchimp.com/3.0', oauth: { authorizeUrl: 'https://login.mailchimp.com/oauth2/authorize', tokenUrl: 'https://login.mailchimp.com/oauth2/token', scopes: [] }, risk: 'outbound', scope: 'workspace_only', emits: ['threshold'], demand: 35 }, // {dc} per-account
  { kind: 'asana', displayName: 'Asana', category: 'Project management', auth: 'oauth', baseURL: 'https://app.asana.com/api/1.0', oauth: { authorizeUrl: 'https://app.asana.com/-/oauth_authorize', tokenUrl: 'https://app.asana.com/-/oauth_token', scopes: ['default'], offline: true }, risk: 'data', scope: 'workspace_only', demand: 27 },
  { kind: 'xero', displayName: 'Xero', category: 'Accounting', auth: 'oauth', baseURL: 'https://api.xero.com/api.xro/2.0', oauth: { authorizeUrl: 'https://login.xero.com/identity/connect/authorize', tokenUrl: 'https://identity.xero.com/connect/token', scopes: ['offline_access', 'accounting.transactions', 'accounting.contacts'], offline: true }, risk: 'money', scope: 'workspace_only', emits: ['threshold'], demand: 26 },
  { kind: 'fireflies', displayName: 'Fireflies.ai', category: 'Meeting intelligence', auth: 'api_key', baseURL: 'https://api.fireflies.ai/graphql', authScheme: 'bearer', graphql: true, risk: 'data', scope: 'either', tokenIdentity: 'user', demand: 24 },
  { kind: 'buffer', displayName: 'Buffer', category: 'Social', auth: 'oauth', baseURL: 'https://api.bufferapp.com/1', oauth: { authorizeUrl: 'https://bufferapp.com/oauth2/authorize', tokenUrl: 'https://api.bufferapp.com/1/oauth2/token.json', scopes: [] }, risk: 'outbound', scope: 'workspace_only', demand: 23 },
  { kind: 'typeform', displayName: 'Typeform', category: 'Forms', auth: 'oauth', baseURL: 'https://api.typeform.com', oauth: { authorizeUrl: 'https://api.typeform.com/oauth/authorize', tokenUrl: 'https://api.typeform.com/oauth/token', scopes: ['offline', 'forms:read', 'responses:read', 'webhooks:write'], offline: true }, risk: 'data', scope: 'workspace_only', demand: 21 },
  { kind: 'harvest', displayName: 'Harvest', category: 'Time tracking', auth: 'oauth', baseURL: 'https://api.harvestapp.com/v2', oauth: { authorizeUrl: 'https://id.getharvest.com/oauth2/authorize', tokenUrl: 'https://id.getharvest.com/api/v2/oauth2/token', scopes: ['all'] }, risk: 'data', scope: 'either', tokenIdentity: 'user', demand: 20 },
  { kind: 'jobber', displayName: 'Jobber', category: 'Field service', auth: 'oauth', baseURL: 'https://api.getjobber.com/api/graphql', oauth: { authorizeUrl: 'https://api.getjobber.com/api/oauth/authorize', tokenUrl: 'https://api.getjobber.com/api/oauth/token', scopes: [] }, risk: 'data', scope: 'workspace_only', graphql: true, demand: 20 },
  { kind: 'okta', displayName: 'Okta', category: 'Identity', auth: 'api_key', baseURL: 'https://{domain}/api/v1', authScheme: 'header', authParam: 'Authorization', authPrefix: 'SSWS ', risk: 'access', scope: 'workspace_only', emits: ['approval'], demand: 20 }, // {domain} = org Okta domain
  { kind: 'pandadoc', displayName: 'PandaDoc', category: 'E-signature', auth: 'oauth', baseURL: 'https://api.pandadoc.com/public/v1', oauth: { authorizeUrl: 'https://app.pandadoc.com/oauth2/authorize', tokenUrl: 'https://api.pandadoc.com/oauth2/access_token', scopes: ['read+write'] }, risk: 'outbound', scope: 'either', tokenIdentity: 'user', emits: ['approval'], demand: 20 },
  { kind: 'toggl', displayName: 'Toggl Track', category: 'Time tracking', auth: 'basic', baseURL: 'https://api.track.toggl.com/api/v9', risk: 'data', scope: 'either', tokenIdentity: 'user', demand: 20 }, // Basic: API token as username
  { kind: 'clio', displayName: 'Clio', category: 'Legal', auth: 'oauth', baseURL: 'https://app.clio.com/api/v4', oauth: { authorizeUrl: 'https://app.clio.com/oauth/authorize', tokenUrl: 'https://app.clio.com/oauth/token', scopes: [], offline: true }, risk: 'data', scope: 'workspace_only', demand: 19 },
  { kind: 'mindbody', displayName: 'Mindbody', category: 'Fitness & wellness', auth: 'api_key', baseURL: 'https://api.mindbodyonline.com/public/v6', authScheme: 'header', authParam: 'Api-Key', risk: 'data', scope: 'workspace_only', demand: 19 }, // + SiteId header per call
  { kind: 'otter', displayName: 'Otter.ai', category: 'Meeting intelligence', auth: 'oauth', baseURL: 'https://api.otter.ai', oauth: { authorizeUrl: 'https://api.otter.ai/oauth/authorize', tokenUrl: 'https://api.otter.ai/oauth/token', scopes: [] }, risk: 'data', scope: 'either', tokenIdentity: 'user', demand: 19 }, // UNVERIFIED — Otter Connect is enterprise-gated
  { kind: 'square', displayName: 'Square', category: 'Payments', auth: 'oauth', sdkPackage: 'square', baseURL: 'https://connect.squareup.com/v2', oauth: { authorizeUrl: 'https://connect.squareup.com/oauth2/authorize', tokenUrl: 'https://connect.squareup.com/oauth2/token', scopes: ['MERCHANT_PROFILE_READ', 'PAYMENTS_READ', 'PAYMENTS_WRITE', 'ORDERS_READ', 'ORDERS_WRITE'] }, risk: 'money', scope: 'workspace_only', emits: ['threshold'], demand: 19 },
  { kind: 'bonsai', displayName: 'Bonsai', category: 'Freelance ops', auth: 'oauth', baseURL: 'https://api.hellobonsai.com/v1', oauth: { authorizeUrl: 'https://www.hellobonsai.com/oauth/authorize', tokenUrl: 'https://www.hellobonsai.com/oauth/token', scopes: [] }, risk: 'money', scope: 'workspace_only', demand: 18 }, // UNVERIFIED — no public API
  { kind: 'glofox', displayName: 'Glofox', category: 'Fitness & wellness', auth: 'api_key', baseURL: 'https://gf-api.aws.glofox.com/prod/2.0', authScheme: 'header', authParam: 'x-api-key', risk: 'data', scope: 'workspace_only', demand: 18 }, // partnership-gated
  { kind: 'microsoft_entra', displayName: 'Microsoft Entra ID', category: 'Identity', auth: 'oauth', baseURL: 'https://graph.microsoft.com/v1.0', oauth: { authorizeUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize', tokenUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/token', scopes: ['offline_access', 'User.Read.All', 'Group.Read.All', 'Directory.ReadWrite.All'], offline: true }, risk: 'access', scope: 'workspace_only', emits: ['approval'], demand: 17 },
  { kind: 'zoom', displayName: 'Zoom', category: 'Video', auth: 'oauth', baseURL: 'https://api.zoom.us/v2', oauth: { authorizeUrl: 'https://zoom.us/oauth/authorize', tokenUrl: 'https://zoom.us/oauth/token', scopes: ['user:read', 'meeting:read', 'meeting:write'] }, risk: 'outbound', scope: 'either', tokenIdentity: 'user', emits: ['mention'], demand: 17 },
  { kind: 'gorgias', displayName: 'Gorgias', category: 'Support', auth: 'oauth', baseURL: 'https://{subdomain}.gorgias.com/api', oauth: { authorizeUrl: 'https://{subdomain}.gorgias.com/oauth/authorize', tokenUrl: 'https://{subdomain}.gorgias.com/oauth/token', scopes: ['openid', 'email', 'profile', 'offline', 'tickets:read', 'tickets:write'], offline: true }, risk: 'outbound', scope: 'workspace_only', emits: ['mention'], demand: 16 }, // {subdomain} per-account
  { kind: 'honeybook', displayName: 'HoneyBook', category: 'Client management', auth: 'oauth', baseURL: 'https://api.honeybook.com/v1', oauth: { authorizeUrl: 'https://api.honeybook.com/oauth/authorize', tokenUrl: 'https://api.honeybook.com/oauth/token', scopes: [] }, risk: 'money', scope: 'workspace_only', demand: 16 }, // UNVERIFIED — no public API
  { kind: 'mixpanel', displayName: 'Mixpanel', category: 'Analytics', auth: 'basic', baseURL: 'https://mixpanel.com/api', risk: 'data', scope: 'workspace_only', demand: 16 }, // Basic: service-account user:secret
  { kind: 'freshbooks', displayName: 'FreshBooks', category: 'Accounting', auth: 'oauth', baseURL: 'https://api.freshbooks.com', oauth: { authorizeUrl: 'https://auth.freshbooks.com/oauth/authorize', tokenUrl: 'https://api.freshbooks.com/auth/oauth/token', scopes: [], offline: true }, risk: 'money', scope: 'workspace_only', emits: ['approval'], demand: 15 },
  { kind: 'housecall_pro', displayName: 'Housecall Pro', category: 'Field service', auth: 'oauth', baseURL: 'https://api.housecallpro.com', oauth: { authorizeUrl: 'https://api.housecallpro.com/oauth/authorize', tokenUrl: 'https://api.housecallpro.com/oauth/token', scopes: [], offline: true }, risk: 'data', scope: 'workspace_only', demand: 15 },
  { kind: 'cal_com', displayName: 'Cal.com', category: 'Scheduling', auth: 'oauth', baseURL: 'https://api.cal.com/v2', oauth: { authorizeUrl: 'https://api.cal.com/oauth/authorize', tokenUrl: 'https://api.cal.com/oauth/token', scopes: [], offline: true }, risk: 'outbound', scope: 'either', tokenIdentity: 'user', demand: 14 },
  { kind: 'easypost', displayName: 'EasyPost', category: 'Shipping', auth: 'basic', baseURL: 'https://api.easypost.com/v2', risk: 'data', scope: 'workspace_only', demand: 14 }, // Basic: API key as username, empty password
  { kind: 'airbnb', displayName: 'Airbnb', category: 'Hospitality', auth: 'api_key', baseURL: 'https://api.airbnb.com/v2', authScheme: 'bearer', risk: 'outbound', scope: 'workspace_only', demand: 13 }, // UNVERIFIED — partner-gated API
  { kind: 'canva', displayName: 'Canva', category: 'Design', auth: 'oauth', baseURL: 'https://api.canva.com/rest/v1', oauth: { authorizeUrl: 'https://www.canva.com/api/oauth/authorize', tokenUrl: 'https://api.canva.com/rest/v1/oauth/token', scopes: ['design:content:read', 'design:content:write', 'asset:read', 'asset:write', 'profile:read'], offline: true }, risk: 'outbound', scope: 'either', tokenIdentity: 'user', demand: 13 },
  { kind: 'freshdesk', displayName: 'Freshdesk', category: 'Support', auth: 'basic', baseURL: 'https://{domain}.freshdesk.com/api/v2', risk: 'outbound', scope: 'workspace_only', demand: 13 }, // {domain} per-tenant; Basic: API key as username
  { kind: 'rippling', displayName: 'Rippling', category: 'HR / payroll', auth: 'oauth', baseURL: 'https://api.rippling.com', oauth: { authorizeUrl: 'https://app.rippling.com/api/o/authorize/', tokenUrl: 'https://api.rippling.com/api/o/token/', scopes: ['employees:read', 'companies:read'], offline: true }, risk: 'org', scope: 'workspace_only', demand: 13 },
  { kind: 'amplitude', displayName: 'Amplitude', category: 'Analytics', auth: 'basic', baseURL: 'https://amplitude.com/api/2', risk: 'data', scope: 'workspace_only', demand: 12 }, // Basic: api key user, secret pass
  { kind: 'datadog', displayName: 'Datadog', category: 'Observability', auth: 'api_key', baseURL: 'https://api.datadoghq.com', authScheme: 'header', authParam: 'DD-API-KEY', risk: 'release', scope: 'workspace_only', demand: 12 }, // + DD-APPLICATION-KEY for reads
  { kind: 'inflow', displayName: 'inFlow Inventory', category: 'Inventory', auth: 'api_key', baseURL: 'https://cloudapi.inflowinventory.com', authScheme: 'bearer', risk: 'data', scope: 'workspace_only', demand: 12 },
  { kind: 'make', displayName: 'Make', category: 'Automation', auth: 'oauth', baseURL: 'https://{zone}.make.com/api/v2', oauth: { authorizeUrl: 'https://www.make.com/oauth/v2/authorize', tokenUrl: 'https://www.make.com/oauth/v2/token', scopes: ['scenarios:read', 'scenarios:write'], offline: true }, risk: 'outbound', scope: 'workspace_only', demand: 12 }, // {zone} eu1/us1/…
  { kind: 'pagerduty', displayName: 'PagerDuty', category: 'Incident management', auth: 'api_key', baseURL: 'https://api.pagerduty.com', authScheme: 'header', authParam: 'Authorization', authPrefix: 'Token token=', risk: 'outbound', scope: 'workspace_only', demand: 12 },
  { kind: 'productboard', displayName: 'Productboard', category: 'Product management', auth: 'oauth', baseURL: 'https://api.productboard.com', oauth: { authorizeUrl: 'https://app.productboard.com/oauth2/authorize', tokenUrl: 'https://app.productboard.com/oauth2/token', scopes: [], offline: true }, risk: 'data', scope: 'workspace_only', demand: 12 },
  { kind: 'youtube', displayName: 'YouTube', category: 'Video', auth: 'oauth', baseURL: 'https://www.googleapis.com/youtube/v3', oauth: { authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth', tokenUrl: 'https://oauth2.googleapis.com/token', scopes: ['https://www.googleapis.com/auth/youtube', 'https://www.googleapis.com/auth/youtube.upload'], offline: true }, risk: 'outbound', scope: 'either', tokenIdentity: 'user', demand: 12 },
  { kind: 'donorbox', displayName: 'Donorbox', category: 'Fundraising', auth: 'basic', baseURL: 'https://donorbox.org/api/v1', risk: 'money', scope: 'workspace_only', demand: 11 }, // Basic: email user, API key pass
  { kind: 'etsy', displayName: 'Etsy', category: 'E-commerce', auth: 'oauth', baseURL: 'https://api.etsy.com/v3', oauth: { authorizeUrl: 'https://www.etsy.com/oauth/connect', tokenUrl: 'https://api.etsy.com/v3/public/oauth/token', scopes: ['listings_r', 'listings_w', 'transactions_r', 'shops_r'], offline: true }, risk: 'data', scope: 'workspace_only', demand: 11 }, // + x-api-key header
  { kind: 'bamboohr', displayName: 'BambooHR', category: 'HR', auth: 'basic', baseURL: 'https://api.bamboohr.com/api/gateway.php/{domain}/v1', risk: 'org', scope: 'workspace_only', demand: 10 }, // {domain} per-tenant; Basic: API key user
  { kind: 'bloomerang', displayName: 'Bloomerang', category: 'Fundraising / CRM', auth: 'oauth', baseURL: 'https://api.bloomerang.com/v2', oauth: { authorizeUrl: 'https://crm.bloomerang.com/Authorize', tokenUrl: 'https://api.bloomerang.com/v2/oauth/token', scopes: ['Standard'], offline: true }, risk: 'money', scope: 'workspace_only', demand: 10 },
  { kind: 'dealersocket', displayName: 'DealerSocket', category: 'Automotive CRM', auth: 'api_key', baseURL: 'https://api.dealersocket.com', authScheme: 'bearer', risk: 'data', scope: 'workspace_only', demand: 10 }, // UNVERIFIED — partner-gated
  { kind: 'faire', displayName: 'Faire', category: 'Wholesale', auth: 'api_key', baseURL: 'https://www.faire.com/external-api/v2', authScheme: 'header', authParam: 'X-FAIRE-ACCESS-TOKEN', risk: 'data', scope: 'workspace_only', demand: 10 },
  { kind: 'follow_up_boss', displayName: 'Follow Up Boss', category: 'Real estate CRM', auth: 'basic', baseURL: 'https://api.followupboss.com/v1', risk: 'data', scope: 'workspace_only', demand: 10 }, // Basic: API key as username
  { kind: 'tekmetric', displayName: 'Tekmetric', category: 'Auto repair', auth: 'api_key', baseURL: 'https://shop.tekmetric.com/api/v1', authScheme: 'bearer', risk: 'data', scope: 'workspace_only', demand: 10 },
  { kind: 'tiktok', displayName: 'TikTok', category: 'Social', auth: 'oauth', baseURL: 'https://open.tiktokapis.com/v2', oauth: { authorizeUrl: 'https://www.tiktok.com/v2/auth/authorize/', tokenUrl: 'https://open.tiktokapis.com/v2/oauth/token/', scopes: ['user.info.basic', 'video.upload', 'video.publish'], offline: true }, risk: 'outbound', scope: 'either', tokenIdentity: 'user', demand: 10 },
  { kind: 'whatsapp_business', displayName: 'WhatsApp Business', category: 'Messaging', auth: 'api_key', baseURL: 'https://graph.facebook.com/v21.0', authScheme: 'bearer', risk: 'data', scope: 'workspace_only', demand: 10 }, // system-user token; phone-number-id per send
];

/** All marketplace descriptors across tiers (seed + Tier 1 inline, Tiers 2–4 by file). */
const ALL_MARKETPLACE: readonly ConnectorDescriptor[] = [
  ...SEED_AND_TIER1,
  ...TIER2_DESCRIPTORS,
  ...TIER3A_DESCRIPTORS,
  ...TIER3B_DESCRIPTORS,
  ...TIER3C_DESCRIPTORS,
  ...TIER3D_DESCRIPTORS,
  ...TIER4A_DESCRIPTORS,
  ...TIER4B_DESCRIPTORS,
  ...TIER4C_DESCRIPTORS,
  ...TIER4D_DESCRIPTORS,
  ...TIER4E_DESCRIPTORS,
  ...TIER4F_DESCRIPTORS,
  ...EU1A_DESCRIPTORS,
  ...EU1B_DESCRIPTORS,
  ...EU2A_DESCRIPTORS,
  ...EU2B_DESCRIPTORS,
  ...EU2C_DESCRIPTORS,
  ...EU2D_DESCRIPTORS,
  ...EU2E_DESCRIPTORS,
  ...EULOWA_DESCRIPTORS,
  ...EU3A_DESCRIPTORS,
  ...EU3B_DESCRIPTORS,
  ...EU3C_DESCRIPTORS,
  ...EU3D_DESCRIPTORS,
  ...EULOWB_DESCRIPTORS,
  ...EU_EXTRA_DESCRIPTORS,
];

// First-wins dedup: a kind authored in two tier files (chunk-boundary overlap) or
// already covered by an earlier tier collapses to its FIRST (earliest, most-verified)
// descriptor. Keeps the catalog clean + the sync-generated CONNECTOR_KINDS unique, so
// new tiers can't break the build on an accidental repeat.
export const MARKETPLACE_DESCRIPTORS: readonly ConnectorDescriptor[] =
  ALL_MARKETPLACE.filter((d, i, a) => a.findIndex((x) => x.kind === d.kind) === i);

/** kind → real Connector (spread into the registry). */
export const MARKETPLACE_CONNECTORS: Partial<Record<ConnectorKind, Connector>> =
  Object.fromEntries(MARKETPLACE_DESCRIPTORS.map((d) => [d.kind, makeConnectorFromDescriptor(d)])) as Partial<Record<ConnectorKind, Connector>>;

/** kind → ScopePolicy (spread into the exhaustive SCOPE_POLICY). */
export const MARKETPLACE_SCOPE_POLICIES: Record<string, ScopePolicy> =
  Object.fromEntries(MARKETPLACE_DESCRIPTORS.map((d) => [d.kind, scopePolicyFromDescriptor(d)]));

/** The descriptor kinds that bind per-member (`either`) — feeds the classification gate. */
export const MARKETPLACE_EITHER_KINDS: readonly string[] =
  MARKETPLACE_DESCRIPTORS.filter((d) => d.scope === 'either').map((d) => d.kind);

/** All marketplace kind slugs (for the CONNECTOR_KINDS union + the DB-CHECK migration). */
export const MARKETPLACE_KINDS: readonly string[] = MARKETPLACE_DESCRIPTORS.map((d) => d.kind);

/** kind → the descriptor's free-text product category (e.g. 'E-commerce',
 *  'Accounting'). The catalog endpoint surfaces this so the Integrations Index
 *  can group ALL ~700 marketplace connectors instead of dropping them in "Other"
 *  (the FE maps these strings to a small set of display buckets). */
export const MARKETPLACE_CATEGORIES: Readonly<Record<string, string>> =
  Object.fromEntries(MARKETPLACE_DESCRIPTORS.map((d) => [d.kind, d.category]));

// Two-level public suffixes — so an eTLD+1 strip keeps 3 labels for these
// (e.g. `acme.co.uk`, `piste.gouv.fr`) instead of collapsing to the suffix.
const PUBLIC_SUFFIX_2 = new Set([
  'co.uk', 'org.uk', 'gov.uk', 'ac.uk', 'me.uk', 'com.au', 'net.au', 'org.au',
  'co.nz', 'co.jp', 'or.jp', 'com.br', 'com.mx', 'co.in', 'co.za', 'com.sg',
  'com.hk', 'co.kr', 'com.tr', 'com.tw', 'com.cn', 'gouv.fr', 'asso.fr', 'com.es',
  'gob.es',
]);

// Internal / non-public TLDs an API baseURL can carry (k8s service hosts, the
// Italian SPID aggregator id) — these aren't real domains, so no favicon exists.
const BOGUS_TLD = new Set(['svc', 'spid', 'local', 'internal', 'test', 'localhost', 'example', 'invalid']);

// API hosts whose registrable domain ISN'T the brand's marketing domain (so its
// favicon 404s) — map to the real brand domain. Keyed by the derived eTLD+1, so
// every connector sharing that API domain is corrected at once. Every target was
// verified to serve a favicon. Applied BEFORE the bogus-TLD guard so a known
// internal host (k8s → kubernetes.io) still resolves to a real logo.
const BRAND_DOMAIN_OVERRIDES: Readonly<Record<string, string>> = Object.freeze({
  'googleapis.com': 'google.com',     // every Google API host (analytics, cloud, …)
  'dropboxapi.com': 'dropbox.com',
  'backblazeb2.com': 'backblaze.com',
  'adobe.io': 'adobe.com',
  'myshopify.com': 'shopify.com',
  'docusign.net': 'docusign.com',
  'hsforms.com': 'hubspot.com',
  'amazonaws.com': 'aws.amazon.com',
  'tiktokapis.com': 'tiktok.com',
  'tech26.de': 'n26.com',
  'nexmo.com': 'vonage.com',
  'vismaonline.com': 'visma.com',
  'coupahost.com': 'coupa.com',
  'bullhornstaffing.com': 'bullhorn.com',
  'lightspeedapp.com': 'lightspeedhq.com',
  'shoplightspeed.com': 'lightspeedhq.com',
  'api-us1.com': 'activecampaign.com',
  'sarbacaneapis.com': 'sarbacane.com',
  'octopia-io.net': 'octopia.com',
  'hotjar.io': 'hotjar.com',
  'servicetitan.io': 'servicetitan.com',
  'ams360.com': 'vertafore.com',
  'avatax.com': 'avalara.com',
  'bqecore.com': 'bqe.com',
  'jamfcloud.com': 'jamf.com',
  'statsigapi.net': 'statsig.com',
  'lengow.io': 'lengow.com',
  'lexware.io': 'lexware.de',
  'riverty.io': 'riverty.com',
  'tripletex.io': 'tripletex.no',
  'runpanther.net': 'panther.com',
  'biapi.pro': 'powens.com',
  'tarabutgateway.io': 'tarabut.com',
  'mondialrelay.com': 'mondialrelay.fr',
  'bpost.cloud': 'bpost.be',
  'ovh.com': 'ovhcloud.com',
  'itsme.services': 'itsme.be',
  'default.svc': 'kubernetes.io',
});

/** Derive a connector's registrable brand domain (eTLD+1) from its API `baseURL`.
 *  Drops the per-tenant `{placeholder}` (e.g. `{shop}.myshopify.com`) and every
 *  service subdomain (`api.`, `developers.`, `cloudresourcemanager.`…) so we land
 *  on the brand's primary domain — the one whose favicon is the real logo — then
 *  applies BRAND_DOMAIN_OVERRIDES for API hosts on a different registrable domain.
 *  Returns null for per-tenant-only hosts (`{domain}/api`) where no brand domain
 *  is knowable (→ the FE shows a monogram). */
export function brandDomainFromBaseURL(baseURL: string): string | null {
  let host: string;
  try { host = new URL(baseURL.replace(/\{[^}]+\}/g, 'x')).hostname.toLowerCase(); }
  catch { return null; }
  // Drop substituted {placeholder} labels (`x`), then reduce to the registrable
  // domain: last 2 labels, or last 3 when the tail is a two-level public suffix.
  const labels = host.split('.').filter((l) => l !== 'x');
  if (labels.length < 2) return null;
  const tail2 = labels.slice(-2).join('.');
  const reg = labels.length > 2 && PUBLIC_SUFFIX_2.has(tail2)
    ? labels.slice(-3).join('.')
    : tail2;
  if (BRAND_DOMAIN_OVERRIDES[reg]) return BRAND_DOMAIN_OVERRIDES[reg]!;
  if (BOGUS_TLD.has(reg.split('.').pop()!)) return null; // internal host → no favicon
  return reg;
}

/** kind → brand domain (favicon source for the catalog logo fallback). */
export const MARKETPLACE_DOMAINS: Readonly<Record<string, string>> =
  Object.fromEntries(
    MARKETPLACE_DESCRIPTORS
      .map((d) => [d.kind, brandDomainFromBaseURL(d.baseURL)] as const)
      .filter((e): e is readonly [string, string] => e[1] !== null),
  );
