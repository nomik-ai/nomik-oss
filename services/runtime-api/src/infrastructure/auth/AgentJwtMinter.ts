// 🟡 INFRASTRUCTURE LAYER - WS6 Phase 2: per-session agent JWT minter.
//
// CreateSessionUseCase calls mintForAgent(agentId, workspaceId, displayName)
// once per session-create; the returned token is injected as AGENT_API_TOKEN
// into the container env. The in-container MCP servers (mcp-mem0-server,
// mcp-agent-server) read it and call workspaces-api over HTTP authenticated
// AS the agent's principal (per WS6 Phase 2 cutover).
//
// Signing path:
//   1. Look up the agent's principal_id from identity.principals.
//   2. Load the currently-active RS256 signing key from auth.jwt_keys (the
//      same keyring accounts-api uses for human tokens).
//   3. mintAgentJwt(...) signs with kid stamped, expiresIn '24h' default.
//
// Cache: signer is cached for SIGNER_TTL_MS (5 min default) so a burst of
// session-creates doesn't hammer the DB. Active-key rotation is picked up
// after the cache expires.

import {
  Database,
  listCapabilitiesForActor,
  loadActiveSigningKey,
  mintAgentJwt,
  type ActiveSigningKey,
} from '@nomik/platform';
import type { Logger } from 'winston';
import { appEnv } from '../config/environment';

const SIGNER_TTL_MS = appEnv.jwt.agentSignerTtlMs;
// Agent-token lifetime. Kept at 24h until the in-container refresher (G-SM-11) is
// live (rebuild-recreate); shorten to e.g. '1h' afterward for a tighter window
// since the daemon then self-rotates well before expiry.
const AGENT_JWT_TTL = appEnv.jwt.agentTtl;

export class AgentJwtMinter {
  private signer: { key: ActiveSigningKey; cachedAt: number } | null = null;

  constructor(
    private readonly db: Database,
    private readonly logger?: Logger
  ) {}

  /** Mint a short-lived JWT scoped to `{agentPrincipalId, workspaceId}`.
   *
   *  Returns BOTH the token and the resolved `principalId` (identity.principals.id).
   *  The principal id is what workspaces-api stamps onto every server-derived
   *  `requesterId` (req.principal.id) — distinct from the agent METADATA id
   *  (process.env.AGENT_ID). In-sandbox tools that self-scope on requesterId
   *  (approval_get / approval_list) must compare against THIS id, not the
   *  metadata id, so CreateSessionUseCase injects it as AGENT_PRINCIPAL_ID. The
   *  agent-metadata-id-vs-principal-id namespace split is a known foot-gun —
   *  see ConnectorsController.ts:2697,2823. */
  async mintForAgent(
    agentId: string,
    workspaceId: string,
    agentDisplayName: string
  ): Promise<{ token: string; principalId: string } | null> {
    const resolved = await this.resolveAgentPrincipal(agentId);
    if (!resolved) {
      this.logger?.warn(
        '[agent-jwt] no identity.principals row for agent — skipping AGENT_API_TOKEN injection',
        { agentId, workspaceId }
      );
      return null;
    }
    const signer = await this.getSigner();
    if (!signer) {
      this.logger?.warn('[agent-jwt] no active signing key in auth.jwt_keys — skipping AGENT_API_TOKEN injection');
      return null;
    }
    // IDENTITY-UNIFICATION.md §4 Phase D — derive capabilities from the agent's
    // kind. Identity-collapse Phase 1 (mig 020 + workspaces-api mig 156): kind='oracle'
    // is the schema-canonical Nomik discriminator. ORACLE-UNIFICATION P2 (2026-06-03):
    // capability registry ACTORS renamed to ['human','oracle','specialist'] (was
    // ['human','oracle','agent']) so the redundant translation collapses to a direct
    // read of kind. humanOnly primitives are filtered out by listCapabilitiesForActor.
    const actor = resolved.kind === 'oracle' ? 'oracle' : 'specialist';
    const capabilities = listCapabilitiesForActor(actor);
    const token = mintAgentJwt({
      agentPrincipalId: resolved.principalId,
      agentDisplayName,
      // TOOL-ECONOMICS Phase 3 follow-up — stable agent.id UUID as dedicated
      // claim. assertSelf in workspaces-api analyticsIngestGuards reads this
      // off req.agent.agentId to match the URL :agentId param reliably.
      agentId,
      workspaceId,
      privatePem: signer.privatePem,
      kid: signer.kid,
      capabilities,
      expiresIn: AGENT_JWT_TTL,
    });
    return { token, principalId: resolved.principalId };
  }

  /** G-SM-11 re-mint: issue a fresh token from an EXISTING (verified) agent
   *  token's claims. The caller (the NATS `jwtctl` responder) has already
   *  verified the presented token's signature + checked the denylist, so the
   *  principal/workspace/capabilities here are trustworthy — re-sign them with
   *  the current active key. Reuses the same signer cache as mintForAgent. */
  async remint(opts: {
    principalId: string;
    workspaceId: string;
    displayName: string;
    capabilities?: readonly string[];
    /** TOOL-ECONOMICS — carry the agentId claim through the remint chain when
     *  the original token had one. New tokens always include it; legacy tokens
     *  that didn't carry it round-trip without (verifier tolerates absence). */
    agentId?: string;
  }): Promise<string | null> {
    const signer = await this.getSigner();
    if (!signer) {
      this.logger?.warn('[agent-jwt] remint skipped — no active signing key');
      return null;
    }
    return mintAgentJwt({
      agentPrincipalId: opts.principalId,
      agentDisplayName: opts.displayName,
      agentId: opts.agentId,
      workspaceId: opts.workspaceId,
      privatePem: signer.privatePem,
      kid: signer.kid,
      capabilities: opts.capabilities,
      expiresIn: AGENT_JWT_TTL,
    });
  }

  /** SECURITY DEFINER wrapper bypasses `principals_select` RLS on the background-mint
   *  path (no `app.current_principal` set). Mirrors mig 149 for the human path.
   *  Returns kind in addition to role per workspaces-api mig 156 (identity-collapse Phase 1). */
  private async resolveAgentPrincipal(agentId: string): Promise<{ principalId: string; role: string | null; kind: string | null } | null> {
    const r = await this.db.query<{ principal_id: string; role: string | null; kind: string | null }>(
      `SELECT principal_id, role, kind FROM identity.get_agent_principal_by_agent_id($1)`,
      [agentId]
    );
    const row = r.rows[0];
    return row ? { principalId: row.principal_id, role: row.role, kind: row.kind } : null;
  }

  private async getSigner(): Promise<ActiveSigningKey | null> {
    if (this.signer && Date.now() - this.signer.cachedAt < SIGNER_TTL_MS) return this.signer.key;
    const key = await loadActiveSigningKey(this.db);
    if (!key) return null;
    this.signer = { key, cachedAt: Date.now() };
    return key;
  }
}
