// Module-augment TanStack Query so `meta.silentError` is typed at every
// useMutation site, not `unknown`. Paired with the MutationCache.onError
// handler in App.tsx — set this when the mutation renders its own error UI.
declare module '@tanstack/react-query' {
  interface Register {
    mutationMeta: { silentError?: boolean }
  }
}

// Typed error thrown by fetch-based api clients (connectorActionsApi today)
// so callers can route on RFC 9457 `type` + status without re-parsing the
// response body.
export class ApiHttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly type: string,
    public readonly detail: string,
    public readonly code?: string,
    public readonly body?: unknown,
  ) {
    super(detail || `HTTP ${status}`)
    this.name = 'ApiHttpError'
  }
}

// Structured 4-tuple used by connector setup flows + identity-aware paths.
// `code` is the machine identifier from the platform's IDENTITY_ERROR_CODES
// catalog (auth_required / agent_forbidden / role_insufficient / ...).
// `type` is the RFC 9457 problem URI; `detail` is free-text. The
// connector paste modal routes on type+status to render the right inline
// failure message (invalid_credential vs malformed_payload vs rate_limited).
export interface ApiProblem {
  status: number
  type: string
  detail: string
  code?: string
}
export function extractApiProblem(err: unknown, fallback = 'Operation failed.'): ApiProblem {
  if (err instanceof ApiHttpError) {
    return { status: err.status, type: err.type, detail: err.detail, code: err.code }
  }
  return {
    status: 500,
    type: 'unknown',
    detail: err instanceof Error ? err.message : fallback,
  }
}

// Server errors come in two envelope shapes from @nomik/platform's ApiResponse:
//   • Legacy:     { success: false, error: { code, message, details?, requestId? } }
//   • RFC 9457:   { type, title, status, detail, instance, errors? }
// Workspace-web uses the bare `fetchAuthed` (which throws plain Error /
// ApiHttpError) — no axios — so we route on those two shapes only.
// One extractor so the global mutation toast (App.tsx) never falls back to
// "Something went wrong" when the server told us exactly what was wrong.
export function extractApiErrorMessage(err: unknown): string {
  if (err instanceof ApiHttpError) {
    return err.detail || `HTTP ${err.status}`
  }
  if (err instanceof Error && err.message) return err.message
  return 'Something went wrong'
}
