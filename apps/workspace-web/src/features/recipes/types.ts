// Frontend Recipe type — mirrors workspaces-api RecipeListItem (the catalog row
// + the per-workspace runnability overlay). Kept in sync with
// services/workspaces-api/src/modules/recipes/types.ts.

export type RecipeSetup = 'easy' | 'medium' | 'hard'
export type RecipeAutonomy = 'suggest' | 'one-click' | 'auto'

export interface Recipe {
  id: string
  ordinal: number
  slug: string
  name: string
  category: string
  paidHook: number
  flow: string
  whoFor: string
  pain: string
  agentsDo: string
  value: string
  proof: string
  whatYoullSee: string
  toolsRaw: string
  setup: RecipeSetup
  autonomy: RecipeAutonomy
  connectorKinds: string[]
  capabilities: string[]
  unresolvedTools: string[]
  // Optional link to a built-in workflow template. When set, "Start" instantiates
  // a runnable workflow from the template instead of DM-ing the Oracle a brief.
  templateId?: string | null
  // Runnability overlay (computed against the workspace's active connectors).
  runnable: boolean
  missingConnectors: string[]
  unsupportedTools: string[]
}

// Plain-language label for the suggested autonomy level — shown in the menu and
// folded into the Oracle kickoff brief. Mirrors the AutonomyDial vocabulary.
export const AUTONOMY_LABEL: Record<RecipeAutonomy, string> = {
  suggest: 'Ask me first',
  'one-click': 'Auto with a limit',
  auto: 'Fully automatic',
}
