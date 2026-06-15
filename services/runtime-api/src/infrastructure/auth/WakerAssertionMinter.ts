// 🟡 INFRASTRUCTURE — CONNECTOR-PRINCIPAL-BINDING §7.3 / §9.1 — the X-Waker-Assertion minter.
//
// THE SECURITY KEYSTONE of per-user connectors. When a human DMs an agent ("fetch MY email"),
// the agent must be able to use THAT human's personal connector binding — but ONLY that human's,
// and ONLY because a server-trusted source said so. An agent runs in a sandbox and must NOT be able
// to forge "act as another member": it does not hold the S2S signing key.
//
// runtime-api DOES hold the key, and at the human→agent DM routing point it authoritatively knows
// {workspace, waking-human, target-agent}. So it mints a short-lived, runtime-api-signed assertion
// whose CLAIMS bind it to exactly (workspaceId, agentPrincipalId, actingPrincipalId). The assertion
// rides in the inbox envelope (`wakerAssertion`); the sandbox forwards it verbatim on the connector
// hop as the `X-Waker-Assertion` header; workspaces-api's resolveActingPrincipal VERIFIES the
// signature + the workspace/agent binding before honoring the acting principal (the unspoofable
// boundary proven by acting-principal-unspoofable-test.ts). A forged/self-published envelope cannot
// produce a valid signature → workspaces-api resolves NULL → personal bindings are unreachable.
//
// Two identities go into the claims:
//   - the WAKER's actingPrincipalId. workspaces-api's ConnectionResolver compares this against
//     connector_binding.bound_principal_id, which is an identity.principals.id. But the messaging
//     layer records/addresses humans by their RUNTIME id = auth.users.id (server.ts recordHuman uses
//     req.user.id; DM `from`/channel sender are user ids). So we CANONICALIZE here: resolve the
//     incoming id → its identity.principals.id (getHumanPrincipalByUserId, a SECURITY DEFINER lookup).
//     If the lookup misses (the id is already a principals.id — e.g. the S2S approval-resolution wake,
//     which originates in workspaces-api and passes a principal id) we use it verbatim. Without this
//     translation EVERY human waker's personal bindings were unreachable (the assertion carried a
//     user id, never == bound_principal_id → ConnectionResolver denied → agent saw `binding-not-found`).
//   - the AGENT id (the inbox `to`) → its agentPrincipalId, because that is the `principalId` the
//     agent's own JWT carries, which workspaces-api cross-checks against the assertion.
// Agent resolution failing ⇒ undefined ⇒ no assertion ⇒ fail-closed (workspace-scope only). Safe.

import { Database, mintServiceToken, SERVICE_AUDIENCE, getHumanPrincipalByUserId } from '@nomik/platform';
import type { Logger } from 'winston';

// The assertion is minted when a human DMs the agent and must outlive the resulting turn — an agent
// may work for minutes before a connector call. 30m covers realistic turn latency; past it the
// assertion expires and connector calls fail-closed to workspace scope (SAFE — a fresh human message
// re-mints). Deliberately tighter than the voice job token (6h): a connector action's blast radius
// (reading a mailbox, sending as a user) is higher than a held voice call's.
export const WAKER_ASSERTION_TTL = '30m';

export class WakerAssertionMinter {
  // agentId → agentPrincipalId. Stable for an agent's life; resolved once — keeps the human-DM hot
  // path off the DB after warm-up.
  private readonly agentPrincipalCache = new Map<string, string>();
  // incoming waker id (auth.users.id, or already a principals.id) → canonical identity.principals.id.
  // Stable per human; resolved once so the hot path stays off the DB after warm-up.
  private readonly humanPrincipalCache = new Map<string, string>();

  constructor(
    private readonly db: Database,
    private readonly logger?: Logger,
  ) {}

  /**
   * Mint the X-Waker-Assertion for a turn where the human `actingPrincipalId` (a canonical
   * identity.principals.id — the message `from`, already verified human by the caller's isHuman gate)
   * is waking `agentId` in `workspaceId`. Returns the signed token, or undefined when it cannot be
   * safely minted (unresolvable agent, or no S2S signing key configured) — the caller omits it and
   * the agent's connector calls fall back to workspace scope. NEVER throws onto the message hot path.
   */
  async mint(actingPrincipalId: string, agentId: string, workspaceId: string): Promise<string | undefined> {
    try {
      if (!actingPrincipalId) return undefined;
      const agentPrincipalId = await this.resolveAgentPrincipalId(agentId);
      if (!agentPrincipalId) {
        this.logger?.warn('[waker-assertion] no principal for agent — omitting (personal bindings unreachable)', { agentId, workspaceId });
        return undefined;
      }
      // Canonicalize the waker id (auth.users.id from the messaging layer) → identity.principals.id,
      // the form ConnectionResolver matches against bound_principal_id. See the class header.
      const canonicalActingPrincipalId = await this.resolveHumanPrincipalId(actingPrincipalId);
      return mintServiceToken('runtime-api', SERVICE_AUDIENCE, {
        ttl: WAKER_ASSERTION_TTL,
        claims: { actingPrincipalId: canonicalActingPrincipalId, workspaceId, agentPrincipalId },
      });
    } catch (e) {
      // loadPrivateKey() throws when SERVICE_S2S_PRIVATE_KEY is unset; any DB hiccup lands here too.
      // Degrade to fail-closed — a missing assertion only ever removes capability, never adds risk.
      this.logger?.warn('[waker-assertion] mint failed — omitting (fail-closed to workspace scope)', {
        agentId,
        workspaceId,
        err: e instanceof Error ? e.message : String(e),
      });
      return undefined;
    }
  }

  /** Canonicalize the incoming waker id → identity.principals.id. The messaging layer addresses humans
   *  by auth.users.id (server.ts recordHuman / DM `from`), but bound_principal_id is a principals.id.
   *  getHumanPrincipalByUserId is a SECURITY DEFINER lookup (RLS-safe) keyed by user_id; a hit means the
   *  input was a user id → use the resolved principal. A MISS means the id is already a principals.id
   *  (the S2S approval-resolution wake passes one) → use it verbatim. Cached per id (hot-path-safe). */
  private async resolveHumanPrincipalId(wakerId: string): Promise<string> {
    const cached = this.humanPrincipalCache.get(wakerId);
    if (cached) return cached;
    const principal = await getHumanPrincipalByUserId(this.db, wakerId).catch(() => null);
    const canonical = principal?.id ?? wakerId;
    this.humanPrincipalCache.set(wakerId, canonical);
    return canonical;
  }

  /** agentId → agentPrincipalId via the SECURITY DEFINER lookup (same source AgentJwtMinter uses, so
   *  the assertion's agentPrincipalId equals the agent JWT's principalId that workspaces-api checks). */
  private async resolveAgentPrincipalId(agentId: string): Promise<string | null> {
    const cached = this.agentPrincipalCache.get(agentId);
    if (cached) return cached;
    const r = await this.db.query<{ principal_id: string | null }>(
      `SELECT principal_id FROM identity.get_agent_principal_by_agent_id($1)`,
      [agentId],
    );
    const principalId = r.rows[0]?.principal_id ?? null;
    if (principalId) this.agentPrincipalCache.set(agentId, principalId);
    return principalId;
  }
}
