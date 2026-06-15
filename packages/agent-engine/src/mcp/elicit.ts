// Phase 11 elicitation — shared handler + registration.
//
// In our architecture the MCP client IS the LLM agent (not a human UI), so a server-initiated
// `elicitation/create` is answered by a TIGHT inner Haiku call constrained by the requested JSON
// schema. Soft-fails to action:'decline' on any error (the server then falls back to its soft-elicit
// `[needs_input]` envelope and the parent agent's next turn fills it with full context).
//
// Extracted from pool.ts (P7d MCP-IN-PROCESS-COLLAPSE) so BOTH the stdio pooled clients AND the
// in-process InMemoryTransport client (inMemorySquad) register the SAME handler. Without this, the
// squad's `elicitation/create` (squad is the only server that elicits — connector_suggest with no
// kind) goes unanswered when the squad runs in-process (the post-collapse default), silently
// regressing real elicitation back to the soft-elicit fallback.

import Anthropic from '@anthropic-ai/sdk';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { engineHost } from '../host';

const DEFAULT_ELICIT_MODEL = 'claude-haiku-4-5-20251001';

/** Server-initiated `elicitation/create` handler. Runs a TIGHT inner Haiku call constrained by the
 *  requested JSON schema. Returns `{action:'accept', content}` on parse success, `{action:'decline'}`
 *  on any error. Cheap by design — Haiku at ~$0.001 per elicit + a few hundred tokens. */
export async function elicitHandler(
  req: { params: { message: string; requestedSchema: unknown } },
): Promise<{ action: 'accept' | 'decline'; content?: Record<string, unknown> }> {
    // The host supplies the inner-elicitation key/model (EngineHost.elicitConfig) — the package
    // never reads a platform env var. No key bound ⇒ soft-decline (the server's [needs_input]
    // fallback handles it).
  const { apiKey, model } = engineHost().elicitConfig ?? {};
  if (!apiKey) return { action: 'decline' };
  try {
    const anthropic = new Anthropic({ apiKey });
    const schemaStr = JSON.stringify(req.params.requestedSchema, null, 2);
    const prompt = [
      `An MCP server is asking the agent to provide structured input mid-tool-execution.`,
      ``,
      `Server's message: ${req.params.message}`,
      ``,
      `Required JSON schema for your answer:`,
      schemaStr,
      ``,
      `Return ONLY a JSON object matching the schema. No prose. No code fence. Just the JSON.`,
    ].join('\n');
    const resp = await anthropic.messages.create({
      model: model ?? DEFAULT_ELICIT_MODEL,
      max_tokens: 1024,
      messages: [{ role: 'user', content: prompt }],
    });
    const textBlock = resp.content.find((b) => b.type === 'text') as { type: 'text'; text: string } | undefined;
    if (!textBlock?.text) return { action: 'decline' };
    // Strip code fences if Haiku added them, then parse.
    const cleaned = textBlock.text.trim().replace(/^```(?:json)?\n?/, '').replace(/\n?```$/, '');
    const parsed = JSON.parse(cleaned);
    if (parsed && typeof parsed === 'object') return { action: 'accept', content: parsed };
    return { action: 'decline' };
  } catch (err) {
    // Soft-fail — server falls back to soft-elicit envelope.
    console.error(`[mcp-elicit] elicitHandler soft-fail: ${err instanceof Error ? err.message : String(err)}`);
    return { action: 'decline' };
  }
}

/** Register the Phase 11 elicitation handler on an MCP Client. The Client must be constructed with
 *  `capabilities: { elicitation: {} }` so servers know elicitation is accepted. Wrapped in try/catch
 *  because the SDK's setRequestHandler surface varies across versions — a failure here just means
 *  the server's `elicitation/create` soft-fails to its `[needs_input]` envelope (no crash). */
export function registerElicitHandler(client: Client): void {
  try {
    (client as unknown as { setRequestHandler: (schema: unknown, handler: unknown) => void })
      .setRequestHandler(ElicitRequestSchema, elicitHandler);
  } catch (err) {
    console.error(`[mcp-elicit] elicit handler register failed (SDK shape): ${err instanceof Error ? err.message : String(err)}`);
  }
}
