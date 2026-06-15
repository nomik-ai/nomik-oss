// 🟢 APPLICATION LAYER — next-UX P1 (spaces): ensure the caller's single personal space.
//
// "Personal" is the 🔒 private home every human gets — one per owner, quota-exempt
// (it doesn't count against max_workspaces), structurally one-per-owner via the
// migration-200 partial-unique index `idx_workspaces_personal_per_owner`.
//
// The verb is ENSURE, not create: idempotent find-or-create-or-find. A personal
// space is just a workspace with kind='personal', so the create reuses the full
// CreateWorkspaceUseCase bootstrap arc verbatim (Oracle seed, #general, skills,
// workflows) — no second bootstrap path to drift.

import type { Logger } from 'winston';
import type { WorkspaceRepository, WorkspaceRow } from '../../domain/repositories/WorkspaceRepository';
import type { CreateWorkspaceUseCase, CreateWorkspaceCallerContext } from './CreateWorkspaceUseCase';

export interface EnsurePersonalWorkspaceResult {
  readonly workspace: WorkspaceRow;
  /** true when this call created the space; false when it already existed. The
   *  controller maps it to 201 vs 200 so a caller can tell a first-login bootstrap
   *  from a no-op re-ensure. */
  readonly created: boolean;
}

export class EnsurePersonalWorkspaceUseCase {
  constructor(
    private readonly workspaceRepository: WorkspaceRepository,
    private readonly createWorkspace: CreateWorkspaceUseCase,
    private readonly logger: Logger,
  ) {}

  async execute(
    ownerId: string,
    caller: CreateWorkspaceCallerContext = {},
  ): Promise<EnsurePersonalWorkspaceResult> {
    if (!ownerId) {
      throw new Error('User ID is required');
    }

    // Fast path — already provisioned.
    const existing = await this.workspaceRepository.findPersonalByOwner(ownerId);
    if (existing) {
      return { workspace: existing, created: false };
    }

    // Create the space. The migration-200 partial-unique index is the race
    // backstop: two concurrent ensures (e.g. a rapid double-login) both miss the
    // find above and both attempt the create; the loser's INSERT violates
    // idx_workspaces_personal_per_owner → the repo surfaces WORKSPACE_NAME_EXISTS
    // (its single mapping for any unique violation on workspaces). We treat that as
    // "someone else just made it" and re-fetch the winner — the ensure contract
    // stays idempotent under concurrency.
    try {
      const { workspace } = await this.createWorkspace.execute(
        { name: 'Private', kind: 'personal', visibility: 'private' },
        ownerId,
        caller,
      );
      this.logger.info('Personal workspace created', { id: workspace.id, ownerId });
      return { workspace, created: true };
    } catch (err: unknown) {
      if ((err as { code?: string })?.code === 'WORKSPACE_NAME_EXISTS') {
        const winner = await this.workspaceRepository.findPersonalByOwner(ownerId);
        if (winner) {
          this.logger.info('Personal workspace ensure lost the create race — returning the winner', {
            id: winner.id,
            ownerId,
          });
          return { workspace: winner, created: false };
        }
      }
      throw err;
    }
  }
}
