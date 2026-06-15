// 🟡 INFRASTRUCTURE LAYER — shared WebSocket upgrade authorizer (workspaces-api).
//
// Why this exists. Express middleware does NOT run on WebSocket upgrades, so
// the createAuthMiddleware chain that gates HTTP routes is bypassed at the
// upgrade handshake. server.ts wires `?token=` query-param JWT verification
// here so the existing per-route auth contract still holds for WS subscriptions.
//
// Mirrors services/runtime-api/src/infrastructure/websocket/upgradeAuth.ts —
// kept per-service rather than imported cross-service so this code path can
// only depend on its own dialing of @nomik/platform (no cross-service coupling).

import type { IncomingMessage } from 'http';
import { URL } from 'url';
import { ACCESS_COOKIE, Database, getHumanPrincipalByUserId, isRevoked, parseCookie, verifyJwt } from '@nomik/platform';

export interface WsUpgradeContext {
  // Authenticated principal id (identity.principals.id). For humans resolved
  // via the user_id mirror; for agents taken straight from JWT claims.
  principalId: string;
  // Workspace the caller is acting in. For humans this comes from the
  // `?workspaceId=` query param; for agents it's pinned in the token claims.
  // If both are present they MUST match — an agent token can't be reused
  // across workspaces by URL spoofing.
  workspaceId: string;
  principalType: 'human' | 'agent';
  // For humans: the JWT userId (auth.users.id). Useful for audit logs.
  userId?: string;
  // The token's jti + exp — used by installWsExpiryGuard to close an OPEN socket
  // when the token expires or is revoked mid-stream (G-SM-5). Validated once at
  // upgrade; the guard re-checks periodically since the socket can outlive both.
  sessionId?: string;
  exp?: number;
}

// Verifies the upgrade token + workspace membership in one shot. Returns the
// context on success; null when ANY check fails (bad token, missing workspace
// param, not a member). Callers should `socket.destroy()` on null.
export async function authorizeWsUpgrade(
  request: IncomingMessage,
  db: Database,
): Promise<WsUpgradeContext | null> {
  try {
    const url = new URL(request.url!, `http://${request.headers.host}`);
    // BFF (topology B2): the browser auto-attaches the httpOnly `aw_at` session cookie to the WS
    // upgrade handshake — that's the PRIMARY token source. The `?token=` query param is a transition/
    // non-browser fallback (older bundles, test clients). This was query-param ONLY, so a browser
    // opening a workspaces-api WS with just the cookie (no ?token=) failed auth — DEEP-AUDIT-2026-06-15
    // §4.4 (the runtime-api copy already accepts the cookie; this closes the divergence in-place,
    // keeping the deliberate per-service decision noted in the header above).
    const token = parseCookie(request.headers.cookie, ACCESS_COOKIE)
      ?? url.searchParams.get('token')
      ?? undefined;
    const claims = await verifyJwt(token);
    if (!claims) return null;

    // WS11 §2.2 — cross-service revocation denylist. The HTTP middleware checks
    // this on every request but the upgrade path historically used raw verifyJwt
    // and skipped it (G-SM-4): a logged-out/rotated token could still open a
    // socket until natural expiry. Fail-CLOSED on Redis outage (isRevoked → true).
    if (await isRevoked(claims.sessionId)) return null;

    const queryWs = url.searchParams.get('workspaceId') ?? undefined;
    const workspaceId = claims.workspaceId ?? queryWs;
    if (!workspaceId) return null;
    if (claims.workspaceId && queryWs && claims.workspaceId !== queryWs) return null;

    const isAgent = claims.principalType === 'agent';
    let principalId: string;
    if (isAgent) {
      if (!claims.principalId) return null;
      principalId = claims.principalId;
    } else {
      if (!claims.userId) return null;
      // Routed through the cached principal lookup (5-min LRU in authz/). Each
      // browser session opens 3+ WS sockets; without this, every reconnect
      // paid 3 PG round-trips for the same userId→principalId mapping.
      const principal = await getHumanPrincipalByUserId(db, claims.userId);
      if (!principal) return null;
      principalId = principal.id;
    }

    // Membership check under the caller's scoped session — workspace_members
    // is FORCEd RLS, the SELECT policy admits the caller's own rows across
    // workspaces and the WHERE clause pins to the claimed workspace.
    const client = await db.acquireScopedClient({ principalId });
    try {
      const member = await client.query<{ exists: boolean }>(
        `SELECT EXISTS (
           SELECT 1 FROM workspace.workspace_members
           WHERE workspace_id = $1 AND principal_id = $2
         ) AS exists`,
        [workspaceId, principalId],
      );
      if (!member.rows[0]?.exists) return null;
    } finally {
      await db.releaseScopedClient(client);
    }

    return {
      principalId,
      workspaceId,
      principalType: isAgent ? 'agent' : 'human',
      userId: claims.userId,
      sessionId: claims.sessionId,
      exp: claims.exp,
    };
  } catch {
    return null;
  }
}
