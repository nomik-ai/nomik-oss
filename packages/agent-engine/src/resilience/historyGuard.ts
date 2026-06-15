// Engine-agnostic history-integrity guard — D-HEAL-1/2/3 + D-HEAL-15, AGENT-RESILIENCE-AND-SELF-HEALING.md.
//
// Enforces TWO invariants the provider APIs require of the message array, anywhere in history, before
// every send — so a persisted history can never permanently brick a thread:
//
//   1. PAIRING (D-HEAL-1/2): every tool-call element is answered by a matching tool-result. An
//      unanswered call ("orphan") → 400 "tool_use ids were found without tool_result blocks". Repaired
//      by SYNTHESIZING an is_error result (the model sees the interruption + adapts; Factor-9). The
//      reverse orphan (result with no call) is dropped.
//   2. TOOL-REFERENCE (D-HEAL-15): every tool-call references a tool that is STILL in the current
//      registry. A connector rename/revoke (e.g. `google_workspace_gmail_api` → granular actions) leaves
//      the persisted history referencing a gone tool → 400 "Tool reference 'X' not found in available
//      tools". Reconciled by DEGRADING the now-unavailable call (+ its result) to plain text — the
//      reference is removed but the context (what was called, what came back) is preserved, so the model
//      can re-call the new tool. Pass `availableTools` to enable; omit it (sub-agents) to skip.
//
// Only the message SHAPE is provider-specific (per-engine adapter); the policy is shared, per
// [[feedback-engine-iso-perimeter]]. The reactive last-resort (prune→fresh on a residual 400) lives in
// the engine loop (resilience/recover.ts) — together they GUARANTEE liveness for any change.

import type Anthropic from '@anthropic-ai/sdk';
import type OpenAI from 'openai';
import type { GeminiContent, GeminiPart, GeminiFunctionCall } from '../engines/gemini.engine';

export interface RepairResult<TMsg> {
  /** The repaired array (a new array when anything changed; otherwise the input is returned as-is). */
  readonly messages: TMsg[];
  /** Count of synthetic tool-results inserted to answer orphan tool-calls. */
  readonly repaired: number;
  /** Count of orphan tool-results removed (result with no preceding call). */
  readonly dropped: number;
  /** Count of tool-calls degraded to text because they reference a now-unavailable tool (D-HEAL-15). */
  readonly reconciled: number;
}

export interface HistoryGuard<TMsg> {
  /** Enforce pairing + (when availableTools given) tool-reference validity, anywhere in the array. */
  repair(messages: TMsg[], availableTools?: ReadonlySet<string>): RepairResult<TMsg>;
}

const SYNTHETIC_INTERRUPT =
  'Tool call did not complete — it was interrupted before execution (e.g. the turn hit the ' +
  'output-token limit or errored mid-flight). No result was produced. Continue without it, or ' +
  'retry the call if you still need it.';

function truncate(s: string, n = 300): string { return s.length > n ? s.slice(0, n) + '…' : s; }

function blockType(b: unknown): string | undefined {
  return b && typeof b === 'object' ? (b as { type?: string }).type : undefined;
}

// ── Anthropic adapter ──────────────────────────────────────────────────────────────────────────
type Param = Anthropic.MessageParam;
type Content = Param['content'];

function asBlocks(content: Content): Anthropic.ContentBlockParam[] {
  if (typeof content === 'string') return content.length ? [{ type: 'text', text: content }] : [];
  return [...content];
}
function toolUseIds(content: Content): { id: string; name: string }[] {
  if (typeof content === 'string') return [];
  const out: { id: string; name: string }[] = [];
  for (const b of content) if (blockType(b) === 'tool_use') { const tu = b as Anthropic.ToolUseBlockParam; out.push({ id: tu.id, name: tu.name }); }
  return out;
}
function answeredIds(content: Content): Set<string> {
  const ids = new Set<string>();
  if (typeof content !== 'string') for (const b of content) if (blockType(b) === 'tool_result') ids.add((b as Anthropic.ToolResultBlockParam).tool_use_id);
  return ids;
}
function syntheticResult(id: string): Anthropic.ToolResultBlockParam {
  return { type: 'tool_result', tool_use_id: id, content: SYNTHETIC_INTERRUPT, is_error: true };
}
function anthropicResultText(content: Anthropic.ToolResultBlockParam['content']): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((b) => ('text' in b ? String((b as { text?: unknown }).text ?? '') : '')).join('\n');
  return '';
}

/** Convert tool_use / tool_result blocks referencing an unavailable tool into text (D-HEAL-15). */
function reconcileAnthropic(messages: Param[], available: ReadonlySet<string>): { messages: Param[]; reconciled: number } {
  const degraded = new Map<string, string>(); // tool_use_id -> name
  for (const msg of messages) {
    if (msg.role === 'assistant' && Array.isArray(msg.content)) {
      for (const b of msg.content) if (blockType(b) === 'tool_use') {
        const tu = b as Anthropic.ToolUseBlockParam;
        if (!available.has(tu.name)) degraded.set(tu.id, tu.name);
      }
    }
  }
  if (degraded.size === 0) return { messages, reconciled: 0 };
  const out = messages.map((msg) => {
    if (typeof msg.content === 'string') return msg;
    let changed = false;
    const content = msg.content.map((b): Anthropic.ContentBlockParam => {
      const t = blockType(b);
      if (t === 'tool_use' && degraded.has((b as Anthropic.ToolUseBlockParam).id)) {
        const tu = b as Anthropic.ToolUseBlockParam; changed = true;
        return { type: 'text', text: `[note] earlier called tool \`${tu.name}\` (no longer available); input: ${truncate(JSON.stringify(tu.input ?? {}))}` };
      }
      if (t === 'tool_result' && degraded.has((b as Anthropic.ToolResultBlockParam).tool_use_id)) {
        const tr = b as Anthropic.ToolResultBlockParam; changed = true;
        return { type: 'text', text: `[note] \`${degraded.get(tr.tool_use_id)}\` returned: ${truncate(anthropicResultText(tr.content))}` };
      }
      return b;
    });
    return changed ? { ...msg, content } : msg;
  });
  return { messages: out, reconciled: degraded.size };
}

export const anthropicHistoryGuard: HistoryGuard<Param> = {
  repair(messages, availableTools) {
    const rec = availableTools ? reconcileAnthropic(messages, availableTools) : { messages, reconciled: 0 };
    const working = rec.messages;
    const out: Param[] = [];
    let pending: { id: string; name: string }[] = [];
    let repaired = 0;
    let dropped = 0;
    const flushPending = () => { if (pending.length) { out.push({ role: 'user', content: pending.map((p) => syntheticResult(p.id)) }); repaired += pending.length; pending = []; } };
    for (const msg of working) {
      if (msg.role === 'assistant') {
        flushPending();
        out.push(msg);
        pending = toolUseIds(msg.content);
      } else if (msg.role === 'user') {
        if (pending.length) {
          const answered = answeredIds(msg.content);
          const missing = pending.filter((p) => !answered.has(p.id));
          if (missing.length) { out.push({ role: 'user', content: [...missing.map((m) => syntheticResult(m.id)), ...asBlocks(msg.content)] }); repaired += missing.length; }
          else out.push(msg);
          pending = [];
        } else if (typeof msg.content !== 'string' && msg.content.some((b) => blockType(b) === 'tool_result')) {
          const kept = msg.content.filter((b) => blockType(b) !== 'tool_result');
          dropped += msg.content.length - kept.length;
          if (kept.length) out.push({ role: 'user', content: kept });
        } else out.push(msg);
      } else out.push(msg);
    }
    flushPending();
    if (repaired === 0 && dropped === 0 && rec.reconciled === 0) return { messages, repaired: 0, dropped: 0, reconciled: 0 };
    return { messages: out, repaired, dropped, reconciled: rec.reconciled };
  },
};

// ── OpenAI / Codex adapter ─────────────────────────────────────────────────────────────────────
// Tool results are SEPARATE role:'tool' messages. Reconcile = remove degraded tool_calls from the
// assistant (+ note their names); the now-orphan tool messages are dropped by the pairing pass.
type OAIMsg = OpenAI.Chat.ChatCompletionMessageParam;

function reconcileOpenAI(messages: OAIMsg[], available: ReadonlySet<string>): { messages: OAIMsg[]; reconciled: number } {
  const degradedNames = new Map<string, string>(); // tool_call id -> name
  for (const msg of messages) if (msg.role === 'assistant') {
    for (const c of (msg as OpenAI.Chat.ChatCompletionAssistantMessageParam).tool_calls ?? [])
      if (c.type === 'function' && !available.has(c.function.name)) degradedNames.set(c.id, c.function.name);
  }
  if (degradedNames.size === 0) return { messages, reconciled: 0 };
  const out: OAIMsg[] = [];
  for (const msg of messages) {
    if (msg.role === 'assistant') {
      const am = msg as OpenAI.Chat.ChatCompletionAssistantMessageParam;
      const calls = am.tool_calls ?? [];
      const removed = calls.filter((c) => c.type === 'function' && degradedNames.has(c.id));
      if (removed.length === 0) { out.push(msg); continue; }
      const kept = calls.filter((c) => !(c.type === 'function' && degradedNames.has(c.id)));
      const note = `[note] earlier called now-unavailable tool(s): ${removed.map((c) => `\`${(c as OpenAI.Chat.ChatCompletionMessageToolCall & { function: { name: string } }).function.name}\``).join(', ')}`;
      const content = (typeof am.content === 'string' && am.content ? am.content + '\n\n' : '') + note;
      const next: OpenAI.Chat.ChatCompletionAssistantMessageParam = { role: 'assistant', content };
      if (kept.length) next.tool_calls = kept;
      out.push(next);
    } else if (msg.role === 'tool' && degradedNames.has((msg as OpenAI.Chat.ChatCompletionToolMessageParam).tool_call_id)) {
      // drop the result for a removed call (the pairing pass would otherwise see it as an orphan)
    } else out.push(msg);
  }
  return { messages: out, reconciled: degradedNames.size };
}

export const openaiHistoryGuard: HistoryGuard<OAIMsg> = {
  repair(messages, availableTools) {
    const rec = availableTools ? reconcileOpenAI(messages, availableTools) : { messages, reconciled: 0 };
    const working = rec.messages;
    const out: OAIMsg[] = [];
    let pending: string[] = [];
    let repaired = 0;
    let dropped = 0;
    const flush = () => { for (const id of pending) { out.push({ role: 'tool', tool_call_id: id, content: SYNTHETIC_INTERRUPT }); repaired += 1; } pending = []; };
    for (const msg of working) {
      if (msg.role === 'assistant') {
        flush();
        out.push(msg);
        pending = ((msg as OpenAI.Chat.ChatCompletionAssistantMessageParam).tool_calls ?? []).filter((c) => c.type === 'function').map((c) => c.id);
      } else if (msg.role === 'tool') {
        const id = (msg as OpenAI.Chat.ChatCompletionToolMessageParam).tool_call_id;
        const idx = pending.indexOf(id);
        if (idx >= 0) { pending.splice(idx, 1); out.push(msg); } else dropped += 1;
      } else { flush(); out.push(msg); }
    }
    flush();
    if (repaired === 0 && dropped === 0 && rec.reconciled === 0) return { messages, repaired: 0, dropped: 0, reconciled: 0 };
    return { messages: out, repaired, dropped, reconciled: rec.reconciled };
  },
};

// ── Gemini adapter ─────────────────────────────────────────────────────────────────────────────
function gKey(x: { id?: string; name?: string }): string { return x.id || x.name || ''; }
function gSynthResponse(c: GeminiFunctionCall): GeminiPart {
  return { functionResponse: { id: c.id, name: c.name ?? '', response: { error: SYNTHETIC_INTERRUPT } } };
}

function reconcileGemini(messages: GeminiContent[], available: ReadonlySet<string>): { messages: GeminiContent[]; reconciled: number } {
  const degradedKeys = new Set<string>(); // id-or-name keys
  const degradedNames = new Set<string>();
  for (const c of messages) if (c.role === 'model') for (const p of c.parts ?? []) {
    if (p.functionCall && !available.has(p.functionCall.name ?? '')) { degradedKeys.add(gKey(p.functionCall)); degradedNames.add(p.functionCall.name ?? ''); }
  }
  if (degradedKeys.size === 0) return { messages, reconciled: 0 };
  const out = messages.map((c) => {
    let changed = false;
    const parts = (c.parts ?? []).map((p): GeminiPart => {
      if (p.functionCall && degradedNames.has(p.functionCall.name ?? '')) {
        changed = true;
        return { text: `[note] earlier called tool \`${p.functionCall.name}\` (no longer available); input: ${truncate(JSON.stringify(p.functionCall.args ?? {}))}` };
      }
      if (p.functionResponse && degradedKeys.has(gKey(p.functionResponse))) {
        changed = true;
        const resp = (p.functionResponse.response ?? {}) as { result?: unknown; error?: unknown };
        return { text: `[note] \`${p.functionResponse.name}\` returned: ${truncate(String(resp.result ?? resp.error ?? ''))}` };
      }
      return p;
    });
    return changed ? { ...c, parts } : c;
  });
  return { messages: out, reconciled: degradedKeys.size };
}

export const geminiHistoryGuard: HistoryGuard<GeminiContent> = {
  repair(messages, availableTools) {
    const rec = availableTools ? reconcileGemini(messages, availableTools) : { messages, reconciled: 0 };
    const working = rec.messages;
    const out: GeminiContent[] = [];
    let pending: GeminiFunctionCall[] = [];
    let repaired = 0;
    let dropped = 0;
    const flush = () => { if (pending.length) { out.push({ role: 'user', parts: pending.map(gSynthResponse) }); repaired += pending.length; pending = []; } };
    for (const c of working) {
      if (c.role === 'model') {
        flush();
        out.push(c);
        pending = (c.parts ?? []).filter((p) => p.functionCall).map((p) => p.functionCall as GeminiFunctionCall);
      } else if (pending.length) {
        const answered = new Set((c.parts ?? []).filter((p) => p.functionResponse).map((p) => gKey(p.functionResponse!)));
        const missing = pending.filter((fc) => !answered.has(gKey(fc)));
        if (missing.length) { out.push({ role: 'user', parts: [...missing.map(gSynthResponse), ...(c.parts ?? [])] }); repaired += missing.length; }
        else out.push(c);
        pending = [];
      } else if ((c.parts ?? []).some((p) => p.functionResponse)) {
        const kept = (c.parts ?? []).filter((p) => !p.functionResponse);
        dropped += (c.parts ?? []).length - kept.length;
        if (kept.length) out.push({ role: 'user', parts: kept });
      } else out.push(c);
    }
    flush();
    if (repaired === 0 && dropped === 0 && rec.reconciled === 0) return { messages, repaired: 0, dropped: 0, reconciled: 0 };
    return { messages: out, repaired, dropped, reconciled: rec.reconciled };
  },
};
