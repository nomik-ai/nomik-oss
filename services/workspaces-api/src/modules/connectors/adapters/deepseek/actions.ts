// DeepSeek cost-card widget action.
//
// DeepSeek runs THROUGH the `claude` engine (Anthropic-compatible endpoint),
// so its cost_event rows carry engine='claude' but model='deepseek-v4-*'.
// We therefore aggregate by model prefix (not engine) so Anthropic and
// DeepSeek spend never conflate. Shares the widget builder with the other
// LLM connectors (adapters/anthropic/actions.ts).

import { z } from 'zod';
import type { ConnectorActionDefinition, ConnectorActionContext, ConnectorActionResult } from '../../types';
import { aggregateProviderCostByModelPrefix, buildLlmCostCard } from '../anthropic/actions';

interface CredentialShape { apiKey?: string }

function hasApiKey(ctx: ConnectorActionContext): boolean {
  const cred = ctx.credential as CredentialShape | string | null;
  if (cred && typeof cred === 'object' && typeof cred.apiKey === 'string' && cred.apiKey) return true;
  if (typeof cred === 'string' && cred) return true;
  return false;
}

const costCardInput = z.object({
  period: z.enum(['24h', '7d', '30d']).optional(),
});

export const costCardAction: ConnectorActionDefinition<z.infer<typeof costCardInput>> = {
  name: 'cost_card',
  description: 'Refresh the DeepSeek cost-card widget — DeepSeek spend in the chosen window. Aggregates workspace.cost_event by model prefix (deepseek-*) so it never mixes with Anthropic spend.',
  inputSchema: costCardInput,
  handler: async (input, ctx): Promise<ConnectorActionResult> => {
    if (!hasApiKey(ctx)) {
      throw new Error('deepseek: missing apiKey in binding credential');
    }
    const period = input.period ?? '24h';
    const agg = await aggregateProviderCostByModelPrefix(ctx, { modelPrefix: 'deepseek', period });
    return {
      data: { period, isLive: agg.isLive, ...(agg.isLive ? { tokensInput: agg.tokensInput, tokensOutput: agg.tokensOutput, tokensReasoning: agg.tokensReasoning, costUsd: agg.costUsd } : {}) },
      widget: buildLlmCostCard({ connector: 'deepseek', engine: 'claude', period, ...agg }),
    };
  },
};

export const deepseekActions: ReadonlyArray<ConnectorActionDefinition> = Object.freeze([
  costCardAction as ConnectorActionDefinition,
]);
