// 🔴 PRESENTATION LAYER - personal context-default endpoints (D45).
//
// /v1/me/context-default — the user reads/writes their OWN personal default. No
// surveillance floor concern: this is owner-only by construction (the principal IS
// the caller). PUT body `{ context_default: ContextPrefs | null }`: pass `null` to
// clear. Validation routes through @nomik/platform validateContextPrefs so the
// shape stays in lock-step with the workspaces-api member-prefs endpoint.

import { Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { ApiResponse, validateContextPrefs, validateLocalePrefs } from '@nomik/platform';
import type { Logger } from 'winston';
import type { AuthenticatedRequest } from '@presentation/controllers/AuthController';
import { PostgresPrincipalRepository } from '@infrastructure/repositories/PostgresPrincipalRepository';
import { ErasePersonalDataUseCase } from '@application/usecases/ErasePersonalDataUseCase';

// DEEP-AUDIT-2026-06-15 §2.1 — wizard-state scope/payload validation. Pure + exported so the rules
// are unit-locked (test/wizard-state-validation-test.ts) without standing up Postgres.
const WIZARD_SCOPE_RE = /^[a-z0-9:_-]{1,80}$/i;
const WIZARD_STATE_MAX_BYTES = 64 * 1024;

export function isValidWizardScope(scope: string): boolean {
  return WIZARD_SCOPE_RE.test(scope);
}

/** Returns an error string when the payload is invalid, or null when OK. A wizard state must be a
 *  plain JSON object (not array / primitive / null) and bounded so a client can't stash megabytes. */
export function validateWizardStatePayload(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'wizard_state must be a JSON object';
  let serialized: string;
  try { serialized = JSON.stringify(value); } catch { return 'wizard_state must be JSON-serializable'; }
  if (serialized.length > WIZARD_STATE_MAX_BYTES) return `wizard_state exceeds ${WIZARD_STATE_MAX_BYTES} bytes`;
  return null;
}

export class MeContextController {
  constructor(
    private readonly principals: PostgresPrincipalRepository,
    private readonly erasePersonalData: ErasePersonalDataUseCase,
    private readonly logger: Logger
  ) {}

  getContextDefault = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const requestId = uuidv4();
    try {
      const userId = req.tokenData?.userId;
      if (!userId) {
        res.status(401).json(ApiResponse.authenticationProblem(req.originalUrl, requestId));
        return;
      }
      const value = await this.principals.getContextDefault(userId);
      res.status(200).json(ApiResponse.success({ context_default: value }, requestId));
    } catch (error: any) {
      this.logger.error('Failed to get context_default', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to get context default', req.originalUrl, requestId));
    }
  };

  // GDPR — personal data export (the global, cross-workspace facet). Per-workspace
  // context_prefs are exported under each workspace's owner-gated export.
  exportPersonal = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const requestId = uuidv4();
    try {
      const userId = req.tokenData?.userId;
      if (!userId) {
        res.status(401).json(ApiResponse.authenticationProblem(req.originalUrl, requestId));
        return;
      }
      const snapshot = await this.principals.exportPersonal(userId);
      res.status(200).json(ApiResponse.success(snapshot, requestId));
    } catch (error: any) {
      this.logger.error('Failed to export personal data', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to export personal data', req.originalUrl, requestId));
    }
  };

  // GDPR right-to-erasure (SECURITY-FIXES Ticket 1). Actually erases now: destroys the
  // caller's personal connector credentials (connector_binding + vault ciphertext) and
  // PII notifications across every workspace (via workspaces-api s2s, one superuser
  // transaction), THEN clears context_default. The high-value erase runs first and must
  // succeed before the pref is cleared. Idempotent. Full account deletion (destroying the
  // principal row itself) remains a separate, larger flow that cascades via auth.users.
  erasePersonal = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const requestId = uuidv4();
    try {
      const userId = req.tokenData?.userId;
      if (!userId) {
        res.status(401).json(ApiResponse.authenticationProblem(req.originalUrl, requestId));
        return;
      }
      const result = await this.erasePersonalData.execute(userId);
      res.status(200).json(ApiResponse.success(result, requestId));
    } catch (error: any) {
      this.logger.error('Failed to erase personal data', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to erase personal data', req.originalUrl, requestId));
    }
  };

  putContextDefault = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const requestId = uuidv4();
    try {
      const userId = req.tokenData?.userId;
      if (!userId) {
        res.status(401).json(ApiResponse.authenticationProblem(req.originalUrl, requestId));
        return;
      }
      const raw = (req.body ?? {}) as { context_default?: unknown };
      if (!('context_default' in raw)) {
        res.status(422).json(
          ApiResponse.validationProblem('Body must include `context_default`', req.originalUrl,
            [{ field: 'context_default', message: 'context_default is required (object or null)', code: 'REQUIRED' }],
            requestId)
        );
        return;
      }
      const payload = raw.context_default;
      if (payload === null) {
        const value = await this.principals.setContextDefault(userId, null);
        res.status(200).json(ApiResponse.success({ context_default: value }, requestId));
        return;
      }
      const result = validateContextPrefs(payload);
      if (!result.ok) {
        res.status(422).json(
          ApiResponse.validationProblem('Invalid context_default payload', req.originalUrl, result.errors, requestId)
        );
        return;
      }
      const value = await this.principals.setContextDefault(userId, result.value);
      res.status(200).json(ApiResponse.success({ context_default: value }, requestId));
    } catch (error: any) {
      this.logger.error('Failed to set context_default', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to set context default', req.originalUrl, requestId));
    }
  };

  // D-LOC-3 — the user's personal locale preference (locale + timezone + working currency).
  // Owner-only by construction (the principal IS the caller). NULL = no explicit preference;
  // the client then falls back to browser-detected values. See LOCALIZATION-CURRENCY-DATE.md.
  getLocale = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const requestId = uuidv4();
    try {
      const userId = req.tokenData?.userId;
      if (!userId) {
        res.status(401).json(ApiResponse.authenticationProblem(req.originalUrl, requestId));
        return;
      }
      const value = await this.principals.getLocalePrefs(userId);
      res.status(200).json(ApiResponse.success({ locale_prefs: value }, requestId));
    } catch (error: any) {
      this.logger.error('Failed to get locale_prefs', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to get locale preferences', req.originalUrl, requestId));
    }
  };

  putLocale = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const requestId = uuidv4();
    try {
      const userId = req.tokenData?.userId;
      if (!userId) {
        res.status(401).json(ApiResponse.authenticationProblem(req.originalUrl, requestId));
        return;
      }
      const raw = (req.body ?? {}) as { locale_prefs?: unknown };
      if (!('locale_prefs' in raw)) {
        res.status(422).json(
          ApiResponse.validationProblem('Body must include `locale_prefs`', req.originalUrl,
            [{ field: 'locale_prefs', message: 'locale_prefs is required (object or null)', code: 'REQUIRED' }],
            requestId)
        );
        return;
      }
      const payload = raw.locale_prefs;
      if (payload === null) {
        const value = await this.principals.setLocalePrefs(userId, null);
        res.status(200).json(ApiResponse.success({ locale_prefs: value }, requestId));
        return;
      }
      const result = validateLocalePrefs(payload);
      if (!result.ok) {
        res.status(422).json(
          ApiResponse.validationProblem('Invalid locale_prefs payload', req.originalUrl, result.errors, requestId)
        );
        return;
      }
      const value = await this.principals.setLocalePrefs(userId, result.value);
      res.status(200).json(ApiResponse.success({ locale_prefs: value }, requestId));
    } catch (error: any) {
      this.logger.error('Failed to set locale_prefs', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to set locale preferences', req.originalUrl, requestId));
    }
  };

  // DEEP-AUDIT-2026-06-15 §2.1 — wizard resume state (onboarding + per-workspace context-genesis),
  // persisted per-user so a refresh / device-switch resumes AND the Genesis privacy answers actually
  // reach the server instead of dying in localStorage. Owner-only (the principal IS the caller);
  // :scope = 'onboarding' | 'context-genesis:<wsId>'. null = the scope has no saved state yet.
  getWizardState = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const requestId = uuidv4();
    try {
      const userId = req.tokenData?.userId;
      if (!userId) {
        res.status(401).json(ApiResponse.authenticationProblem(req.originalUrl, requestId));
        return;
      }
      const scope = String(req.params.scope ?? '');
      if (!isValidWizardScope(scope)) {
        res.status(422).json(ApiResponse.validationProblem('Invalid wizard scope', req.originalUrl,
          [{ field: 'scope', message: 'scope must match [a-z0-9:_-]{1,80}', code: 'INVALID' }], requestId));
        return;
      }
      const value = await this.principals.getWizardState(userId, scope);
      res.status(200).json(ApiResponse.success({ wizard_state: value }, requestId));
    } catch (error: any) {
      this.logger.error('Failed to get wizard_state', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to get wizard state', req.originalUrl, requestId));
    }
  };

  putWizardState = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const requestId = uuidv4();
    try {
      const userId = req.tokenData?.userId;
      if (!userId) {
        res.status(401).json(ApiResponse.authenticationProblem(req.originalUrl, requestId));
        return;
      }
      const scope = String(req.params.scope ?? '');
      if (!isValidWizardScope(scope)) {
        res.status(422).json(ApiResponse.validationProblem('Invalid wizard scope', req.originalUrl,
          [{ field: 'scope', message: 'scope must match [a-z0-9:_-]{1,80}', code: 'INVALID' }], requestId));
        return;
      }
      const raw = (req.body ?? {}) as { wizard_state?: unknown };
      const err = validateWizardStatePayload(raw.wizard_state);
      if (err) {
        res.status(422).json(ApiResponse.validationProblem('Invalid wizard_state payload', req.originalUrl,
          [{ field: 'wizard_state', message: err, code: 'INVALID' }], requestId));
        return;
      }
      const value = await this.principals.setWizardState(userId, scope, raw.wizard_state as Record<string, unknown>);
      res.status(200).json(ApiResponse.success({ wizard_state: value }, requestId));
    } catch (error: any) {
      this.logger.error('Failed to set wizard_state', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to set wizard state', req.originalUrl, requestId));
    }
  };
}
