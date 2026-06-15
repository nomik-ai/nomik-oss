// Machine-readable error codes for RFC 9457 problem-details responses. The
// `code` field is a stable snake_case identifier consumers (the MCP dispatcher
// + the agent worker + the UI) parse without scraping the RFC `type` URI.
//
// Spec: docs/specs/IDENTITY-UNIFICATION.md §1.5.
//
// Frozen catalog. Adding a new code is a deliberate PR — never an inline
// string at the call site. The `test:identity-error-codes` CI gate (Phase C)
// greps every `problem(..., code, ...)` call against this enum.

export const ERROR_CODES = {
  // 401 — token / session
  AUTH_REQUIRED: 'auth_required',
  TOKEN_REVOKED: 'token_revoked',

  // 400 — request shape
  WORKSPACE_REQUIRED: 'workspace_required',

  // 403 — tenancy + role + identity-type
  WORKSPACE_MISMATCH: 'workspace_mismatch',
  NOT_A_MEMBER: 'not_a_member',
  ROLE_INSUFFICIENT: 'role_insufficient',
  AGENT_FORBIDDEN: 'agent_forbidden',
  CAPABILITY_MISSING: 'capability_missing',
  HUMAN_ONLY_PRIMITIVE: 'human_only_primitive',
  // Goal boundary HARD WALL (D-GOAL-8 teeth, CONDUCTOR-LOOP §G4) — a goal whose cost budget is
  // exhausted halts new consequential agent work; the lever is to extend the budget or close the goal.
  GOAL_BUDGET_EXHAUSTED: 'goal_budget_exhausted',

  // 410 — workspace state
  WORKSPACE_INACTIVE: 'workspace_inactive',

  // 409 — next-UX P1 (spaces). A personal space (kind='personal') is one human's
  // permanent private home — members cannot be added (rejectPersonalMemberWrite on
  // POST /v1/workspaces/:id/members). The FE switches on this to show "this is a
  // private space" rather than a generic conflict.
  WORKSPACE_PERSONAL_IMMUTABLE: 'workspace_personal_immutable',

  // 202 — action gate (ACTION-APPROVAL-GATE.md): a consequential action was held
  // for human approval rather than executed. Not an error per se — a machine code
  // the agent + UI recognize so the agent leaves the execution loop (D-AG-5).
  APPROVAL_REQUIRED: 'approval_required',

  // 422 — WS5 voice (WS5-voice-agents.md §20 commits 4/6). Outbound call placed
  // against a number with no carrier outbound trunk.
  // VOICE_PROVIDER_UNCONFIGURED was reserved here for the workspace-level
  // STT/TTS provider check but never wired — add it back when CallController
  // (or a peer) emits it, alongside the emission site (the
  // test:identity-error-codes "every code has an emission site" gate enforces
  // this — a code without callers is dead enum noise).
  VOICE_NO_OUTBOUND_TRUNK: 'voice_no_outbound_trunk',

  // 503 — WS5 voice PR2 (WS5-voice-agents.md §4.2). A browser requested a
  // LiveKit room-join token but the LiveKit project env (LIVEKIT_URL /
  // LIVEKIT_API_KEY / LIVEKIT_API_SECRET) is not configured, so no AccessToken
  // can be minted. Distinct from VOICE_PROVIDER_UNCONFIGURED (422, per-workspace)
  // — this is a deployment-level gap that fails closed at the join boundary.
  VOICE_LIVEKIT_UNCONFIGURED: 'voice_livekit_unconfigured',

  // ──────────────────────────────────────────────────────────────────────
  // WS-SSO-V1 (docs/specs/WS-SSO-V1-GOOGLE-GITHUB.md §9) — Google + GitHub
  // OAuth at sign-in/sign-up. Codes land on the callback redirect target's
  // /auth/sso/error?code=… page; OAUTH_STATE_INVALID / IDP_EMAIL_UNVERIFIED /
  // EMAIL_REQUIRES_PASSWORD_LINK never make it back to the UI as the literal
  // string (FE shows a generic message) — they're logged to Sentry via the
  // SSO callback span. Last_auth_method + provider_already_linked are echoed
  // verbatim on /settings/security.
  PROVIDER_NOT_ENABLED: 'provider_not_enabled',
  INVALID_RETURN_TO: 'invalid_return_to',
  OAUTH_STATE_INVALID: 'oauth_state_invalid',
  OAUTH_PROVIDER_ERROR: 'oauth_provider_error',
  IDP_EMAIL_UNVERIFIED: 'idp_email_unverified',
  EMAIL_REQUIRES_PASSWORD_LINK: 'email_requires_password_link',
  PROVIDER_ALREADY_LINKED: 'provider_already_linked',
  LAST_AUTH_METHOD: 'last_auth_method',
  STATE_STORE_UNAVAILABLE: 'state_store_unavailable',

  // 403 — open-core edition gate (docs/specs/CONSOLE-WORKSPACE-UNIFICATION.md §5).
  // A cloud-only (ee/) endpoint — billing, SSO, seat management — was hit on an
  // open-source build (EDITION=oss). Emitted by assertCloudOnly() (the
  // defense-in-depth boundary; the OSS frontend already hides these surfaces).
  EDITION_CLOUD_ONLY: 'edition_cloud_only',
} as const;

/** Stable snake_case identifier emitted as `code` on every 4xx/5xx problem
 *  response from the identity stack. The MCP dispatcher tags tool errors as
 *  `[<code>] ...` so engines (incl. Nomik) can recognize the failure class
 *  programmatically without inventing a reason. */
export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];

/** All values, useful for catalog tests + CI greps. */
export const ALL_ERROR_CODES: readonly ErrorCode[] = Object.freeze(
  Object.values(ERROR_CODES) as ErrorCode[],
);

/** Type guard — narrows arbitrary strings to the catalog. */
export function isErrorCode(s: unknown): s is ErrorCode {
  return typeof s === 'string' && (ALL_ERROR_CODES as readonly string[]).includes(s);
}
