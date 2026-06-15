// Renders a recipe into the Oracle kickoff brief — the message posted into
// #general (addressed to @oracle/Nomik) when the user picks a recipe. Nomik
// reads it as an operator setup request and drives the flow conversationally:
// connect missing connectors (connector_suggest), confirm autonomy, propose +
// run the workflow, and ask_user for any params it needs.
//
// Plain operator language only (the catalog doctrine) — this is what the user
// sees in their own chat, so it reads like something they'd say themselves.

import { AUTONOMY_LABEL, type Recipe } from '../types'

export function renderRecipeBrief(recipe: Recipe): string {
  const lines: string[] = [
    `Let's set up the "${recipe.name}" recipe.`,
    '',
    `Goal: ${recipe.flow}`,
  ]
  if (recipe.agentsDo) lines.push(`How it should work: ${recipe.agentsDo}`)
  if (recipe.toolsRaw) lines.push(`Tools it uses: ${recipe.toolsRaw}`)
  lines.push(`How autonomous: ${AUTONOMY_LABEL[recipe.autonomy]}`)
  lines.push('')
  lines.push(
    'Walk me through setup: connect anything that isn\'t connected yet, ' +
      'confirm how much you should do on your own, ask me for anything you need ' +
      '(which clients, any limits), then set it up and run it.',
  )
  return lines.join('\n')
}
