// 🟡 INFRASTRUCTURE LAYER — Agent-token renewal over per-workspace NATS.
//
// G-SM-11 — the in-container daemon requests a fresh token before its 24h
// token expires (the agent can't reach runtime-api over HTTP, only NATS +
// workspaces-api). Auth = the presented token's SIGNATURE (ignore expiry —
// that's what we're renewing): only the holder of a validly-signed agent
// token can renew, and ONLY into the same principal the token names
// (defeats intra-workspace spoof since the NATS account boundary is per-
// workspace, not per-agent). A terminated/denylisted token is refused
// (fail-closed).

import { z } from 'zod';
import {
  subjAnyWsBare,
  parseSubject,
  verifyJwt,
  isRevoked,
  withNatsTrace,
} from '@nomik/platform';
import type { WorkspaceNats } from './NatsConnectionProvider';
import type { AgentTokenMinterPort } from './AgentTokenMinterPort';
import { onLoopDeath } from './loopDeath';

const JwtCtlRequestSchema = z.object({ token: z.string().min(1) });

export class JwtCtlSubscriber {
  // G-MSG-T3 — minter is ctor-required on the gateway; the lazy provider
  // here is purely a forward reference (gateway constructs the subscriber
  // before installing `this` into the closure context).
  constructor(private readonly getMinter: () => AgentTokenMinterPort) {}

  attach(ws: WorkspaceNats): void {
    const nc = ws.connection();
    const sc = ws.sc;
    const jc = nc.subscribe(subjAnyWsBare('jwtctl'));
    (async () => {
      for await (const m of jc) {
        // D-OBS-21 — token renewal is low-volume but security-relevant. Wrap so a
        // revocation/mint failure surfaces in the publisher's trace, not in isolation.
        await withNatsTrace(m, 'nats.handle.jwtctl', async () => {
          let raw: unknown;
          try { raw = JSON.parse(sc.decode(m.data)); } catch {
            m.respond(sc.encode(JSON.stringify({ ok: false, error: 'bad request: invalid json' }))); return;
          }
          const parsedReq = JwtCtlRequestSchema.safeParse(raw);
          if (!parsedReq.success) {
            const issue = parsedReq.error.issues[0];
            m.respond(sc.encode(JSON.stringify({
              ok: false,
              error: `bad request: ${issue?.path.join('.') || 'token'} — ${issue?.message ?? 'invalid'}`,
            })));
            return;
          }
          const parsedJc = parseSubject(m.subject);
          if (!parsedJc) { m.respond(sc.encode(JSON.stringify({ ok: false, error: 'malformed subject' }))); return; }
          const claims = await verifyJwt(parsedReq.data.token, { ignoreExpiration: true });
          if (!claims || claims.principalType !== 'agent' || !claims.principalId || !claims.workspaceId) {
            m.respond(sc.encode(JSON.stringify({ ok: false, error: 'invalid token' }))); return;
          }
          // The token MUST belong to the workspace whose account this subject rides.
          if (claims.workspaceId !== parsedJc.wsId) { m.respond(sc.encode(JSON.stringify({ ok: false, error: 'workspace mismatch' }))); return; }
          // Revocation gate: a terminated / denylisted session cannot renew.
          if (await isRevoked(claims.sessionId)) { m.respond(sc.encode(JSON.stringify({ ok: false, error: 'revoked' }))); return; }
          const minter = this.getMinter();
          const token = await minter.remint({
            principalId: claims.principalId,
            workspaceId: claims.workspaceId,
            displayName: claims.displayName,
            capabilities: claims.capabilities,
            // TOOL-ECONOMICS — carry the dedicated agent.id claim through the
            // remint chain (legacy tokens that lack it round-trip as undefined).
            agentId: claims.agentId,
          });
          if (!token) { m.respond(sc.encode(JSON.stringify({ ok: false, error: 'mint failed' }))); return; }
          m.respond(sc.encode(JSON.stringify({ ok: true, token })));
        });
      }
    })().catch(onLoopDeath('jwtCtlSubscriber', { wsId: ws.workspaceId }));
  }
}
