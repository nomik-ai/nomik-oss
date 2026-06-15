// 🟡 INFRASTRUCTURE LAYER — shared WebSocket upgrade authorizer.
//
// Why this exists. Express middleware does NOT run on WebSocket upgrades, so
// the createAuthMiddleware chain that gates HTTP routes is bypassed at the
// upgrade handshake. server.ts has long verified the JWT via `?token=` query
// param (browsers can't set Authorization on a WS handshake) — but until this
// helper, no service did a workspace membership check. A user with a valid
// token for workspace A could subscribe to any agentId/channelId/sessionId
// path and receive workspace B's live stream.
//
// One helper, applied once at upgrade. Returns the verified context to the
// per-service handlers so they can scope/filter without re-doing the work.

import type { IncomingMessage } from 'http';
import { URL } from 'url';
import {
  Database,
  verifyJwt,
  isRevoked,
  ACCESS_COOKIE,
  parseCookie,
  getHumanPrincipalByUserId,
  getMembership,
} from '@nomik/platform';

export interface WsUpgradeContext {
  // The authenticated principal id (identity.principals.id). For humans
  // resolved via ensureHumanPrincipal; for agents taken straight from claims.
  principalId: string;
  // The workspace the caller is acting in. For humans this comes from the
  // `?workspaceId=` query param (the wsUrl() helper on the frontend always
  // appends it). For agents it's pinned in the token claims and the param
  // (if present) must match.
  workspaceId: string;
  // 'human' | 'agent' — the caller type. Used by handlers that want to apply
  // role-based caps (e.g. the global event firehose is admin-only).
  principalType: 'human' | 'agent';
  // For humans: the JWT userId (auth.users.id). Useful for audit logs that
  // want the human identity rather than the principal id mirror.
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
    // BFF (topology B2): the browser auto-attaches the httpOnly `aw_at` session
    // cookie to the WS upgrade handshake — that's the primary token source. The
    // `?token=` query param is a transition/non-browser fallback (older bundles,
    // test clients). See docs/specs/SESSION-MANAGEMENT.md §6.0.
    const token = parseCookie(request.headers.cookie, ACCESS_COOKIE)
      ?? url.searchParams.get('token')
      ?? undefined;
    const claims = await verifyJwt(token);
    if (!claims) return null;

    // WS11 §2.2 — cross-service revocation denylist. The HTTP middleware checks
    // this on every request but the upgrade path historically used raw verifyJwt
    // and skipped it (G-SM-4): a logged-out/rotated token could still open a
    // socket until natural expiry. Fail-CLOSED on Redis outage.
    if (await isRevoked(claims.sessionId)) return null;

    // Agents carry workspaceId in claims; humans must provide it as ?workspaceId=
    // (the FE's wsUrl() always appends it). If both are present they MUST match —
    // an agent token can't be reused across workspaces by URL spoofing.
    const queryWs = url.searchParams.get('workspaceId') ?? undefined;
    const workspaceId = claims.workspaceId ?? queryWs;
    if (!workspaceId) return null;
    if (claims.workspaceId && queryWs && claims.workspaceId !== queryWs) return null;

    // Resolve the principal id. For agents the JWT pins it directly; for
    // humans we look up the identity.principals mirror via the platform
    // helper — which is now LRU-cached (5min TTL), so the per-upgrade
    // PG round-trip is paid once per (process, userId) and then served from
    // memory. Was: fresh `acquireScopedClient` + SELECT on every WS upgrade
    // (~1-3ms LAN, 5-20ms under pool contention).
    const isAgent = claims.principalType === 'agent';
    let principalId: string;
    if (isAgent) {
      if (!claims.principalId) return null;
      principalId = claims.principalId;
    } else {
      if (!claims.userId) return null;
      const principal = await getHumanPrincipalByUserId(db, claims.userId);
      if (!principal) return null;
      principalId = principal.id;
    }

    // Membership check via the platform's cached `getMembership` (same 60s
    // LRU that backs HTTP `requireRole`). The cached helper subsumes the
    // previous bespoke `acquireScopedClient` + `SELECT EXISTS` here — the
    // SELECT itself uses transaction-local `set_config(..., true)` to bind
    // GUCs, so the FORCEd-RLS policy admits the principal's own row without
    // needing a scoped pool checkout. Non-null result == exists; the role
    // value is unused at this layer (the per-route handlers run their own
    // role gates downstream if they need >member).
    const member = await getMembership(db, workspaceId, principalId);
    if (!member) return null;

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
