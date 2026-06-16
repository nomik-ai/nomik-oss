// 🟢 DOMAIN LAYER — GDPR primitives repository contract (D6/D7 + WS-ISO #5).
//
// Pure interface + the export/erase result shapes. The Postgres implementation
// lives in infrastructure/repositories/PostgresGdprRepository.ts and wires the
// NATS/Files/Network erasers behind these two methods.

export interface WorkspaceExport {
  readonly workspaceId: string;
  readonly exportedAt: string;
  readonly workspace: Record<string, unknown> | null;
  readonly members: Record<string, unknown>[];
  readonly agents: Record<string, unknown>[];
  readonly sandboxes: Record<string, unknown>[];
  readonly sessions: Record<string, unknown>[];
  readonly vaultKeyNames: Record<string, unknown>[]; // names + timestamps only
  // WS6 — workspace-scoped knowledge: memory/learning/gotcha/skill/standard/retro
  // and the promotion review trail. Embeddings dropped (they're inference outputs,
  // not user content; export the title/body/tags that produced them).
  readonly knowledgeItems: Record<string, unknown>[];
  readonly knowledgePromotions: Record<string, unknown>[];
}

export interface EraseSummary {
  readonly workspaceId: string;
  readonly erasedAt: string;
  readonly counts: {
    sandboxSessions: number;
    sandboxes: number;
    workspaceRows: number;  // cascades members/agents/vault
    /** Runtime plane (P1-20): live agent sandbox sessions runtime-api terminated BEFORE the PG drop.
     *  0 when no agents were running OR when the teardown failed (the failure is recorded in `notes`
     *  and the erase proceeds — see PostgresGdprRepository.eraseWorkspace). */
    runtimeSessionsTerminated: number;
    natsStreamsDropped: number;
    natsAccountDropped: boolean;
    filesPathRemoved: string | null;
    /** Network plane (TENANT-NETWORK-ISOLATION D-TNI-10): the tenant bridge name that was removed,
     *  or null when the network wasn't provisioned (flag off OR workspace never spawned an agent). */
    networkRemoved: string | null;
  };
  readonly notes: string[];
}

export interface GdprRepository {
  exportWorkspace(workspaceId: string): Promise<WorkspaceExport>;
  eraseWorkspace(workspaceId: string): Promise<EraseSummary>;
}
