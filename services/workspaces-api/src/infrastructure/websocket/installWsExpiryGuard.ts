// 🟡 INFRASTRUCTURE — open-socket auth guard (G-SM-5, docs/specs/SESSION-MANAGEMENT.md §6.3).
//
// Ported from services/runtime-api/src/infrastructure/websocket/installWsExpiryGuard.ts
// — kept per-service (not imported cross-service) so this path only depends on
// its own dialing of @nomik/platform, matching the upgradeAuth.ts convention.
//
// The upgrade authorizer validates the token ONCE at connect. A WebSocket can
// then stay open for hours — long past the 30m access-token expiry, and past a
// logout / password-change / reuse-detection family-kill that denylisted the
// jti. Without this guard such a socket keeps streaming on dead credentials.
//
// The guard re-checks, on an interval, two things:
//   • the token's own `exp` (cheap, local)
//   • the shared Redis denylist by jti (cross-service revocation)
// and closes the socket with code 4401 so the client refreshes-then-reconnects
// (the reconnect's upgrade re-validates against the fresh cookie/token). Fail-
// CLOSED: a denylist read error counts as revoked.

import type { WebSocket } from 'ws';
import { isRevoked } from '@nomik/platform';
import type { WsUpgradeContext } from './upgradeAuth';

// 4401 = our app convention for "auth expired/revoked — refresh + reconnect"
// (4000-4999 is the private-use range; distinct from the 1000-series). Matches
// runtime-api's WS_CLOSE_AUTH_EXPIRED so the FE reconnect logic is uniform.
const WS_CLOSE_AUTH_EXPIRED = 4401;

// Re-read here (not via a centralized appEnv) so the guard stays self-contained
// in this dir. Same env var + 30s default as runtime-api's appEnv.ws.authRecheckMs.
const CHECK_INTERVAL_MS = Number(process.env.WS_AUTH_RECHECK_MS) || 30_000;

export function installWsExpiryGuard(ws: WebSocket, ctx: WsUpgradeContext): void {
  const timer = setInterval(() => {
    void (async () => {
      const expired = ctx.exp !== undefined && Date.now() >= ctx.exp * 1000;
      const revoked = await isRevoked(ctx.sessionId);
      if (expired || revoked) {
        clearInterval(timer);
        try { ws.close(WS_CLOSE_AUTH_EXPIRED, expired ? 'token expired' : 'token revoked'); } catch { /* already closing */ }
      }
    })();
  }, CHECK_INTERVAL_MS);
  // unref so a lingering guard never holds the process open during shutdown.
  timer.unref?.();
  ws.once('close', () => clearInterval(timer));
}
