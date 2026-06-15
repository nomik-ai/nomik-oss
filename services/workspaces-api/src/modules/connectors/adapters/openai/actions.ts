// WS-CONNECTORS-SDK P7 — OpenAI cost-card widget action.
// LLM engine — no agent-callable provider actions. Sole surface is the
// cost-card widget aggregating workspace.cost_event rows tagged with the
// 'openai' engine. Pattern mirrors Anthropic.

import { z } from 'zod';
import type { ConnectorActionDefinition, ConnectorActionContext, ConnectorActionResult } from '../../types';
import { aggregateProviderCost, buildLlmCostCard } from '../anthropic/actions';

interface CredentialShape { apiKey?: string }

function hasApiKey(ctx: ConnectorActionContext): boolean {
  const cred = ctx.credential as CredentialShape | string | null;
  if (cred && typeof cred === 'object' && typeof cred.apiKey === 'string' && cred.apiKey) return true;
  if (typeof cred === 'string' && cred) return true;
  return false;
}

const costCardInput = z.object({ period: z.enum(['24h', '7d', '30d']).optional() });

export const openaiCostCardAction: ConnectorActionDefinition<z.infer<typeof costCardInput>> = {
  name: 'cost_card',
  description: 'Refresh the OpenAI cost-card widget — GPT spend in the chosen window. Live numbers when ctx.db present.',
  inputSchema: costCardInput,
  handler: async (input, ctx): Promise<ConnectorActionResult> => {
    if (!hasApiKey(ctx)) throw new Error('openai: missing apiKey in binding credential');
    const period = input.period ?? '24h';
    const agg = await aggregateProviderCost(ctx, { engine: 'openai', period });
    return {
      data: { period, isLive: agg.isLive, ...(agg.isLive ? { tokensInput: agg.tokensInput, tokensOutput: agg.tokensOutput, tokensReasoning: agg.tokensReasoning, costUsd: agg.costUsd } : {}) },
      widget: buildLlmCostCard({ connector: 'openai', engine: 'openai', period, ...agg }),
    };
  },
};

export const openaiActions: ReadonlyArray<ConnectorActionDefinition> = Object.freeze([
  openaiCostCardAction as ConnectorActionDefinition,
]);
