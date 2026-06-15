// 🔴 PRESENTATION LAYER - Vault Controller (per-workspace encrypted credential vault).
//
// HTTP surface: set / list-keys / delete. NEVER returns the plaintext value — that path
// is internal (a future service that needs the credential calls the repo's getSecret).
// Admin role gate (credential.grant / credential.revoke per the parity contract); the
// human-only floor is enforced if/when agents ever route through here.

import { Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { ApiResponse, AuthzRequest } from '@nomik/platform';
import type { Logger } from 'winston';
import type { VaultRepository } from '../../domain/repositories/VaultRepository';
import type { AuditLogService } from '../../modules/audit';
import { AUDIT_PRIMITIVES } from '../../modules/audit';

const KEY_NAME_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,127}$/;

export class VaultController {
  constructor(
    private readonly vault: VaultRepository,
    private readonly logger: Logger,
    private readonly audit: AuditLogService
  ) {}

  async setSecret(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const workspaceId = req.ctx?.workspaceId;
      const principalId = req.principal?.id;
      if (!workspaceId || !principalId) {
        res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId));
        return;
      }

      const key = typeof req.body?.key === 'string' ? req.body.key.trim() : '';
      const value = typeof req.body?.value === 'string' ? req.body.value : '';
      if (!KEY_NAME_RE.test(key)) {
        res.status(422).json(
          ApiResponse.validationProblem('Invalid `key`', req.path,
            [{ field: 'key', message: 'key must be 1-128 chars: letters/digits/_.-, starting with a letter', code: 'INVALID_VALUE', value: key }],
            requestId)
        );
        return;
      }
      if (!value) {
        res.status(422).json(
          ApiResponse.validationProblem('`value` is required', req.path,
            [{ field: 'value', message: 'value is required and must be non-empty', code: 'REQUIRED' }],
            requestId)
        );
        return;
      }

      const summary = await this.vault.setSecret(workspaceId, key, value, principalId);
      void this.audit.emit({ workspaceId, principalId, primitive: AUDIT_PRIMITIVES.VAULT_GRANT, ctx: { keyName: summary.keyName } });
      // Response never includes the plaintext value.
      res.status(200).json(ApiResponse.success(
        { keyName: summary.keyName, createdAt: summary.createdAt, updatedAt: summary.updatedAt },
        requestId
      ));
    } catch (error: any) {
      const workspaceId = req.ctx?.workspaceId;
      if (workspaceId) void this.audit.emit({ workspaceId, principalId: req.principal?.id ?? null, primitive: AUDIT_PRIMITIVES.VAULT_GRANT, ctx: { error: error.message }, outcome: 'error' });
      this.logger.error('Failed to set vault secret', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to set secret', req.path, requestId));
    }
  }

  async listKeys(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const summaries = await this.vault.listKeys();
      res.status(200).json(ApiResponse.success(
        { secrets: summaries.map((s) => ({ keyName: s.keyName, createdAt: s.createdAt, updatedAt: s.updatedAt })) },
        requestId
      ));
    } catch (error: any) {
      this.logger.error('Failed to list vault keys', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to list secrets', req.path, requestId));
    }
  }

  async deleteSecret(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const key = typeof req.params.key === 'string' ? req.params.key.trim() : '';
      if (!KEY_NAME_RE.test(key)) {
        res.status(422).json(
          ApiResponse.validationProblem('Invalid `key`', req.path,
            [{ field: 'key', message: 'invalid key', code: 'INVALID_VALUE', value: key }],
            requestId)
        );
        return;
      }
      const deleted = await this.vault.deleteSecret(key);
      if (!deleted) {
        res.status(404).json(ApiResponse.notFoundProblem('Vault secret', key, req.path, requestId));
        return;
      }
      const workspaceId = req.ctx?.workspaceId;
      if (workspaceId) {
        void this.audit.emit({ workspaceId, principalId: req.principal?.id ?? null, primitive: AUDIT_PRIMITIVES.VAULT_REVOKE, ctx: { keyName: key } });
      }
      res.status(200).json(ApiResponse.success({ deleted: true }, requestId));
    } catch (error: any) {
      const workspaceId = req.ctx?.workspaceId;
      if (workspaceId) void this.audit.emit({ workspaceId, principalId: req.principal?.id ?? null, primitive: AUDIT_PRIMITIVES.VAULT_REVOKE, ctx: { keyName: req.params.key, error: error.message }, outcome: 'error' });
      this.logger.error('Failed to delete vault secret', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to delete secret', req.path, requestId));
    }
  }
}
