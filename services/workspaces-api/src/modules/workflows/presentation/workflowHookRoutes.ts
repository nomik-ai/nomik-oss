// 🔴 PRESENTATION LAYER — WS-WORKFLOWS P0: public signed webhook ingress.
//
// `POST /v1/hooks/wf/:token` — the Zapier "Catch Hook" equivalent: a per-workflow
// public HTTPS endpoint any external source can POST to, to fire ONE workflow.
//
// UNAUTHENTICATED by design (no JWT) — the HMAC signature is the only authority,
// exactly like the connector inbound-webhook receiver. Hardening (all enforced):
//   • 32-byte random token in the URL (not the workflow id) → unguessable;
//     the token→workspace binding (migration 174) keeps a forged request inside
//     its tenant — we NEVER trust a workspaceId in the body (oauthRefresh lesson).
//   • HMAC-SHA256 over `${timestamp}.${rawBody}` with the per-trigger secret.
//   • replay-window check on the timestamp (isFresh, 5 min).
//   • per-token rate-limit (reuses webhookRateLimit with keyOf).
//   • body-size cap → 413.
//   • idempotency: delivery id (or the signature) → at-most-one run per delivery
//     via createAndStartRun's workflow_run_idem lock.
//
// On success it fires the bound workflow directly (the token IS the routing — no
// source matching needed) and returns 202 {runId}. Unknown/disabled token → 404
// (no oracle for token-guessing).

import { Router, type Request, type Response, type RequestHandler } from 'express';
import { decryptSecret } from '@nomik/platform';
import { hmacSha256Hex, hmacEqualsHex, isFresh } from '../../connectors/webhooks/hmac';
import { webhookRateLimit } from '../../connectors/webhookRateLimit';
import type { WorkflowRepository } from '../domain/WorkflowRepository';
import { WorkflowRunnerDetachedError, type WorkflowRunner } from '../infrastructure/WorkflowRunner';
import { matchesWorkflowFilter } from '../application/WorkflowEventTrigger';

const REPLAY_WINDOW_SEC = 300;
const MAX_BODY_BYTES = 1_000_000; // 1 MB — webhook payloads are small

function fail(res: Response, status: number, type: string, title: string, detail: string): void {
  res.setHeader('Content-Type', 'application/problem+json');
  res.status(status).json({ type, title, status, detail });
}

export class WorkflowHookController {
  constructor(
    private readonly workflowRepo: WorkflowRepository,
    private readonly runnerProvider: () => WorkflowRunner | null,
  ) {}

  async handle(req: Request, res: Response): Promise<void> {
    const token = String(req.params.token || '');
    if (!token) return fail(res, 404, 'hook-not-found', 'Not Found', 'unknown hook');

    const trigger = await this.workflowRepo.getTriggerByToken(token);
    // 404 (not 401/403) for unknown OR disabled — don't confirm a token exists.
    if (!trigger || !trigger.enabled) return fail(res, 404, 'hook-not-found', 'Not Found', 'unknown hook');

    // Raw body — stashed by the global express verify for /v1/hooks/* paths.
    const raw: Buffer | undefined = req.rawBody;
    if (!raw || raw.length === 0) {
      return fail(res, 400, 'empty-body', 'Bad Request', 'missing or empty body (send application/json)');
    }
    if (raw.length > MAX_BODY_BYTES) {
      return fail(res, 413, 'payload-too-large', 'Payload Too Large', `body exceeds ${MAX_BODY_BYTES} bytes`);
    }

    // Signature + timestamp headers.
    const sig = String(req.header('x-nomik-signature') || '');
    const tsStr = String(req.header('x-nomik-timestamp') || '');
    if (!sig || !/^\d+$/.test(tsStr)) {
      return fail(res, 401, 'signature-required', 'Unauthorized', 'missing or malformed X-Nomik-Signature / X-Nomik-Timestamp');
    }
    if (!isFresh(Number(tsStr), REPLAY_WINDOW_SEC, Date.now())) {
      return fail(res, 403, 'stale-timestamp', 'Forbidden', `timestamp outside the ${REPLAY_WINDOW_SEC}s replay window`);
    }
    if (!trigger.webhookSecretCiphertext) {
      return fail(res, 412, 'secret-unset', 'Precondition Failed', 'trigger has no signing secret');
    }

    // Verify HMAC over `${ts}.${rawBody}` (Stripe-style) with constant-time compare.
    const secret = decryptSecret(trigger.webhookSecretCiphertext, trigger.workspaceId);
    const expected = hmacSha256Hex(secret, `${tsStr}.${raw.toString('utf8')}`);
    if (!hmacEqualsHex(expected, sig)) {
      return fail(res, 401, 'signature-invalid', 'Unauthorized', 'HMAC signature did not match');
    }

    // Parse payload.
    let payload: unknown;
    try {
      payload = JSON.parse(raw.toString('utf8'));
    } catch {
      return fail(res, 400, 'invalid-json', 'Bad Request', 'body is not valid JSON');
    }

    // Optional declarative filter — a non-match is accepted (200) without a run.
    if (!matchesWorkflowFilter(trigger.matchFilter, payload)) {
      return void res.status(202).json({ ok: true, fired: false, reason: 'filter did not match' });
    }

    const runner = this.runnerProvider();
    if (!runner) {
      return fail(res, 503, 'runner-unavailable', 'Service Unavailable', 'workflow runner not started');
    }

    // Idempotency: a delivery id (or, absent that, the signature — unique per
    // delivery) keys the at-most-one-run guard so a sender's retry can't double-fire.
    const delivery = String(req.header('x-nomik-delivery') || sig);
    try {
      const { runId, status } = await runner.createAndStartRun({
        workspaceId: trigger.workspaceId,
        workflowId: trigger.workflowId,
        inputs: payload && typeof payload === 'object' && !Array.isArray(payload)
          ? (payload as Record<string, unknown>)
          : {},
        triggerSource: `hook:${token.slice(0, 8)}`,
        triggerPayload: { hookTriggerId: trigger.id, body: payload },
        idemKey: `hook:${trigger.id}:${delivery}`,
      });
      res.status(202).json({ ok: true, fired: true, runId, status });
    } catch (err) {
      if (err instanceof WorkflowRunnerDetachedError) {
        return fail(res, 503, 'runner-unavailable', 'Service Unavailable', err.message);
      }
      fail(res, 500, 'dispatch-failed', 'Internal Server Error', err instanceof Error ? err.message : String(err));
    }
  }
}

/** Mounts at /v1 → POST /v1/hooks/wf/:token. Rate-limited per token. */
export function createWorkflowHookRoutes(controller: WorkflowHookController): Router {
  const router = Router();
  const limiter: RequestHandler = webhookRateLimit({ keyOf: (req) => req.params.token });
  router.post('/hooks/wf/:token', limiter, (req, res) => controller.handle(req, res));
  return router;
}
