// WS-CONNECTORS-MARKETPLACE P7 — Anthropic cost-card widget action.
//
// Anthropic (and OpenAI/Google) are LLM engines, not tool surfaces — they
// don't expose agent-callable actions to providers themselves. The one thing
// each LLM connector surfaces is a cost-card widget that aggregates the
// workspace's spend on THAT provider from the workspace.cost_event ledger
// (migration 060). When ctx.db is available the handler returns LIVE numbers;
// otherwise (e.g. mocked context) it returns the static-shaped card so the
// widget contract stays stable across test + prod.

import { z } from 'zod';
import type { ConnectorActionDefinition, ConnectorActionContext, ConnectorActionResult } from '../../types';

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

const PERIOD_HOURS: Record<'24h' | '7d' | '30d', number> = { '24h': 24, '7d': 24 * 7, '30d': 24 * 30 };

/** Build the cost-card widget Block Kit doc. Used by Anthropic/OpenAI/Google
 *  cost_card actions — each passes its own engine label + LLM-kind so the
 *  source.ref + header copy is specific. */
export function buildLlmCostCard(args: {
  connector: 'anthropic' | 'openai' | 'google' | 'deepseek';
  engine: string; // The engine label used in cost_event.engine — e.g. 'claude', 'openai', 'gemini'.
  period: '24h' | '7d' | '30d';
  tokensInput: number;
  tokensOutput: number;
  tokensReasoning: number;
  costUsd: number;
  isLive: boolean;
}): unknown {
  const totalTokens = args.tokensInput + args.tokensOutput + args.tokensReasoning;
  const formatTokens = (n: number) => (n === 0 ? '0' : n.toLocaleString('en-US'));
  const cacheHint = args.connector === 'anthropic'
    ? 'Effective rate with 90% prompt-cache hit: ~$0.30/MTok input'
    : args.connector === 'openai'
      ? 'OpenAI tokenization counts cache-hits as full input — no cache discount surfaced.'
      : args.connector === 'deepseek'
        ? 'DeepSeek V4 via the Anthropic-compatible endpoint; routed through the claude engine.'
        : 'Gemini Pro/Flash usage; cache discount surfaced when the runtime tags cache hits.';

  return {
    schema: 'nomik.widget.v1',
    source: { connector: args.connector, ref: `cost_card.${args.period}` },
    blocks: [
      { type: 'header', text: `${headerLabel(args.connector)} — last ${args.period}` },
      {
        type: 'card.metric',
        label: 'Spend',
        value: args.isLive ? `$${args.costUsd.toFixed(2)}` : '— USD',
      },
      {
        type: 'card.metric',
        label: 'Tokens',
        value: args.isLive ? formatTokens(totalTokens) : '—',
      },
      {
        type: 'context',
        elements: [
          { kind: 'text', text: cacheHint },
          ...(args.isLive
            ? [{ kind: 'text' as const, text: `${formatTokens(args.tokensInput)} in · ${formatTokens(args.tokensOutput)} out${args.tokensReasoning > 0 ? ` · ${formatTokens(args.tokensReasoning)} reasoning` : ''}` }]
            : [{ kind: 'text' as const, text: 'Live numbers land when ctx.db is provided by the dispatch route.' }]),
        ],
      },
    ],
  };
}

function headerLabel(connector: 'anthropic' | 'openai' | 'google' | 'deepseek'): string {
  switch (connector) {
    case 'anthropic': return 'Anthropic';
    case 'openai': return 'OpenAI';
    case 'google': return 'Google Gemini';
    case 'deepseek': return 'DeepSeek';
  }
}

/** Aggregate workspace.cost_event rows for a specific provider engine label
 *  + period. Returns zero rows when ctx.db is absent. */
export async function aggregateProviderCost(
  ctx: ConnectorActionContext,
  args: { engine: string; period: '24h' | '7d' | '30d' },
): Promise<{ isLive: boolean; tokensInput: number; tokensOutput: number; tokensReasoning: number; costUsd: number }> {
  if (!ctx.db) {
    return { isLive: false, tokensInput: 0, tokensOutput: 0, tokensReasoning: 0, costUsd: 0 };
  }
  const hours = PERIOD_HOURS[args.period];
  const sinceIso = new Date(Date.now() - hours * 3600 * 1000).toISOString();
  // FORCEd RLS on workspace.cost_event scopes by workspace_id; we still pass
  // it explicitly as a safety floor.
  const r = await ctx.db.query(
    `SELECT
       COALESCE(SUM(tokens_input),     0)::bigint  AS tokens_input,
       COALESCE(SUM(tokens_output),    0)::bigint  AS tokens_output,
       COALESCE(SUM(tokens_reasoning), 0)::bigint  AS tokens_reasoning,
       COALESCE(SUM(cost_usd),         0)::numeric AS cost_usd
     FROM workspace.cost_event
     WHERE workspace_id = $1 AND engine = $2 AND ts >= $3`,
    [ctx.workspaceId, args.engine, sinceIso],
  );
  const row = r.rows[0] ?? {};
  return {
    isLive: true,
    tokensInput: Number(row.tokens_input ?? 0),
    tokensOutput: Number(row.tokens_output ?? 0),
    tokensReasoning: Number(row.tokens_reasoning ?? 0),
    costUsd: Number(row.cost_usd ?? 0),
  };
}

/** Variant of aggregateProviderCost that filters by MODEL prefix instead of
 *  engine label. Needed for providers that run THROUGH another engine — e.g.
 *  DeepSeek rides the `claude` engine (Anthropic-compat endpoint), so its
 *  cost_event rows carry engine='claude' but model='deepseek-v4-*'. Filtering
 *  by engine would conflate Anthropic + DeepSeek spend; the model prefix
 *  isolates it cleanly. */
export async function aggregateProviderCostByModelPrefix(
  ctx: ConnectorActionContext,
  args: { modelPrefix: string; period: '24h' | '7d' | '30d' },
): Promise<{ isLive: boolean; tokensInput: number; tokensOutput: number; tokensReasoning: number; costUsd: number }> {
  if (!ctx.db) {
    return { isLive: false, tokensInput: 0, tokensOutput: 0, tokensReasoning: 0, costUsd: 0 };
  }
  const hours = PERIOD_HOURS[args.period];
  const sinceIso = new Date(Date.now() - hours * 3600 * 1000).toISOString();
  const r = await ctx.db.query(
    `SELECT
       COALESCE(SUM(tokens_input),     0)::bigint  AS tokens_input,
       COALESCE(SUM(tokens_output),    0)::bigint  AS tokens_output,
       COALESCE(SUM(tokens_reasoning), 0)::bigint  AS tokens_reasoning,
       COALESCE(SUM(cost_usd),         0)::numeric AS cost_usd
     FROM workspace.cost_event
     WHERE workspace_id = $1 AND model LIKE $2 AND ts >= $3`,
    [ctx.workspaceId, `${args.modelPrefix}%`, sinceIso],
  );
  const row = r.rows[0] ?? {};
  return {
    isLive: true,
    tokensInput: Number(row.tokens_input ?? 0),
    tokensOutput: Number(row.tokens_output ?? 0),
    tokensReasoning: Number(row.tokens_reasoning ?? 0),
    costUsd: Number(row.cost_usd ?? 0),
  };
}

export const costCardAction: ConnectorActionDefinition<z.infer<typeof costCardInput>> = {
  name: 'cost_card',
  description: 'Refresh the Anthropic cost-card widget — Claude spend in the chosen window. Queries workspace.cost_event when db is available; static shape otherwise.',
  inputSchema: costCardInput,
  handler: async (input, ctx): Promise<ConnectorActionResult> => {
    if (!hasApiKey(ctx)) {
      throw new Error('anthropic: missing apiKey in binding credential');
    }
    const period = input.period ?? '24h';
    const agg = await aggregateProviderCost(ctx, { engine: 'claude', period });
    return {
      data: { period, isLive: agg.isLive, ...(agg.isLive ? { tokensInput: agg.tokensInput, tokensOutput: agg.tokensOutput, tokensReasoning: agg.tokensReasoning, costUsd: agg.costUsd } : {}) },
      widget: buildLlmCostCard({ connector: 'anthropic', engine: 'claude', period, ...agg }),
    };
  },
};

export const anthropicActions: ReadonlyArray<ConnectorActionDefinition> = Object.freeze([
  costCardAction as ConnectorActionDefinition,
]);
