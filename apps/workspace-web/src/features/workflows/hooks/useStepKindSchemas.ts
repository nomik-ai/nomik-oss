import { useQuery } from '@tanstack/react-query'
import { type StepKindSchema, workflowsApi } from '../api/workflowsApi'
import type { JsonSchema7ObjectType } from '../api/jsonSchemaTypes'
import type { StepKind } from '../api/types'

// Lookup map by kind — the editor reaches in by step.kind to render the
// auto-form. Memoised in the hook below so re-renders share identity.
function indexByKind(kinds: StepKindSchema[]): Record<StepKind, JsonSchema7ObjectType> {
  const map = {} as Record<StepKind, JsonSchema7ObjectType>
  for (const k of kinds) map[k.kind] = k.inputSchema
  return map
}

export function useStepKindSchemas(workspaceId: string | null) {
  return useQuery({
    queryKey: ['stepKindSchemas', workspaceId],
    queryFn: () => workflowsApi.listStepKindSchemas(workspaceId!),
    enabled: Boolean(workspaceId),
    // Static contract — the server's schemas only change when the deployed
    // build does, so a long stale window is correct here. Mirror the
    // connector catalog's 5-minute stale window for consistency.
    staleTime: 5 * 60_000,
    select: indexByKind,
  })
}
