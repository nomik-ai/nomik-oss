// 🟢 APPLICATION LAYER - typed errors so use cases can stay HTTP-agnostic while the controller
// maps them to status codes (404). Cross-tenant access is denied at the API gate (requireRole, 403)
// and at the DB (FORCEd RLS); use cases never see it. Runtime-provisioning failures use
// RuntimeProvisioningError from the runtime client (-> 502).

export class AgentNotFoundError extends Error {
  constructor(agentId: string) {
    super(`Agent ${agentId} not found`);
    this.name = 'AgentNotFoundError';
  }
}
