// CONNECTOR-PRINCIPAL-BINDING §4.0 / §4.1 — the per-kind binding-scope policy.
//
// A binding has two possible scopes:
//   workspace — shared by every member (the only scope that exists pre-spec).
//   principal — belongs to one identity.principals row; only invokable on their behalf.
//
// Each kind declares, PER AUTH MODE, which scope(s) are legal, plus the metadata
// the resolver + UI + audit need. Modeled as an exhaustive Record keyed by
// ConnectorKind so a NEW kind that forgets to declare a policy is a COMPILE error
// (this IS the §4.1 "connector-author scope contract", enforced by the type
// system rather than reviewer vigilance). The §4.0 spec wrote this as
// Partial<Record<AuthMethod,…>>; we refine to `default + byAuthMode` so the 31
// workspace-only kinds stay one line and only the 3 `either` kinds carry overrides.

import type { AuthMethod, ConnectorKind } from './types';
import { MARKETPLACE_SCOPE_POLICIES } from './marketplace/descriptors';

export type BindingScope = 'workspace' | 'principal';
export type PrincipalBinding = 'workspace_only' | 'principal_only' | 'either';
export type TokenIdentity = 'user' | 'service' | 'account';
export type Sensitivity = 'standard' | 'elevated';

export interface DownscopeDescriptor {
  /** v1 is always { supported:false, mode:'none' } — the descriptor MEASURES the
   *  gap (audit.downscoped flag) so % downscoped trends to 1.0 as v2 attenuation lands. */
  readonly supported: boolean;
  readonly mode: 'sts' | 'incremental_scope' | 'fine_grained_pat' | 'none';
}

export interface DataResidency {
  readonly providerRegion: string;
  readonly usJurisdiction: boolean;
  readonly note: string;
  readonly sourcedAt: string;
}

export interface ScopePolicy {
  /** Scope legality for any auth mode not overridden in `byAuthMode`. */
  readonly default: PrincipalBinding;
  /** Per-auth-mode override — e.g. google_workspace oauth='either' but dwd='workspace_only'. */
  readonly byAuthMode?: Partial<Record<AuthMethod, PrincipalBinding>>;
  /** For `either` modes: the pre-selected scope when the installer doesn't pick. */
  readonly defaultScopeWhenEither?: Partial<Record<AuthMethod, BindingScope>>;
  /** Is the credential the installer's OWN token (user), an org service account
   *  (service), or an account-level key (account)? Drives loud-consent (§6.2). */
  readonly tokenIdentity: TokenIdentity;
  /** Per-auth-mode tokenIdentity override (gws oauth=user but dwd=service). */
  readonly tokenIdentityByAuthMode?: Partial<Record<AuthMethod, TokenIdentity>>;
  /** Free metadata the v2 step-up / act-as gate consumes. */
  readonly sensitivity: Sensitivity;
  /** v1: descriptor only (enforcement is v2). Defaults to none when omitted. */
  readonly downscope?: DownscopeDescriptor;
  /** Disclosed at consent + /me + on the consent receipt. Omitted where not yet
   *  sourced — we do not fabricate jurisdictions. */
  readonly dataResidency?: DataResidency;
}

const NONE: DownscopeDescriptor = { supported: false, mode: 'none' };

// Concise builder for the dominant case: an account-level, workspace-only kind.
const workspaceOnly = (
  tokenIdentity: TokenIdentity = 'account',
  sensitivity: Sensitivity = 'standard',
): ScopePolicy => ({ default: 'workspace_only', tokenIdentity, sensitivity, downscope: NONE });

// ── The policy table (exhaustive — TS errors if a ConnectorKind is missing) ────
export const SCOPE_POLICY: Record<ConnectorKind, ScopePolicy> = {
  // ── The 3 `either` kinds — the only ones with a personal-scope surface ──
  // google_workspace: oauth = a single user's Gmail/Drive/Calendar (personal by
  // default); google_dwd = an admin-authorized org service account (always shared).
  google_workspace: {
    default: 'workspace_only',
    byAuthMode: { oauth: 'either', google_dwd: 'workspace_only' },
    defaultScopeWhenEither: { oauth: 'principal' }, // ASK-CPB (gws/oauth) → personal
    tokenIdentity: 'user',
    tokenIdentityByAuthMode: { google_dwd: 'service' }, // dwd is NOT the installer's token → no loud-consent
    sensitivity: 'elevated',
    downscope: NONE,
    dataResidency: {
      providerRegion: 'global / US-default',
      usJurisdiction: true,
      note: 'Google LLC, US jurisdiction (CLOUD Act exposure). EU region available on Workspace Enterprise.',
      sourcedAt: '2026-06-02',
    },
  },
  // slack: ONE token grants channel posting (shared) AND im:write (personal DMs).
  // ASK-CPB-1 → default workspace, but the picker is presented.
  slack: {
    default: 'either',
    defaultScopeWhenEither: { oauth: 'workspace' },
    tokenIdentity: 'user', // xoxp acts-as-you; workspace scope of a user token still loud-consents
    sensitivity: 'elevated',
    downscope: NONE,
  },
  // github: OAuth is ALWAYS a user token ("whatever this user can see") → workspace
  // scope silently exposes the installer's private repos. ASK-CPB-2 → default personal.
  github: {
    default: 'either',
    defaultScopeWhenEither: { oauth: 'principal' },
    tokenIdentity: 'user',
    sensitivity: 'elevated',
    downscope: { supported: false, mode: 'fine_grained_pat' }, // v2: GitHub Apps / fine-grained PATs
  },

  // ── 48 workspace_only kinds ────────────────────────────────────────────────
  // CRM / productivity / dev-tools / support — org-wide grants, profile-based perms.
  stripe: workspaceOnly('account'),
  hubspot: workspaceOnly('account'),
  notion: workspaceOnly('account'), // OAuth grants workspace-wide access; no narrower surface
  linear: workspaceOnly('account'),
  salesforce: workspaceOnly('account'),
  jira: workspaceOnly('account'),
  intercom: workspaceOnly('account'),
  zendesk: workspaceOnly('account'),
  // Omnichannel messaging / voice — account-level numbers + instances.
  whatsapp: workspaceOnly('account'),
  twilio: workspaceOnly('account'),
  vapi: workspaceOnly('account'),
  livekit_voice: workspaceOnly('account'),
  deepgram: workspaceOnly('account'),
  cartesia: workspaceOnly('account'),
  // Banking / payments / billing — always company accounts. Principal-binding a
  // personal bank token to an agent fleet would be a liability; force workspace.
  qonto: {
    ...workspaceOnly('account'),
    dataResidency: { providerRegion: 'EU (FR/DE)', usJurisdiction: false, note: 'EU-resident B2B banking data.', sourcedAt: '2026-06-02' },
  },
  revolut: workspaceOnly('account'),
  wise: workspaceOnly('account'),
  mercury: workspaceOnly('account'),
  brex: workspaceOnly('account'),
  ramp: workspaceOnly('account'),
  plaid: workspaceOnly('account'),
  gocardless: {
    ...workspaceOnly('account'),
    dataResidency: { providerRegion: 'EU (UK/EU SEPA)', usJurisdiction: false, note: 'EU SEPA direct-debit data.', sourcedAt: '2026-06-02' },
  },
  lemon_squeezy: workspaceOnly('account'),
  paddle: workspaceOnly('account'),
  // Developer / no-code data platforms — project/account-scoped admin tokens.
  supabase: workspaceOnly('account'),
  airtable: workspaceOnly('account'),
  cloudflare: workspaceOnly('account'),
  // Automation bridge.
  zapier: workspaceOnly('account'),
  // LLM providers — infrastructure, not a user-intent surface (D52 subscription
  // mode banned → no per-user model to honor). tokenIdentity 'service'.
  anthropic: workspaceOnly('service'),
  openai: workspaceOnly('service'),
  google: workspaceOnly('service'),
  // LLM-INTEGRATION-UNIFIED top-20 — DeepSeek + openai-compatible cloud aggregators + open-weight
  // labs + enterprise/self-hosted + the custom escape hatch. Same class as the three above:
  // infrastructure credentials, never a per-user surface.
  deepseek: workspaceOnly('service'),
  openrouter: workspaceOnly('service'),
  groq: workspaceOnly('service'),
  cerebras: workspaceOnly('service'),
  together: workspaceOnly('service'),
  fireworks: workspaceOnly('service'),
  deepinfra: workspaceOnly('service'),
  mistral: workspaceOnly('service'),
  xai: workspaceOnly('service'),
  moonshot: workspaceOnly('service'),
  zai: workspaceOnly('service'),
  qwen: workspaceOnly('service'),
  perplexity: workspaceOnly('service'),
  azure_openai: workspaceOnly('service'),
  self_hosted: workspaceOnly('service'),
  custom_llm: workspaceOnly('service'),
  // Accounting (mock-only today) — SaaS, org-wide ledger; never a personal token.
  quickbooks: workspaceOnly('account'),
  // BROWSER-CONTROL — the credential is a specific human's logged-in browser
  // PROFILE (session), so the binding is personal-scope; never workspace-shared.
  browser_automation: { default: 'principal_only', tokenIdentity: 'user', sensitivity: 'elevated', downscope: NONE },
  // MASS-INTEGRATION marketplace — scope derived per descriptor (workspace_only,
  // or `either`+tokenIdentity:'user' for per-member identities). Completeness is
  // guaranteed at RUNTIME by test:connector-registry-classification (every
  // ConnectorKind must have a SCOPE_POLICY row); the spread's index signature makes
  // the assertion type-valid here.
  ...MARKETPLACE_SCOPE_POLICIES,
} as Record<ConnectorKind, ScopePolicy>;

// ── Resolution helpers (the single source the controller + resolver read) ──────

/** Scope legality for a (kind, authMode) pair. */
export function principalBindingFor(kind: ConnectorKind, authMode: AuthMethod): PrincipalBinding {
  const p = SCOPE_POLICY[kind];
  return p.byAuthMode?.[authMode] ?? p.default;
}

/** tokenIdentity for a (kind, authMode) pair (gws/oauth=user, gws/dwd=service). */
export function tokenIdentityFor(kind: ConnectorKind, authMode: AuthMethod): TokenIdentity {
  const p = SCOPE_POLICY[kind];
  return p.tokenIdentityByAuthMode?.[authMode] ?? p.tokenIdentity;
}

export interface InstallScopeResolution {
  readonly ok: boolean;
  readonly scope?: BindingScope;
  /** Set when ok=false: 'invalid_binding_scope' (workspace_only asked principal). */
  readonly error?: 'invalid_binding_scope';
  /** True when this is a user-token kind being installed workspace-scoped — the
   *  controller must require acknowledgedSharePersonalAccount (§6.2 loud consent). */
  readonly requiresShareConsent: boolean;
}

/**
 * §6.2 server-side scope resolution. `requested` is the installer's optional pick.
 * - workspace_only → forced 'workspace' (400 if 'principal' requested)
 * - principal_only → forced 'principal'
 * - either         → requested ?? defaultScopeWhenEither[mode] ?? 'workspace'
 */
export function resolveInstallScope(
  kind: ConnectorKind,
  authMode: AuthMethod,
  requested?: BindingScope,
): InstallScopeResolution {
  const policy = SCOPE_POLICY[kind];
  const binding = principalBindingFor(kind, authMode);

  let scope: BindingScope;
  if (binding === 'workspace_only') {
    if (requested === 'principal') return { ok: false, error: 'invalid_binding_scope', requiresShareConsent: false };
    scope = 'workspace';
  } else if (binding === 'principal_only') {
    scope = 'principal';
  } else {
    scope = requested ?? policy.defaultScopeWhenEither?.[authMode] ?? 'workspace';
  }

  const requiresShareConsent = scope === 'workspace' && tokenIdentityFor(kind, authMode) === 'user';
  return { ok: true, scope, requiresShareConsent };
}
