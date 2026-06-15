// Reverse lookup: an agent's runtime (engine, model) → the LLM provider kind it
// runs on, plus a guard for "is this connector an LLM provider". The agent card
// uses providerForAgent to label/seed the inline provider switch; useLlmConnectors
// uses isLlmProviderKind to filter a workspace's active bindings down to LLM
// providers. The full provider → (engine, model, label) descriptor lives in
// @nomik/widgets — consumers read it directly via feLlmProvider().

import type { ConnectorKind } from '@/features/connectors/manage/api/connectionsApi'
import { isFeLlmKind } from '@nomik/widgets/connectors/llmProviders'

export type LlmProviderKind = 'anthropic' | 'openai' | 'google' | 'deepseek'

export function isLlmProviderKind(kind: ConnectorKind | string): kind is LlmProviderKind {
  return isFeLlmKind(kind)
}

/** Best-effort: which provider an agent currently runs on, derived from its
 *  (engine, model). DeepSeek and Anthropic share engine=claude, disambiguated by
 *  the model prefix — same rule as the runtime-api resolver. */
export function providerForAgent(engine?: string | null, model?: string | null): LlmProviderKind | null {
  const e = (engine ?? '').toLowerCase()
  const m = (model ?? '').toLowerCase()
  if (e === 'gemini') return 'google'
  if (e === 'codex' || e === 'openai') return 'openai'
  if (e === 'claude') return m.startsWith('deepseek') ? 'deepseek' : 'anthropic'
  return null
}
