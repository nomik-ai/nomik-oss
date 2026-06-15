// services/runtime-api/src/config/SharedWorkspaceConfig.ts
import os from 'os';
import path from 'path';
import { appEnv } from '../infrastructure/config/environment';

export class SharedWorkspaceConfig {
  private static instance: SharedWorkspaceConfig;

  private readonly config = {
    // Host path for the shared agent workspace. Set SHARED_WORKSPACE_PATH per environment;
    // the fallback is portable (any user's home), never a machine-specific absolute path.
    hostBasePath: appEnv.sharedWorkspacePath,
    containerBasePath: '/workspace',

    directories: {
      agents: 'agents',
      shared: 'shared',
      system: 'system'
    },

    mountPoints: {
      agentWorkspace: '/workspace/agent',
      sharedProjects: '/workspace/projects',
      sharedTools: '/workspace/tools',
      sharedDatasets: '/workspace/datasets',
      sharedModels: '/workspace/models',
      sharedKnowledge: '/workspace/knowledge',
      systemLogs: '/var/log/agent'
    },

    permissions: {
      agentWorkspace: '755',
      sharedResources: '644',
      systemLogs: '666'
    },

    cleanup: {
      agentCacheMaxSizeMB: 1024,
      systemLogsRotationDays: 7
    }
  };

  static getInstance(): SharedWorkspaceConfig {
    if (!SharedWorkspaceConfig.instance) {
      SharedWorkspaceConfig.instance = new SharedWorkspaceConfig();
    }
    return SharedWorkspaceConfig.instance;
  }

  getHostPath(): string {
    return this.config.hostBasePath;
  }

  // A control-plane workspace maps 1:1 to a host directory: a scoped agent lives at
  // <base>/<workspaceId>/agents/<agentId>. The four mount consumers resolve workspaceId
  // via AGENT_WORKSPACE_RESOLVER so they all compute the SAME path the container mounts.
  //
  // FIX-2 F-HIGH-1: the legacy unscoped layout `<base>/agents/<agentId>` is GONE — passing
  // an empty/falsy workspaceId throws. The legacy path let two workspaces share an agentId
  // namespace and read each other's files (cross-tenant file bleed); rejecting at the path
  // builder ensures every caller fails fast instead of silently bleeding. Callers must
  // resolve workspaceId via `await AGENT_WORKSPACE_RESOLVER.getOrLoad(agentId)` (PG-backed
  // with 60s in-memory cache) or `AGENT_WORKSPACE_RESOLVER.requireSync(agentId)` (cache-only
  // sync path that also throws on miss).
  getAgentPath(agentId: string, workspaceId: string): string {
    if (!workspaceId) {
      throw new Error(
        `getAgentPath requires a workspaceId for agent ${agentId} — flat unscoped layout is no longer supported (FIX-2 F-HIGH-1)`,
      );
    }
    const agentsDir = this.config.directories.agents;
    return `${this.config.hostBasePath}/${workspaceId}/${agentsDir}/${agentId}`;
  }

  // D-SFI-1 + D-SFI-2 (docs/specs/SHARED-FOLDER-TENANT-ISOLATION.md): the workspace's
  // host root. Holds: agents/<id>/ (per-agent), projects/ (rw artifact), and (Phase 2)
  // knowledge/ tools/ datasets/ models/ (ro per-workspace canon, lazy-provisioned by
  // WorkspaceCanonProvisioner from {base}/fleet/...).
  getWorkspaceRoot(workspaceId: string): string {
    if (!workspaceId) {
      throw new Error(
        `getWorkspaceRoot requires a workspaceId — flat unscoped layout is not supported (D-SFI-1)`,
      );
    }
    return `${this.config.hostBasePath}/${workspaceId}`;
  }

  // Per-workspace rw artifact dir (mounted into the sandbox at /workspace/projects).
  getProjectsPath(workspaceId: string): string {
    return `${this.getWorkspaceRoot(workspaceId)}/projects`;
  }

  // Fleet canon source-of-truth (host-only, NEVER mounted into a sandbox). The deploy
  // script (sync-standards-to-skills.mjs) writes here; WorkspaceCanonProvisioner
  // copies subtrees out to each workspace's per-ws dir on provision (D-SFI-5).
  getFleetCanonPath(): string {
    return `${this.config.hostBasePath}/fleet`;
  }

  getVolumeMounts(agentId: string, workspaceId: string): string[] {
    const wsRoot = this.getWorkspaceRoot(workspaceId);
    return [
      `${this.getAgentPath(agentId, workspaceId)}:${this.config.mountPoints.agentWorkspace}:rw`,
      // D-SFI-1 + D-SFI-2: per-workspace shared mounts, ALL read-write. Every agent in the
      // workspace can read AND author shared artifacts/knowledge/tools/datasets/models — that
      // IS the point of "shared". Per-ws isolation closes the cross-tenant bleed; rw within
      // the workspace lets agents collaboratively build (e.g. one agent writes a tool, the
      // others pick it up). Lazy-seeded from {base}/fleet/<sub>/ on workspace provision
      // (WorkspaceCanonProvisioner); operator canon updates fan out via sync-standards-to-skills.mjs.
      `${wsRoot}/projects:${this.config.mountPoints.sharedProjects}:rw`,
      `${wsRoot}/tools:${this.config.mountPoints.sharedTools}:rw`,
      `${wsRoot}/datasets:${this.config.mountPoints.sharedDatasets}:rw`,
      `${wsRoot}/models:${this.config.mountPoints.sharedModels}:rw`,
      `${wsRoot}/knowledge:${this.config.mountPoints.sharedKnowledge}:rw`,
      // FIX-2 (audit 2026-05-28): /var/log/agent was previously {base}/system/logs (fleet-global,
      // commingling tenant log content across workspaces). Now per-workspace under {wsRoot}/system/logs.
      // No code writes to /var/log/agent in agent-runtime today (audit confirmed dormant), but the
      // mount shape now matches D-SFI intent: every rw surface in the sandbox is workspace-scoped.
      `${wsRoot}/system/logs:${this.config.mountPoints.systemLogs}:rw`
    ];
  }
}

export const SHARED_WORKSPACE_CONFIG = SharedWorkspaceConfig.getInstance();