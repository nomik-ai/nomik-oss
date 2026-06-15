// 🔵 DOMAIN LAYER — voice_number persistence contract (W9 repo-interface extraction).
//
// `PostgresVoiceNumberRepository` (infrastructure/persistence) implements it;
// consumers (VoiceNumberController, LiveKitWebhookController) TYPE their dependency
// as THIS interface. Pure TS — no pg/express. Per SERVICE-ARCHITECTURE-CANONICAL §7.

/** Thrown when provisioning an e164 already routed to a DIFFERENT workspace
 *  (V-06). The controller maps it to 409. */
export class InboundRoutingConflictError extends Error {
  constructor(public readonly e164: string) {
    super(`e164 ${e164} is already provisioned in another workspace`);
    this.name = 'InboundRoutingConflictError';
  }
}

export interface VoiceNumberRow {
  id: string;
  workspace_id: string;
  connector_binding_id: string;
  e164: string;
  label: string | null;
  default_agent_id: string | null;
  provider: string;
  external_id: string;
  outbound_trunk_id: string | null;
  capabilities: Record<string, unknown>;
  inbound_routing: Record<string, unknown>;
  status: string;
  created_at: string;
  released_at: string | null;
}

export interface VoiceNumberRepository {
  insert(params: {
    workspaceId: string;
    connectorBindingId: string;
    e164: string;
    label?: string | null;
    defaultAgentId?: string | null;
    provider: string;
    externalId: string;
    outboundTrunkId?: string | null;
  }): Promise<VoiceNumberRow>;

  listActive(workspaceId: string): Promise<VoiceNumberRow[]>;

  findById(id: string): Promise<VoiceNumberRow | null>;

  findOutboundTrunk(id: string): Promise<{ outbound_trunk_id: string | null; e164: string } | null>;

  update(
    id: string,
    patch: { label?: string | null; defaultAgentId?: string | null; clearDefaultAgent?: boolean },
  ): Promise<VoiceNumberRow | null>;

  hardDeleteById(id: string): Promise<void>;

  markReleased(id: string): Promise<void>;

  upsertInboundRouting(input: {
    e164: string;
    workspaceId: string;
    defaultAgentId?: string | null;
    voiceNumberId: string;
  }): Promise<void>;

  updateInboundRoutingAgent(voiceNumberId: string, defaultAgentId: string | null): Promise<void>;

  deleteInboundRouting(voiceNumberId: string): Promise<void>;

  resolveInboundRouting(
    e164: string,
  ): Promise<{ workspace_id: string; default_agent_id: string | null; voice_number_id: string } | null>;
}
