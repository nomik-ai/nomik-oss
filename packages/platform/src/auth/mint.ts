// WS6 Phase 2 — agent JWT mint helper.
//
// Lives in @nomik/platform so runtime-api can call it at session-create to
// inject a short-lived AGENT_API_TOKEN into the container env. The token
// carries `principalType='agent' + principalId + workspaceId` (per
// JwtClaims in ../types/index.ts) — no userId/email (agents have none).
// The companion verifyJwt at ../auth/index.ts accepts this shape; the
// requireRole middleware at ../authz/index.ts checks workspace_members
// for the agent principal (rows seeded by agents-api migration 008).
//
// Signing: RS256 with the same `auth.jwt_keys` keyring accounts-api uses,
// so workspaces-api validates via the shared JWKS endpoint with no special
// case. `loadActiveSigningKey(db)` reads the currently-active key row;
// `mintAgentJwt(...)` signs against it with the `kid` header set.

import jwt, { type SignOptions } from 'jsonwebtoken';
import type { Database } from '../db/Database';

export interface ActiveSigningKey {
  kid: string;
  privatePem: string;
}

export interface MintAgentJwtOptions {
  agentPrincipalId: string;
  agentDisplayName: string;
  /** TOOL-ECONOMICS Phase 3 follow-up — the agent's STABLE `agents.agents.id` UUID.
   *  This is distinct from `agentPrincipalId` (the identity-row UUID) and from
   *  `agentDisplayName` (which has been inconsistent — sometimes the agent.id, sometimes
   *  the agent's name). Consumers like the analytics ingest assertSelf middleware need a
   *  reliable join key against URL params shaped as `/agents/:agentId/...`. Optional for
   *  back-compat: when omitted, the verifier's `req.agent.agentId` is undefined and callers
   *  fall back to displayName (legacy path) or principal.id. Once every caller passes it,
   *  the verifier becomes the single source of truth.
   *  See docs/specs/TOOL-ECONOMICS.md §15 "JWT shape" + memory project-tool-economics-shipped. */
  agentId?: string;
  workspaceId: string;
  privatePem: string;
  kid: string;
  // Default '24h' — sessions are long-lived; the in-container MCP server
  // can be live for as long as the agent is. WS11 §2.2 revocation denylist
  // catches any compromised token within ≤15m via the platform's denylist
  // middleware (sessionId stamped as jti, fan-out on revokeAllUserTokens).
  expiresIn?: string | number;
  // Issuer/audience MUST match the platform's verifier defaults (`ISSUER` +
  // `AUDIENCE` in ../auth/index.ts) so verifyJwt accepts the token.
  issuer?: string;
  audience?: string;
  // IDENTITY-UNIFICATION.md §4 Phase D — the explicit capability set the
  // agent can invoke (subset of PRIMITIVES ids). Used by `can(principal,
  // primitive, ctx)` on the workspaces-api side. Omitted = empty (safe
  // default — positive checks fail). The minter (AgentJwtMinter) derives
  // this from the agent's role via listCapabilitiesForActor().
  capabilities?: readonly string[];
}

const DEFAULT_ISSUER = 'agentworkspace-auth';
const DEFAULT_AUDIENCE = 'agentworkspace-users';

/**
 * Load the currently-active signing key from auth.jwt_keys. Caller is
 * responsible for caching across calls (typically once per session-create
 * batch or via a short-TTL cache mirroring accounts-api's own signer).
 */
export async function loadActiveSigningKey(db: Database): Promise<ActiveSigningKey | null> {
  // Column shape matches accounts-api migration 005 (PostgresJwtKeyRepository
  // reads + writes the same column with the same encryptSecret(pem, kid) AAD).
  const r = await db.query<{ kid: string; private_key_ciphertext: string }>(
    `SELECT kid, private_key_ciphertext FROM auth.jwt_keys WHERE status = 'active' ORDER BY created_at DESC LIMIT 1`
  );
  const row = r.rows[0];
  if (!row) return null;
  const { decryptSecret } = await import('../vault');
  return { kid: row.kid, privatePem: decryptSecret(row.private_key_ciphertext, row.kid) };
}

/**
 * Mint an agent JWT signed by the active platform key. The token carries
 * principalType='agent' + principalId + workspaceId; verifyJwt accepts it
 * and createAuthMiddleware sets `req.agent` (not `req.user`), so existing
 * human-only routes implicitly reject it.
 */
export function mintAgentJwt(opts: MintAgentJwtOptions): string {
  const payload = {
    principalType: 'agent' as const,
    principalId: opts.agentPrincipalId,
    workspaceId: opts.workspaceId,
    displayName: opts.agentDisplayName,
    // TOOL-ECONOMICS Phase 3 follow-up — agent.id as a dedicated claim. See JSDoc above.
    ...(opts.agentId ? { agentId: opts.agentId } : {}),
    isActive: true,
    // Phase D — capability set encoded into the token. Frozen array so the
    // signed payload is deterministic across remints. Omitted when empty
    // (keeps the JWT lean for the no-capability default).
    ...(opts.capabilities && opts.capabilities.length > 0
      ? { capabilities: [...opts.capabilities] }
      : {}),
    // jti / sessionId stamped so the WS11 §2.2 denylist can revoke a single
    // token without restarting the session. The caller (CreateSessionUseCase)
    // should retain the jti and add it to the denylist on session terminate.
    sessionId: `agent-${opts.agentPrincipalId}-${Date.now()}`
  };
  const signOpts: SignOptions = {
    algorithm: 'RS256',
    keyid: opts.kid,
    expiresIn: (opts.expiresIn ?? '24h') as SignOptions['expiresIn'],
    issuer: opts.issuer ?? DEFAULT_ISSUER,
    audience: opts.audience ?? DEFAULT_AUDIENCE
  };
  return jwt.sign(payload, opts.privatePem, signOpts);
}
