// 🟡 INFRASTRUCTURE LAYER — Port for re-minting an agent token (G-SM-11).
//
// Structural shape implemented by runtime-api's AgentJwtMinter. Lives in
// its own file so JwtCtlSubscriber can ctor-inject it without dragging in
// the gateway's full graph (the gateway exposes the same port via its
// ctor-injected `agentTokenMinter` field per G-MSG-T3).

export interface AgentTokenMinterPort {
  remint(opts: {
    principalId: string;
    workspaceId: string;
    displayName: string;
    capabilities?: readonly string[];
    /** TOOL-ECONOMICS — stable agent.id claim carried through remints. Optional
     *  for back-compat with already-issued tokens that don't have it. */
    agentId?: string;
  }): Promise<string | null>;
}
