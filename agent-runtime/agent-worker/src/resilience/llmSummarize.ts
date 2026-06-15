// A Summarize function backed by the agent's OWN Anthropic-compatible endpoint (DeepSeek for the
// fleet) — the engine of the living-summary ceiling (historyBudget.summarizeAndAnchor). Cheap (low
// max_tokens) and FAIL-OPEN: any missing-creds / non-200 / timeout / parse error returns null, and the
// caller falls back to the deterministic tier-2.5 anchor, so the floor is never lost.

import type { Summarize } from '@nomik/agent-engine';

export function makeSummarizer(): Summarize | null {
  const apiKey = process.env.ANTHROPIC_API_KEY || process.env.NOMIK_ORACLE_DEEPSEEK_KEY;
  const baseURL = (process.env.ANTHROPIC_BASE_URL || process.env.NOMIK_ORACLE_DEEPSEEK_BASE_URL || '').replace(/\/+$/, '');
  const model = process.env.WORKER_HISTORY_SUMMARY_MODEL || process.env.NOMIK_ORACLE_DEEPSEEK_MODEL || process.env.AGENT_MODEL || process.env.ANTHROPIC_MODEL || 'deepseek-v4-flash';
  if (!apiKey || !baseURL) return null;
  const maxTokens = Number(process.env.WORKER_HISTORY_SUMMARY_MAXTOK || 2048);
  const timeoutMs = Number(process.env.WORKER_HISTORY_SUMMARY_TIMEOUT_MS || 30_000);

  return async (system: string, user: string): Promise<string | null> => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const r = await fetch(`${baseURL}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({ model, max_tokens: maxTokens, system, messages: [{ role: 'user', content: user }] }),
        signal: ctrl.signal,
      });
      if (!r.ok) return null;
      const j = (await r.json()) as { content?: Array<{ type?: string; text?: string }> };
      const text = Array.isArray(j.content) ? j.content.filter((b) => b?.type === 'text').map((b) => b.text ?? '').join('') : '';
      return text.trim() || null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };
}
