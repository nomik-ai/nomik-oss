// 🟢 APPLICATION LAYER - Create Session Response DTO

import { ApiResponse, type ProblemDetailsResponse } from '@nomik/platform';
import { SessionStatus, TerminalDimensions } from '../../../domain/entities/SandboxSession';

export interface CreateSessionData {
  readonly sessionId: string;
  readonly agentId: string;
  readonly sandboxId: string;
  readonly status: SessionStatus;
  readonly containerId?: string;
  readonly websocketUrl: string;
  readonly ptyId?: string;
  readonly configuration: {
    readonly shell: string;
    readonly workingDirectory: string;
    readonly dimensions: TerminalDimensions;
    readonly environment: Record<string, string>;
  };
  readonly createdAt: string; // ISO timestamp
  readonly connectionInfo: {
    readonly maxConnections: number;
    readonly currentConnections: number;
    readonly timeoutMinutes: number;
  };
  readonly message?: string;
}

export interface CreateSessionError {
  readonly code: string;
  readonly message: string;
  readonly details?: any;
}

export class CreateSessionResponse {
  private constructor(
    public readonly success: boolean,
    public readonly data?: CreateSessionData,
    public readonly error?: CreateSessionError
  ) {}

  static success(data: CreateSessionData): CreateSessionResponse {
    return new CreateSessionResponse(true, data);
  }

  static failure(code: string, message: string, details?: any): CreateSessionResponse {
    return new CreateSessionResponse(false, undefined, { code, message, details });
  }

  // Convenience methods for specific error types
  static sandboxNotFound(sandboxId: string): CreateSessionResponse {
    return this.failure(
      'SANDBOX_NOT_FOUND',
      `Sandbox with ID ${sandboxId} not found or not accessible`,
      { sandboxId }
    );
  }

  static sessionLimitExceeded(agentId: string, currentCount: number, maxCount: number): CreateSessionResponse {
    return this.failure(
      'SESSION_LIMIT_EXCEEDED',
      `Agent ${agentId} has reached the maximum number of concurrent sessions (${currentCount}/${maxCount})`,
      { agentId, currentCount, maxCount }
    );
  }

  static invalidConfiguration(message: string, configuration: any): CreateSessionResponse {
    return this.failure(
      'INVALID_CONFIGURATION',
      `Invalid session configuration: ${message}`,
      { configuration }
    );
  }

  static containerNotAvailable(containerId: string, detail?: string): CreateSessionResponse {
    return this.failure(
      'CONTAINER_NOT_AVAILABLE',
      `Container ${containerId} is not running or not accessible${detail ? ` — ${detail}` : ''}`,
      { containerId, ...(detail ? { detail } : {}) }
    );
  }

  static terminalCreationFailed(error: string): CreateSessionResponse {
    return this.failure(
      'TERMINAL_CREATION_FAILED',
      `Failed to create terminal session: ${error}`,
      { originalError: error }
    );
  }

  static internalError(error: string): CreateSessionResponse {
    return this.failure(
      'INTERNAL_ERROR',
      `An internal error occurred while creating the session: ${error}`,
      { originalError: error }
    );
  }

  // WS-CONNECTORS-LLM — D51 reshaped: fleet sessions require an active LLM
  // connector on the workspace (workspace.fleet_status='active'). Caller is
  // told what to do via the deep link convention (the console-web sessions
  // surface listens for this code + opens the Integrations Index).
  //
  // The deep link MUST be workspace-scoped: console-web routes these only under
  // /workspaces/:wsId/*, so a bare path matched no route and dead-ended on a
  // blank page. Point at the LLM-scoped Providers page — the focused surface for
  // exactly this "connect a provider to wake the fleet" moment.
  static fleetDormant(workspaceId: string): CreateSessionResponse {
    return this.failure(
      'FLEET_DORMANT',
      'This workspace has no active LLM provider connection. Connect a provider to bring your fleet online.',
      { workspaceId, connectDeepLink: `/workspaces/${workspaceId}/providers` },
    );
  }

  // D60: the Oracle (Oracle persona) has a per-workspace token quota (1M/2M free, 10M/20M paid).
  // 'hard_capped' → new sessions blocked, in-flight finish. Free users → upsell; paid users →
  // wait for the period reset.
  static oracleQuotaExhausted(workspaceId: string, status: string): CreateSessionResponse {
    return this.failure(
      'ORACLE_QUOTA_EXHAUSTED',
      'Nomik has reached this workspace\'s token quota for the current period.',
      { workspaceId, status, upsellDeepLink: `/settings/oracle-usage?workspace=${workspaceId}` },
    );
  }

  // next-UX P4 frame 22 — an external agent's brain endpoint failed the provision-time SSRF re-check
  // (it rebound to a private/internal address after bind-time validation). Fail closed — never provision
  // a session that would let the in-sandbox engine reach an internal target.
  static externalEndpointBlocked(reason: string): CreateSessionResponse {
    return this.failure(
      'EXTERNAL_ENDPOINT_BLOCKED',
      `The external agent's brain endpoint is not reachable safely: ${reason}`,
    );
  }

  // Maps each domain error code to its HTTP status + RFC 9457 problem `type`
  // slug + human title. The success branch never consults this.
  private static readonly ERROR_HTTP: Record<string, { status: number; slug: string; title: string }> = {
    // Bad Request — client input validation.
    INVALID_CONFIGURATION: { status: 400, slug: 'invalid-configuration', title: 'Invalid Configuration' },
    // Unprocessable Entity — business-logic validation.
    SANDBOX_NOT_FOUND:      { status: 422, slug: 'sandbox-not-found',      title: 'Sandbox Not Found' },
    CONTAINER_NOT_AVAILABLE:{ status: 422, slug: 'container-not-available',title: 'Container Not Available' },
    SESSION_LIMIT_EXCEEDED: { status: 422, slug: 'session-limit-exceeded', title: 'Session Limit Exceeded' },
    TERMINAL_CREATION_FAILED:{ status: 422, slug: 'terminal-creation-failed', title: 'Terminal Creation Failed' },
    // Precondition Failed — connect a provider first.
    FLEET_DORMANT:          { status: 412, slug: 'fleet-dormant',          title: 'Fleet Dormant' },
    // Too Many Requests — hit the period token cap.
    ORACLE_QUOTA_EXHAUSTED: { status: 429, slug: 'oracle-quota-exhausted', title: 'Oracle Quota Exhausted' },
    // Bad Gateway — the external brain endpoint rebound to a private/internal target (SSRF re-check).
    EXTERNAL_ENDPOINT_BLOCKED: { status: 502, slug: 'external-endpoint-blocked', title: 'External Endpoint Blocked' },
  };

  // Helper to convert to HTTP response.
  // Errors are emitted as RFC 9457 problem-details bodies (convergence D-C) — no
  // legacy {success:false,error} envelope. `instance` is the request path; the
  // controller/route passes `req.path`. The success branch is unchanged.
  toHttpResponse(instance: string = '/api/sandbox/sessions'): { statusCode: number; body: any } {
    if (this.success) {
      return {
        statusCode: 201, // Created
        body: {
          success: true,
          data: this.data
        }
      };
    }

    const error: CreateSessionError = this.error ?? { code: 'INTERNAL_ERROR', message: 'An internal error occurred while creating the session' };
    const mapping = CreateSessionResponse.ERROR_HTTP[error.code]
      ?? { status: 500, slug: 'internal-server-error', title: 'Internal Server Error' };

    const problem: ProblemDetailsResponse = ApiResponse.problemDetails(
      mapping.slug,
      mapping.title,
      mapping.status,
      error.message,
      instance,
      { code: error.code },
    );

    // RFC 9457 extension members: preserve the structured context (e.g. the
    // FLEET_DORMANT/ORACLE_QUOTA_EXHAUSTED deep links) without clobbering the
    // standard fields. `details` is arbitrary domain metadata, not ValidationError[].
    const body = error.details && typeof error.details === 'object'
      ? { ...problem, ...error.details }
      : problem;

    return { statusCode: mapping.status, body };
  }

  // Helper to get WebSocket URL
  static generateWebSocketUrl(sessionId: string, baseUrl: string): string {
    // Convert HTTP URL to WebSocket URL
    const wsProtocol = baseUrl.startsWith('https://') ? 'wss://' : 'ws://';
    const host = baseUrl.replace(/^https?:\/\//, '');

    return `${wsProtocol}${host}/api/sandbox/sessions/${sessionId}/terminal`;
  }
}