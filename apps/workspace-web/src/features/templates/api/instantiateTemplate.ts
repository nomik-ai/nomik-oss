import { agentApi } from '@/features/agents/manage/api/agentApi'
import type { Agent, AgentSpec } from '@/shared/types/agent'
import type { FleetTemplate } from '../types'

// One POST to agents-api carrying `templateId` and (optionally) a hand-picked
// + edited `agents` array. The backend fetches the template by id for
// provenance + kind validation, then materialises either the canonical
// roster (no `agents`) or the override list (squad cherry-pick from the
// detail page). Returns the agents that were created — partial-fail
// surfaces as `created.length < expected`.

export interface InstantiateResult {
  created: Agent[]
  failed: { badge: string; error: string }[]
}

export async function instantiateTemplate(
  template: FleetTemplate,
  overrides?: AgentSpec[],
): Promise<InstantiateResult> {
  const requested = overrides && overrides.length > 0 ? overrides : template.spec.agents
  try {
    const created = await agentApi.create({
      templateId: template.id,
      ...(overrides && overrides.length > 0 ? { agents: overrides } : {}),
    })
    const createdBadges = new Set(created.map((a) => a.name))
    const failed = requested
      .filter((a) => !createdBadges.has(a.badge))
      .map((a) => ({ badge: a.badge, error: 'create failed' }))
    return { created, failed: created.length < requested.length ? failed : [] }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'create failed'
    return {
      created: [],
      failed: requested.map((a) => ({ badge: a.badge, error: msg })),
    }
  }
}
