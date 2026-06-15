import { useQuery } from '@tanstack/react-query'
import { feIsEditableModelKind } from '@nomik/widgets/connectors/llmProviders'
import { connectionsApi } from '@/features/connectors/manage/api/connectionsApi'
import { useWorkspaceStore } from '@/features/workspaces/stores/workspaceStore'
import { isLlmProviderKind } from '../lib/providerRuntime'

/** One selectable model in the "Runs on" picker, derived from a binding (for
 *  editable-endpoint kinds the static catalog can't enumerate). `engine` is the
 *  worker lane this model boots on — for custom endpoints it's whatever was
 *  chosen at connect time (codex / claude / openai), so the picker must read it
 *  here rather than assume the kind's catalog default. */
export interface ConnectedModel {
  id: string
  label: string
  engine?: string
}

// The workspace's ACTIVE LLM provider connectors, surfaced as plain kind
// strings (anthropic / openai / google / deepseek / groq / …). One query —
// shared (same queryKey as connectionsApi consumers, so the cache is hot) by
// the create form, the squad-template page, and the SwitchProviderDialog.
//
// `hasLlmConnector === false` is exactly the condition that lands a freshly
// created agent in the "Needs LLM connector" state (PG-active, no runtime
// session): runtime-api 412s `fleetDormant` when no LLM binding is active.
export interface UseLlmConnectorsResult {
  /** Distinct active LLM provider kinds in this workspace. */
  activeProviders: string[]
  /** True iff at least one LLM provider connector is active. */
  hasLlmConnector: boolean
  /** Per-kind model menus for editable-endpoint kinds (custom_llm / self_hosted
   *  / azure_openai), built from the workspace's bindings. The static catalog
   *  can't list these (the operator types the model at connect time), so the
   *  "Runs on" picker reads them here. Empty for every other kind. */
  customModels: Record<string, ConnectedModel[]>
  isLoading: boolean
}

export function useLlmConnectors(): UseLlmConnectorsResult {
  const workspaceId = useWorkspaceStore((s) => s.currentWorkspace?.id)

  const { data: bindings = [], isLoading } = useQuery({
    queryKey: ['connectors', workspaceId, 'bindings'],
    queryFn: () => connectionsApi.listBindings(workspaceId!),
    enabled: !!workspaceId,
  })

  const activeProviders = Array.from(
    new Set(
      bindings
        .filter((b) => b.status === 'active' && isLlmProviderKind(b.kind))
        .map((b) => b.kind as string),
    ),
  )

  // One model option per active editable-endpoint binding, keyed by kind. The
  // model id + friendly label + engine ride back from the backend's binding
  // projection (enrichEditableLlmModels). Dedupe by id so two bindings on the
  // same model id collapse to one menu entry.
  const customModels: Record<string, ConnectedModel[]> = {}
  for (const b of bindings) {
    if (b.status !== 'active' || !feIsEditableModelKind(b.kind)) continue
    const id = (b.model ?? '').trim()
    if (!id) continue
    const list = customModels[b.kind] ?? (customModels[b.kind] = [])
    if (list.some((m) => m.id === id)) continue
    list.push({ id, label: (b.modelLabel ?? '').trim() || id, engine: b.engine ?? undefined })
  }

  return { activeProviders, hasLlmConnector: activeProviders.length > 0, customModels, isLoading }
}
