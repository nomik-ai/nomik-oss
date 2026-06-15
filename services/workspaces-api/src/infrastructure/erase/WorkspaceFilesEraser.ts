// 🟡 INFRASTRUCTURE LAYER - GDPR FS plane drop (WS-ISO acceptance bullet #5).
//
// Drops the per-workspace filesystem tree at `<basePath>/<workspaceId>` (and
// any per-agent subtree under it). Path matches runtime-api's
// SharedWorkspaceConfig so a single env (SHARED_WORKSPACE_PATH) keeps the
// runtime + erase paths in sync.
//
// `rm(..., { force: true })` makes the call succeed if the tree was never
// created (workspace had no agent activity yet) — closing the gap without
// failing on a clean tenant.

import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { appEnv } from '../config/environment';

export interface FilesEraseResult {
  path: string;
  removed: boolean;
}

export class WorkspaceFilesEraser {
  private readonly basePath: string;

  constructor(basePath?: string) {
    this.basePath = basePath ?? appEnv.sharedWorkspacePath;
  }

  async erase(workspaceId: string): Promise<FilesEraseResult> {
    const path = join(this.basePath, workspaceId);
    await rm(path, { recursive: true, force: true });
    return { path, removed: true };
  }
}
