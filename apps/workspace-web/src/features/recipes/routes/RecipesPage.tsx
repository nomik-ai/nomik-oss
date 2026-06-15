// Recipe library surface — routed at /workspaces/:wsId/recipes, mirroring the
// Workflows gallery page. Full responsive surface inside the workspace shell
// (topbar + sidebar), not a modal. Picking a recipe posts its brief into
// #general addressed to the Oracle and navigates there, so setup happens in chat.

import { useCallback } from 'react'
import { useNavigate, useParams } from 'react-router'
import { toast } from 'sonner'
import { WorkspaceShell } from '@/features/workspaces/components/WorkspaceShell'
import { useChannelNavigation } from '@/features/agents/hooks/useChannelNavigation'
import { usePostMessage } from '@/features/agents/hooks/useAgentMessaging'
import { GLOBAL_CHANNEL_ID } from '@/features/agents/types'
import { workflowsApi } from '@/features/workflows/api/workflowsApi'
import { renderRecipeBrief } from '../lib/brief'
import type { Recipe } from '../types'
import { RecipesBrowser } from '../components/RecipesBrowser'

export function RecipesPage() {
  const { wsId = '' } = useParams()
  const navigate = useNavigate()
  const { openChannel, returnToChat } = useChannelNavigation()
  const post = usePostMessage(GLOBAL_CHANNEL_ID)

  const startViaOracle = useCallback((recipe: Recipe) => {
    post.mutate(
      { content: renderRecipeBrief(recipe), clientId: crypto.randomUUID(), mentions: ['oracle'] },
      { onError: (e) => toast.error(`Couldn’t start the recipe: ${(e as Error).message}`) },
    )
    openChannel(GLOBAL_CHANNEL_ID)
    toast.success(`Starting “${recipe.name}”`, { description: 'The Nomik is setting it up with you in #general.' })
  }, [post, openChannel])

  const onKickoff = useCallback(async (recipe: Recipe) => {
    // When a recipe is backed by a built-in workflow template, instantiate a
    // real, runnable workflow in one click + open the editor. Otherwise (the
    // long tail) fall back to the Oracle-brief chat kickoff. A create failure
    // (e.g. the user is a member, not admin) also falls back to Nomik.
    if (recipe.templateId) {
      try {
        const spec = await workflowsApi.getTemplate(wsId, recipe.templateId)
        const { workflow } = await workflowsApi.createWorkflow(wsId, spec)
        toast.success(`Created “${recipe.name}”`, { description: 'Opening the workflow editor…' })
        navigate(`/workspaces/${wsId}/workflows/${workflow.id}/edit`)
        return
      } catch (e) {
        toast.message(`Setting “${recipe.name}” up with the Oracle instead`, { description: (e as Error).message })
      }
    }
    startViaOracle(recipe)
  }, [wsId, navigate, startViaOracle])

  if (!wsId) return null

  return (
    <WorkspaceShell subpath="c/global">
      <RecipesBrowser onKickoff={onKickoff} onClose={returnToChat} />
    </WorkspaceShell>
  )
}

export default RecipesPage
