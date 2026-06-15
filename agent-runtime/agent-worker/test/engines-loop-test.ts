#!/usr/bin/env tsx
// Layer A — engine events() LOOP coverage with an INJECTED fake SDK client (no API keys, no
// network). This closes the #1 coverage hole: the real-API Layer-B tests only run for claude +
// oracle, so the codex/gemini/openai agentic loops were previously unexercised. Per the iso-
// perimeter grand rule ([[feedback-engine-iso-perimeter]]) every cloud engine drives the SAME
// shared surface (ToolRegistry + HookRegistry + sub-agent + sessionStore), so we assert the SAME
// behavioral contract against EACH engine with a per-engine fake shaped like its SDK:
//
//   1. tool dispatch        — a model tool call runs through the registry; its result is threaded
//                             back into the NEXT request as a tool_result/tool message.
//   2. PreToolUse deny      — the bashSanity default hook denies an empty Bash command; the tool
//                             never executes and the denial is threaded back to the model.
//   3. max_turns            — a model that never stops calling tools is capped → turn_result.max_turns.
//   4. interrupt            — interrupt() mid-loop yields turn_result.interrupt and stops.
//   5. API error            — a thrown SDK error becomes turn_result.error (the loop never crashes).
//   6. sub-agent recursion  — the Agent tool recursively opens a child session (same engine + same
//                             injected client) and threads the child's final text back to the parent.
//
// The fake client RECORDS every request, so "threading" is asserted by inspecting what the engine
// sent on the SECOND call — the strongest trajectory assertion (we prove the loop, not just a reply).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import '../src/engineHost'; // engine-package host bindings (BUILT_IN_TOOLS + defaultHooks)
import { claudeEngine, codexEngine, geminiEngine, openaiEngine } from '@nomik/agent-engine';

// The engines wrap all durable-state FS ops in try/catch, so the default ENV_MEM_DIR is harmless
// in tests (loadSession misses, saveSession/audit no-op). The one file we DO need is the marker the
// Read tool dispatches against — keep it in a throwaway temp dir that we make the jail root.
const MARKER = 'HELLO_FROM_TOOL';
const MARKER_DIR = mkdtempSync(join(tmpdir(), 'engloop-'));
// The file tools are jailed to the agent workspace root (AGENT_CWD); point it at the throwaway
// temp dir so the Read tool reaches the marker IN-JAIL. (An absolute /tmp path outside the root is
// correctly rejected by the jail — production reads are confined to the workspace.) The engines
// resolve cwd live at tool-execution, so this set is robust regardless of module-load order.
process.env.AGENT_CWD = MARKER_DIR;
const MARKER_FILE = join(MARKER_DIR, 'marker.txt');
writeFileSync(MARKER_FILE, MARKER);

let threadSeq = 0;
const nextThread = () => `thread.loop.${threadSeq++}`;

type ScriptItem = unknown | Error;

// ── Per-engine kit ──────────────────────────────────────────────────────────────────────────────
// Each kit knows (a) how to build a fake client that serves a scripted sequence of responses (and
// repeats the LAST item forever — so a one-element script drives an infinite tool-calling model),
// and (b) how to build the two response shapes the scenarios need: a tool-calling turn and a final
// text turn. Everything downstream is engine-agnostic.
interface Kit {
  name: string;
  engine: { openSession: (opts: Record<string, unknown>) => EngineSession };
  fake: (script: ScriptItem[]) => { calls: unknown[]; client: unknown };
  toolTurn: (name: string, input: unknown) => unknown;
  textTurn: (text: string) => unknown;
  // openai requires a baseURL — kit supplies the extra opts each engine needs.
  extraOpts?: Record<string, unknown>;
}

interface EngineSession {
  enqueue: (t: { type: 'user'; message: { role: 'user'; content: string } }) => void;
  interrupt: () => void;
  dispose: () => void;
  events: () => AsyncGenerator<{ type: string; tool?: string; text?: string; subtype?: string; error?: string; ok?: boolean; content?: string }>;
}

function makeFake<T>(script: ScriptItem[]): { calls: unknown[]; client: T; serve: () => unknown } {
  const calls: unknown[] = [];
  let i = 0;
  const serve = () => {
    const item = script[Math.min(i, script.length - 1)];
    i += 1;
    if (item instanceof Error) throw item;
    return item;
  };
  return { calls, client: undefined as unknown as T, serve };
}

const claudeKit: Kit = {
  name: 'claude',
  engine: claudeEngine,
  fake: (script) => {
    const f = makeFake(script);
    return {
      calls: f.calls,
      client: {
        messages: {
          // D-RFS-1: the engine streams now — stream() returns a MessageStream-shaped fake. These
          // tool/text scenarios need no content_block events (deltas only fire for a send_message
          // reply — see the streaming-deltas test); finalMessage() returns the scripted response (or
          // throws the scripted Error, surfacing on consumption exactly like the real SDK).
          stream: (params: unknown) => {
            f.calls.push(params);
            let served: unknown; let err: unknown;
            try { served = f.serve(); } catch (e) { err = e; }
            return {
              async *[Symbol.asyncIterator]() { /* no streamed blocks in these scenarios */ },
              finalMessage: async () => { if (err) throw err; return served; },
              abort: () => {},
            };
          },
        },
      },
    };
  },
  toolTurn: (name, input) => ({
    id: 'msg_x', model: 'claude-sonnet-4-5', role: 'assistant',
    content: [{ type: 'tool_use', id: `tu_${name}`, name, input }],
    stop_reason: 'tool_use', stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  }),
  textTurn: (text) => ({
    id: 'msg_x', model: 'claude-sonnet-4-5', role: 'assistant',
    content: [{ type: 'text', text }],
    stop_reason: 'end_turn', stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  }),
};

const codexKit: Kit = {
  name: 'codex',
  engine: codexEngine,
  fake: (script) => {
    const f = makeFake(script);
    return {
      calls: f.calls,
      client: {
        chat: { completions: {
          // D-RFS-1: the engine streams now — stream() returns a ChatCompletionStream-shaped fake;
          // finalChatCompletion() returns the scripted response (or throws the scripted Error).
          stream: (params: unknown) => {
            f.calls.push(params);
            let served: unknown; let err: unknown;
            try { served = f.serve(); } catch (e) { err = e; }
            return {
              async *[Symbol.asyncIterator]() { /* no streamed chunks in these scenarios */ },
              finalChatCompletion: async () => { if (err) throw err; return served; },
              abort: () => {},
            };
          },
        } },
      },
    };
  },
  toolTurn: (name, input) => ({
    id: 'cmpl_x', model: 'gpt-5-codex',
    choices: [{
      index: 0,
      message: { role: 'assistant', content: null, tool_calls: [{ id: `tc_${name}`, type: 'function', function: { name, arguments: JSON.stringify(input) } }] },
      finish_reason: 'tool_calls',
    }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  }),
  textTurn: (text) => ({
    id: 'cmpl_x', model: 'gpt-5-codex',
    choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  }),
};

const geminiKit: Kit = {
  name: 'gemini',
  engine: geminiEngine,
  fake: (script) => {
    const f = makeFake(script);
    return {
      calls: f.calls,
      // D-RFS-2 (2026-05-28): the engine now streams via generateContentStream. The fake yields the
      // turn's full response as a single chunk, which the engine's accumulator collapses into the
      // same synthesized response shape the non-streaming path used.
      client: { models: { generateContentStream: async (params: unknown) => {
        f.calls.push(params);
        const single = f.serve();
        async function* gen() { yield single; }
        return gen();
      } } },
    };
  },
  toolTurn: (name, input) => ({
    responseId: 'resp_x', text: undefined,
    functionCalls: [{ id: `fc_${name}`, name, args: input }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
  }),
  textTurn: (text) => ({
    responseId: 'resp_x', text, functionCalls: [],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
  }),
};

const openaiKit: Kit = {
  name: 'openai',
  engine: openaiEngine,
  // openai shares codex's OpenAI-chat-completions shape (it IS the local/self-hosted hop).
  fake: codexKit.fake,
  toolTurn: codexKit.toolTurn,
  textTurn: codexKit.textTurn,
  extraOpts: { baseURL: 'http://local.test/v1' },
};

const kits = [claudeKit, codexKit, geminiKit, openaiKit];

// Drive one user turn through a session, collecting events until the first turn_result. Optionally
// interrupt() the moment the first tool_use is observed (for the interrupt scenario).
async function drive(
  session: EngineSession,
  opts: { interruptOnToolUse?: boolean } = {},
): Promise<Array<{ type: string; tool?: string; text?: string; subtype?: string; error?: string; ok?: boolean; content?: string }>> {
  session.enqueue({ type: 'user', message: { role: 'user', content: 'go' } });
  const events: Array<{ type: string; tool?: string; text?: string; subtype?: string; error?: string; ok?: boolean; content?: string }> = [];
  for await (const ev of session.events()) {
    events.push(ev);
    if (opts.interruptOnToolUse && ev.type === 'tool_use') session.interrupt();
    if (ev.type === 'turn_result') break;
  }
  session.dispose();
  return events;
}

function open(kit: Kit, script: ScriptItem[], extra: Record<string, unknown> = {}) {
  const { calls, client } = kit.fake(script);
  const session = kit.engine.openSession({
    threadId: nextThread(),
    systemPrompt: 'You are a test agent.',
    history: [],
    _client: client,
    ...(kit.extraOpts ?? {}),
    ...extra,
  });
  return { calls, session };
}

for (const kit of kits) {
  test(`${kit.name}: tool dispatch runs the tool + threads its result into the next request`, async () => {
    const { calls, session } = open(kit, [
      kit.toolTurn('Read', { file_path: MARKER_FILE }),
      kit.textTurn('all done'),
    ]);
    const events = await drive(session);

    const types = events.map((e) => e.type);
    assert.ok(types.includes('tool_use'), `expected a tool_use event, got ${types.join(',')}`);
    assert.equal(events.find((e) => e.type === 'tool_use')?.tool, 'Read');
    assert.ok(events.some((e) => e.type === 'assistant_text' && e.text === 'all done'));
    const tr = events.find((e) => e.type === 'turn_result');
    assert.equal(tr?.subtype, 'success');
    // §8 — the tool OUTPUT is surfaced as a first-class tool_result event (every engine).
    const trEvent = events.find((e) => e.type === 'tool_result');
    assert.ok(trEvent, `expected a tool_result event, got ${types.join(',')}`);
    assert.equal(trEvent?.tool, 'Read');
    assert.equal(trEvent?.ok, true, 'a successful Read must report ok:true');
    assert.ok(String(trEvent?.content).includes(MARKER), 'tool_result content must carry the tool output');
    // The strongest assertion: the tool's OUTPUT was threaded back into the 2nd request.
    assert.equal(calls.length, 2, 'engine should have made a second request after the tool ran');
    assert.ok(JSON.stringify(calls).includes(MARKER), 'tool result must be threaded into the next request');
  });

  test(`${kit.name}: PreToolUse deny (bashSanity) blocks the tool + threads the denial`, async () => {
    const { calls, session } = open(kit, [
      kit.toolTurn('Bash', { command: '' }), // bashSanity denies empty commands BEFORE execution
      kit.textTurn('ok, understood'),
    ]);
    const events = await drive(session);

    const tr = events.find((e) => e.type === 'turn_result');
    assert.equal(tr?.subtype, 'success');
    assert.equal(calls.length, 2);
    const sent = JSON.stringify(calls);
    assert.ok(sent.includes('bashSanity'), 'the hook denial reason must be threaded back to the model');
    // The Bash tool must NOT have run — an executed empty command would not produce a bashSanity reason.
  });

  test(`${kit.name}: max_turns caps a model that never stops calling tools`, async () => {
    const { calls, session } = open(kit, [kit.toolTurn('Read', { file_path: MARKER_FILE })], { maxTurns: 2 });
    const events = await drive(session);

    const tr = events.find((e) => e.type === 'turn_result');
    assert.equal(tr?.subtype, 'max_turns');
    assert.equal(calls.length, 2, 'should stop after exactly maxTurns requests');
  });

  test(`${kit.name}: interrupt() mid-loop yields turn_result.interrupt`, async () => {
    const { session } = open(kit, [
      kit.toolTurn('Read', { file_path: MARKER_FILE }),
      kit.textTurn('should not be reached'),
    ]);
    const events = await drive(session, { interruptOnToolUse: true });

    const tr = events.find((e) => e.type === 'turn_result');
    assert.equal(tr?.subtype, 'interrupt');
  });

  test(`${kit.name}: a thrown SDK error becomes turn_result.error (loop never crashes)`, async () => {
    const { session } = open(kit, [new Error('boom-from-fake')]);
    const events = await drive(session);

    assert.equal(events.length, 1, 'only a turn_result should be emitted on a first-call failure');
    assert.equal(events[0].type, 'turn_result');
    assert.equal(events[0].subtype, 'error');
    assert.ok(String(events[0].error).includes('boom-from-fake'));
  });

  test(`${kit.name}: sub-agent (Agent tool) recursion threads the child's final text to the parent`, async () => {
    const { calls, session } = open(kit, [
      kit.toolTurn('Agent', { prompt: 'investigate the thing' }), // parent spawns a child
      kit.textTurn('SUBAGENT_DONE'),                              // child's only turn
      kit.textTurn('parent summary'),                            // parent's closing turn
    ]);
    const events = await drive(session);

    assert.ok(events.some((e) => e.type === 'tool_use' && e.tool === 'Agent'));
    assert.ok(events.some((e) => e.type === 'assistant_text' && e.text === 'parent summary'));
    const tr = events.find((e) => e.type === 'turn_result');
    assert.equal(tr?.subtype, 'success');
    // 3 requests total: parent#0 (spawn) → child#0 (SUBAGENT_DONE) → parent#1 (summary), shared client.
    assert.equal(calls.length, 3);
    assert.ok(JSON.stringify(calls).includes('SUBAGENT_DONE'), "child's final text must thread into the parent");
  });
}

// ── §8 first-class thinking ─────────────────────────────────────────────────────────────────────
// Thinking is engine-shaped (Claude: a `thinking` content block; Gemini: a part with thought:true),
// so these are per-engine rather than in the shared kit loop. They prove reasoning is surfaced as a
// first-class event (observable + feed-anchorable) rather than collapsed into assistant_text/lost.

test('claude: an extended-thinking block surfaces as a thinking event (§8)', async () => {
  const thinkingTurn = {
    id: 'msg_t', model: 'claude-sonnet-4-6', role: 'assistant',
    content: [
      { type: 'thinking', thinking: 'Let me reason about this step by step.' },
      { type: 'text', text: 'final answer' },
    ],
    stop_reason: 'end_turn', stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  };
  const { session } = open(claudeKit, [thinkingTurn]);
  const events = await drive(session);
  const think = events.find((e) => e.type === 'thinking');
  assert.ok(think, `expected a thinking event, got ${events.map((e) => e.type).join(',')}`);
  assert.ok(String(think?.text).includes('step by step'));
  assert.ok(events.some((e) => e.type === 'assistant_text' && e.text === 'final answer'));
});

test('claude: a malformed-response parse error recovers on retry, not a silent turn loss (INCIDENT 2026-06-05)', async () => {
  // The provider streamed unparseable tool-call JSON → finalMessage() throws a client-side parse error.
  // Pre-fix this classified as 'unknown' (non-retryable) → turn_result.error with the reply lost. Now it's
  // 'malformed_response' (retryable): the clean turn is re-issued and completes normally. First call throws
  // the parse error; the second serves the recovered reply.
  const parseErr = new Error(`Expected ',' or '}' after property value in JSON at position 253 (line 1 column 254)`);
  const { calls, session } = open(claudeKit, [parseErr, claudeKit.textTurn('recovered after the bad-JSON turn')]);
  const events = await drive(session);
  const tr = events.find((e) => e.type === 'turn_result');
  assert.equal(tr?.subtype, 'success', `malformed_response must recover to success, got ${tr?.subtype} (${tr?.error ?? ''})`);
  assert.ok(events.some((e) => e.type === 'assistant_text' && e.text === 'recovered after the bad-JSON turn'),
    'the recovered reply must be emitted as the turn text');
  assert.equal(calls.length, 2, 'the failed generation should be re-issued exactly once');
});

test('claude: turn_result carries reliability telemetry (latency/tool-success/context%/cache-hit)', async () => {
  // A tool turn then a final turn whose usage shows a 90% cache hit + 1100 input tokens.
  const finalWithCache = {
    id: 'msg_x', model: 'claude-sonnet-4-6', role: 'assistant',
    content: [{ type: 'text', text: 'done' }],
    stop_reason: 'end_turn', stop_sequence: null,
    usage: { input_tokens: 100, output_tokens: 5, cache_read_input_tokens: 900, cache_creation_input_tokens: 100 },
  };
  // Pin the model explicitly: contextWindowFor() reads opts.model, NOT the response usage.model
  // — so a DEFAULT_MODEL bump (sonnet → haiku, etc.) would otherwise drift this assertion.
  const { session } = open(claudeKit, [claudeKit.toolTurn('Read', { file_path: MARKER_FILE }), finalWithCache], { model: 'claude-sonnet-4-6' });
  const events = await drive(session);
  const tr = events.find((e) => e.type === 'turn_result') as Record<string, number | string> | undefined;
  assert.ok(tr, 'expected a turn_result');
  assert.equal(tr.subtype, 'success');
  assert.equal(tr.apiCalls, 2, 'tool turn + final turn = 2 API round-trips');
  assert.equal(tr.toolCalls, 1, 'one tool (Read) ran');
  assert.equal(tr.toolErrors, 0, 'the Read succeeded');
  assert.equal(tr.contextTokens, 1100, 'input + cache_read + cache_creation');
  assert.equal(tr.cacheHitRate, 0.9, 'cache_read 900 / (900+100) cache input');
  assert.equal(tr.contextPct, 0.001, '1100 / 1,000,000 (sonnet-4-6 window), 3dp');
  assert.equal(typeof tr.latencyMs, 'number', 'turn wall-time captured');
  assert.equal(typeof tr.ttftMs, 'number', 'time-to-first-response captured');
});

test('gemini: an includeThoughts reasoning part surfaces as a thinking event (§8)', async () => {
  const thinkingTurn = {
    responseId: 'resp_t', text: 'answer',
    candidates: [{ content: { parts: [{ thought: true, text: 'reasoning about it' }, { text: 'answer' }] } }],
    functionCalls: [],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, thoughtsTokenCount: 3 },
  };
  const { session } = open(geminiKit, [thinkingTurn]);
  const events = await drive(session);
  const think = events.find((e) => e.type === 'thinking');
  assert.ok(think, `expected a thinking event, got ${events.map((e) => e.type).join(',')}`);
  assert.ok(String(think?.text).includes('reasoning'));
});

// Server-tool parity surfacing: the model's inline code_execution arrives as executableCode +
// codeExecutionResult parts; google_search grounding arrives as candidate.groundingMetadata. The
// events loop must surface both as tool_use/tool_result so the research shows in the trace (the
// gemini analogue of claude's server_tool_use surfacing). Verifies the BUG-E surfacing logic
// without a real GOOGLE_API_KEY (the tool-mixing acceptance is a server-side behavior that still
// needs a live gemini turn).
test('gemini: inline code_execution + google_search grounding surface as tool_use/tool_result', async () => {
  const researchTurn = {
    responseId: 'resp_r', text: 'OpenAI is an AI lab.',
    candidates: [{
      content: {
        parts: [
          { executableCode: { code: 'print(search("OpenAI"))', language: 'PYTHON' } },
          { codeExecutionResult: { outcome: 'OUTCOME_OK', output: 'OpenAI: AI research lab' } },
          { text: 'OpenAI is an AI lab.' },
        ],
      },
      groundingMetadata: { webSearchQueries: ['OpenAI latest news'] },
    }],
    functionCalls: [],
    usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 8 },
  };
  const { session } = open(geminiKit, [researchTurn]);
  const events = await drive(session);
  const types = events.map((e) => `${e.type}:${e.tool ?? ''}`).join(',');
  // code_execution → tool_use + tool_result
  assert.ok(events.some((e) => e.type === 'tool_use' && e.tool === 'code_execution'), `expected code_execution tool_use; got ${types}`);
  const codeResult = events.find((e) => e.type === 'tool_result' && e.tool === 'code_execution');
  assert.ok(codeResult, `expected code_execution tool_result; got ${types}`);
  assert.equal(codeResult?.ok, true);
  assert.ok(String(codeResult?.content).includes('OpenAI'));
  // grounding → web_search tool_use
  assert.ok(events.some((e) => e.type === 'tool_use' && e.tool === 'web_search'), `expected web_search (grounding) tool_use; got ${types}`);
  // the turn still completes successfully with the model's text
  assert.ok(events.some((e) => e.type === 'assistant_text' && String(e.text).includes('AI lab')));
  assert.ok(events.some((e) => e.type === 'turn_result' && e.subtype === 'success'));
});

test('gemini: a failed code_execution result is surfaced as tool_result ok=false', async () => {
  const failTurn = {
    responseId: 'resp_f', text: 'hit an error',
    candidates: [{
      content: {
        parts: [
          { executableCode: { code: 'boom()', language: 'PYTHON' } },
          { codeExecutionResult: { outcome: 'OUTCOME_FAILED', output: 'NameError: boom' } },
          { text: 'hit an error' },
        ],
      },
    }],
    functionCalls: [],
    usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 4 },
  };
  const { session } = open(geminiKit, [failTurn]);
  const events = await drive(session);
  const r = events.find((e) => e.type === 'tool_result' && e.tool === 'code_execution');
  assert.ok(r, 'expected a code_execution tool_result');
  assert.equal(r?.ok, false, 'OUTCOME_FAILED → ok=false');
});
