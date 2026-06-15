// 🔴 PRESENTATION LAYER - D4 + D14 autonomy dial.
//
// GET is member-readable (the dial is a workspace fact every member should see —
// "what's this org's posture?"); PUT is owner-only at the route layer (D14: the
// dial is a first-class control the OWNER sets). The controller validates the
// body shape (closed enum on classes and levels) so a typo / drift / malicious
// payload never lands in JSONB.

import { Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { ApiResponse, AuthzRequest } from '@nomik/platform';
import type { Logger } from 'winston';
import type {
  AutonomyRepository,
  AutonomyClass,
  AutonomyLevel,
  AutonomyPosture
} from '../../domain/repositories/AutonomyRepository';
import type { AuditLogService } from '../../modules/audit';
import { AUDIT_PRIMITIVES } from '../../modules/audit';

const CLASSES: readonly AutonomyClass[] = ['money', 'releases', 'outbound', 'code', 'data', 'routine'] as const;
const LEVELS: readonly AutonomyLevel[] = ['suggest', 'one-click', 'auto'] as const;

interface ValidationError {
  field: string;
  message: string;
  code: string;
  value?: unknown;
}

// Validate the posture body against the closed vocab. Reject unknown classes
// (drift guard) AND unknown levels. Require all six classes — the wire shape is
// the full posture (resolved-at-write, mirrors D45 context-prefs PUT). The UI
// sends the complete posture every save.
export function validatePosture(input: unknown): { ok: true; value: AutonomyPosture } | { ok: false; errors: ValidationError[] } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, errors: [{ field: 'posture', message: 'must be an object', code: 'INVALID_VALUE', value: input }] };
  }
  const raw = input as Record<string, unknown>;
  const errors: ValidationError[] = [];
  const out: Partial<AutonomyPosture> = {};

  for (const key of Object.keys(raw)) {
    if (!CLASSES.includes(key as AutonomyClass)) {
      errors.push({ field: key, message: `unknown class '${key}' (allowed: ${CLASSES.join(', ')})`, code: 'UNKNOWN_FIELD' });
      continue;
    }
    const v = raw[key];
    if (typeof v !== 'string' || !LEVELS.includes(v as AutonomyLevel)) {
      errors.push({ field: key, message: `must be one of: ${LEVELS.join(', ')}`, code: 'INVALID_VALUE', value: v });
      continue;
    }
    out[key as AutonomyClass] = v as AutonomyLevel;
  }

  if (errors.length) return { ok: false, errors };

  const missing = CLASSES.filter((c) => out[c] === undefined);
  if (missing.length) {
    return {
      ok: false,
      errors: missing.map((c) => ({ field: c, message: `${c} is required`, code: 'REQUIRED' }))
    };
  }
  return { ok: true, value: out as AutonomyPosture };
}

export class AutonomyController {
  constructor(
    private readonly autonomyRepo: AutonomyRepository,
    private readonly logger: Logger,
    private readonly audit: AuditLogService
  ) {}

  async get(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    const workspaceId = req.ctx?.workspaceId;
    if (!workspaceId) {
      res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId));
      return;
    }
    try {
      const rec = await this.autonomyRepo.get(workspaceId);
      res.status(200).json(ApiResponse.success({ autonomy: rec }, requestId));
    } catch (error: any) {
      this.logger.error('Failed to read autonomy posture', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to read autonomy', req.path, requestId));
    }
  }

  async put(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    const workspaceId = req.ctx?.workspaceId;
    const principalId = req.principal?.id;
    if (!workspaceId || !principalId) {
      res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId));
      return;
    }
    const raw = (req.body ?? {}) as { posture?: unknown };
    if (!('posture' in raw)) {
      res.status(422).json(
        ApiResponse.validationProblem('Body must include `posture`', req.path,
          [{ field: 'posture', message: 'posture is required (object)', code: 'REQUIRED' }],
          requestId)
      );
      return;
    }
    const result = validatePosture(raw.posture);
    if (!result.ok) {
      res.status(422).json(ApiResponse.validationProblem('Invalid posture payload', req.path, result.errors, requestId));
      return;
    }
    try {
      const rec = await this.autonomyRepo.put(workspaceId, principalId, result.value);
      void this.audit.emit({ workspaceId, principalId, primitive: AUDIT_PRIMITIVES.AUTONOMY_UPDATE, ctx: { posture: result.value } });
      res.status(200).json(ApiResponse.success({ autonomy: rec }, requestId));
    } catch (error: any) {
      void this.audit.emit({ workspaceId, principalId, primitive: AUDIT_PRIMITIVES.AUTONOMY_UPDATE, ctx: { posture: result.value, error: error.message }, outcome: 'error' });
      this.logger.error('Failed to save autonomy posture', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to save autonomy', req.path, requestId));
    }
  }
}
