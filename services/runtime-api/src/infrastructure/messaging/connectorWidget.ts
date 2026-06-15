// 🟡 INFRASTRUCTURE LAYER — connector-suggestion widget builder.
//
// Ports the minimal subset of `agent-runtime/mcp-agent-server/widgets.js
// buildSuggestConnectorWidget` that PR4's HireBlockedHandler needs to emit a
// card.connect into a channel when a hire blocks on a missing LLM provider.
// Kept narrow + LLM-kind-only — the full connector catalog lives in the
// mcp-agent-server tool (used by Nomik directly per ORACLE_AGENT-AS-ORACLE).
// Runtime-api only needs the LLM trio because hires only block on LLM
// provider absence.

interface LlmKindMeta {
  readonly displayName: string;
  readonly defaultMode: 'api_key';
}

const LLM_KIND_CATALOG: Readonly<Record<'anthropic' | 'openai' | 'google', LlmKindMeta>> = {
  anthropic: { displayName: 'Anthropic Claude', defaultMode: 'api_key' },
  openai:    { displayName: 'OpenAI',           defaultMode: 'api_key' },
  google:    { displayName: 'Google Gemini',    defaultMode: 'api_key' },
};

export type LlmConnectorKind = keyof typeof LLM_KIND_CATALOG;

export interface SuggestConnectorWidget {
  readonly schema: 'nomik.widget.v1';
  readonly source: { connector: LlmConnectorKind; ref: string };
  readonly blocks: ReadonlyArray<{
    type: 'card.connect';
    connector: LlmConnectorKind;
    displayName: string;
    reason: string;
    cta: { action_id: 'start_connect'; label: string; mode: 'api_key' };
    alt_cta: { action_id: 'dismiss'; label: 'Not now' };
  }>;
  readonly actions: {
    start_connect: { method: 'POST'; path: string };
    dismiss: { method: 'POST'; path: '/v1/internal/widget-dismiss' };
  };
}

export function buildLlmConnectorWidget(
  kind: LlmConnectorKind,
  reason: string,
  workspaceId: string,
  ref: string,
): SuggestConnectorWidget {
  const meta = LLM_KIND_CATALOG[kind];
  if (!meta) {
    throw new Error(`buildLlmConnectorWidget: unknown kind "${kind}"`);
  }
  if (!workspaceId) {
    throw new Error('buildLlmConnectorWidget: workspaceId is required');
  }
  if (!reason.trim()) {
    throw new Error('buildLlmConnectorWidget: reason is required');
  }
  const path = `/v1/workspaces/${workspaceId}/connectors/${kind}/connections`;
  return {
    schema: 'nomik.widget.v1',
    source: { connector: kind, ref },
    blocks: [{
      type: 'card.connect',
      connector: kind,
      displayName: meta.displayName,
      reason: reason.trim(),
      cta: { action_id: 'start_connect', label: `Connect ${meta.displayName}`, mode: meta.defaultMode },
      alt_cta: { action_id: 'dismiss', label: 'Not now' },
    }],
    actions: {
      start_connect: { method: 'POST', path },
      dismiss: { method: 'POST', path: '/v1/internal/widget-dismiss' },
    },
  };
}
