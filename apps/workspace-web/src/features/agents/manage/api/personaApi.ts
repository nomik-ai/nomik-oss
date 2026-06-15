// Identity-collapse Phase 2b client surface — the persona PATCH route lives on
// workspaces-api (not agents-api), with optimistic concurrency via If-Match.
//
// Backend wiring (agents-api mig 023 + workspaces-api agentRuntimeRoutes.ts):
//   GET    /v1/workspaces/:wsId/agents/:agentId/persona   → ETag: "<version>"
//   PATCH  /v1/workspaces/:wsId/agents/:agentId/persona   → If-Match: "<version>"
//                                                          → 412 on mismatch
//
// The PATCH body carries identityText (the operator-editable column) and/or
// patch (the persona JSONB merge). Phase 4's form sends identityText only —
// the JSONB merge path stays available for power-user / squad-MCP callers.

import { workspaceApiClient } from '@/shared/api/client'
import { ApiError } from '@/shared/api/client'

export interface PatchPersonaRequest {
  workspaceId: string
  agentId: string
  identityText: string | null
  /** Optimistic-concurrency token from the previous read. Omit to skip the
   *  check (legacy / non-concurrent flows). Throws PersonaVersionMismatchError
   *  on 412 — the caller MUST re-fetch + retry. */
  ifMatch?: number | null
  reason: string
}

export interface PatchPersonaResponse {
  /** Post-write persona_version, picked up from the response ETag. The caller
   *  should stash this as the new If-Match seed for the next save. */
  version: number | null
  /** The full folded persona JSON the SECDEF returned (identity_text +
   *  persona_version + kind + tags on top of the slim persona JSONB). */
  persona: Record<string, unknown>
}

export class PersonaVersionMismatchError extends Error {
  constructor() {
    super('Another writer updated this persona since you opened it. Refresh and retry.')
    this.name = 'PersonaVersionMismatchError'
  }
}

function readVersionFromEtag(headers: Headers): number | null {
  const raw = headers.get('etag')
  if (!raw) return null
  const stripped = raw.trim().replace(/^W\//, '').replace(/^"|"$/g, '')
  return /^\d+$/.test(stripped) ? Number(stripped) : null
}

export const personaApi = {
  async patch(req: PatchPersonaRequest): Promise<PatchPersonaResponse> {
    const url = `/v1/workspaces/${req.workspaceId}/agents/${req.agentId}/persona`
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (typeof req.ifMatch === 'number' && Number.isFinite(req.ifMatch)) {
      headers['If-Match'] = `"${req.ifMatch}"`
    }
    try {
      const res = await workspaceApiClient.patch<{ data: { persona: Record<string, unknown> } }>(
        url,
        { identityText: req.identityText, reason: req.reason },
        { headers },
      )
      return {
        version: readVersionFromEtag(res.headers),
        persona: res.data?.data?.persona ?? {},
      }
    } catch (err) {
      if (err instanceof ApiError && err.response?.status === 412) {
        throw new PersonaVersionMismatchError()
      }
      throw err
    }
  },
}
