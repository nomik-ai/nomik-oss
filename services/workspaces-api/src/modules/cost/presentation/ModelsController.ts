// 🔴 PRESENTATION LAYER - WS3 §3 Models API surface.
//
// Three endpoints that surface the model catalog + tier policy + per-workspace
// local-engine config (the WS10 sovereignty hook):
//
//   GET  /api/models          — workspace-filtered model catalog.
//   GET  /api/models/policy   — the tier policy (ceiling, deny list, default).
//   POST /api/models/local    — register a per-workspace OpenAI-compatible
//                                baseUrl in the vault (the openai engine reads
//                                this at session-create).
//
// The tier policy lives in runtime-api/.../ModelPolicy.ts (Step 3 chokepoint).
// Mirroring the policy constants HERE keeps workspaces-api decoupled from
// runtime-api's source tree; the policy is small (an Opus regex + a default)
// and a single shared spec doc anchors both sides. Drift guard: if the
// constants here ever differ from ModelPolicy's, the model-policy test will
// fail (both layers parse-validate the same name list).
//
// Vault key shape (locked decision §220 + WS-ISO #4 alignment):
//   OPENAI_BASE_URL                — per-workspace endpoint URL (string)
//   ANTHROPIC_API_KEY/OPENAI_API_KEY/GOOGLE_API_KEY — provider keys (already
//                                                     read by CreateSessionUseCase)
//
// Auth: member-readable on the two GETs (the workspace's catalog + policy is
// a workspace fact every member should see). POST /api/models/local is
// admin-only (writing into the vault parallels the credential.grant gate).

import { Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { ApiResponse, AuthzRequest } from '@nomik/platform';
import type { Logger } from 'winston';

// Mirrors runtime-api ModelPolicy. ANY edit here must be made in lockstep
// with services/runtime-api/src/application/services/ModelPolicy.ts.
const SONNET_DEFAULT = 'claude-sonnet-4-6';
// No model ceiling (2026-06-06 — Opus ceiling removed fleet-wide; see CLAUDE.md).
// Cost caps (WS3 spend caps) bound spend; no model is denied. Sonnet remains the DEFAULT.
const DENY_PATTERNS: string[] = [];

// The catalog. `available` is workspace-aware once vault-key checks land in
// Step 6's KeyResolver; for now every workspace sees the full catalog. mode is
// the publisher-cost shape (byok = customer's key; managed = our resell hook,
// deferred D2; local = OpenAI-compatible self-hosted).
const CATALOG: Array<{ id: string; engine: string; tier: string; mode: 'byok' | 'managed' | 'local' }> = [
  { id: 'claude-sonnet-4-6',           engine: 'claude', tier: 'ceiling',   mode: 'byok' },
  { id: 'claude-haiku-4-5-20251001',   engine: 'claude', tier: 'volume',    mode: 'byok' },
  { id: 'gpt-5-codex',                 engine: 'codex',  tier: 'ceiling',   mode: 'byok' },
  { id: 'gemini-2.5-pro',              engine: 'gemini', tier: 'ceiling',   mode: 'byok' },
  { id: 'gemini-2.5-flash',            engine: 'gemini', tier: 'volume',    mode: 'byok' },
  { id: 'local',                       engine: 'openai', tier: 'self-host', mode: 'local' }
];

// Minimal vault repo surface — the controller writes the baseUrl through the
// existing PostgresVaultRepository (set/get/list/delete), keeps the auth +
// crypto path identical to credentials.
interface VaultRepoLike {
  setSecret(workspaceId: string, key: string, value: string, principalId: string): Promise<unknown>;
}

export class ModelsController {
  constructor(
    private readonly vault: VaultRepoLike,
    private readonly logger: Logger
  ) {}

  async listModels(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    const workspaceId = req.ctx?.workspaceId;
    if (!workspaceId) {
      res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId));
      return;
    }
    // available = true for every byok/local row; managed entries are absent in v1
    // (D2). A future KeyResolver check can flip available=false for byok rows
    // whose provider key isn't seeded.
    const models = CATALOG.map((m) => ({ ...m, available: m.mode !== 'managed' }));
    res.status(200).json(ApiResponse.success({ models }, requestId));
  }

  async getPolicy(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    const workspaceId = req.ctx?.workspaceId;
    if (!workspaceId) {
      res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId));
      return;
    }
    res.status(200).json(ApiResponse.success({
      policy: {
        ceiling: SONNET_DEFAULT,
        deny: DENY_PATTERNS,
        default: SONNET_DEFAULT
      }
    }, requestId));
  }

  // POST /api/models/local — body: { baseUrl, key? }
  // Stores the baseUrl in the vault under OPENAI_BASE_URL so the openai
  // engine picks it up at session-create (via CreateSessionUseCase's existing
  // vault read pattern). Optional `key` becomes OPENAI_API_KEY (many local
  // servers ignore auth; some require a token).
  async registerLocal(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    const workspaceId = req.ctx?.workspaceId;
    const principalId = req.principal?.id;
    if (!workspaceId || !principalId) {
      res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId));
      return;
    }
    const raw = (req.body ?? {}) as { baseUrl?: unknown; key?: unknown };
    if (typeof raw.baseUrl !== 'string' || !raw.baseUrl) {
      res.status(422).json(ApiResponse.validationProblem(
        '`baseUrl` is required',
        req.path,
        [{ field: 'baseUrl', message: 'baseUrl must be a non-empty string (e.g. http://host:11434/v1)', code: 'REQUIRED' }],
        requestId
      ));
      return;
    }
    // Trim trailing slash for engine-side parity (the openai engine also strips).
    const baseUrl = raw.baseUrl.replace(/\/$/, '');
    try {
      await this.vault.setSecret(workspaceId, 'OPENAI_BASE_URL', baseUrl, principalId);
      if (typeof raw.key === 'string' && raw.key) {
        await this.vault.setSecret(workspaceId, 'OPENAI_API_KEY', raw.key, principalId);
      }
      res.status(200).json(ApiResponse.success({
        registered: { baseUrl, keySet: typeof raw.key === 'string' && !!raw.key }
      }, requestId));
    } catch (error: any) {
      this.logger.error('Failed to register local model endpoint', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to register local endpoint', req.path, requestId));
    }
  }
}
