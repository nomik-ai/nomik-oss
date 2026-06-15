// WS-CONNECTORS-SDK P7 — Google Gemini cost-card widget action.
// Mirrors Anthropic + OpenAI. Engine label 'gemini' for workspace.cost_event.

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

export const googleCostCardAction: ConnectorActionDefinition<z.infer<typeof costCardInput>> = {
  name: 'cost_card',
  description: 'Refresh the Google Gemini cost-card widget — Gemini spend in the chosen window. Live numbers when ctx.db present.',
  inputSchema: costCardInput,
  handler: async (input, ctx): Promise<ConnectorActionResult> => {
    if (!hasApiKey(ctx)) throw new Error('google: missing apiKey in binding credential');
    const period = input.period ?? '24h';
    const agg = await aggregateProviderCost(ctx, { engine: 'gemini', period });
    return {
      data: { period, isLive: agg.isLive, ...(agg.isLive ? { tokensInput: agg.tokensInput, tokensOutput: agg.tokensOutput, tokensReasoning: agg.tokensReasoning, costUsd: agg.costUsd } : {}) },
      widget: buildLlmCostCard({ connector: 'google', engine: 'gemini', period, ...agg }),
    };
  },
};

export const googleActions: ReadonlyArray<ConnectorActionDefinition> = Object.freeze([
  googleCostCardAction as ConnectorActionDefinition,
]);
