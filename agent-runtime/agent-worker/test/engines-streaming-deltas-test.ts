#!/usr/bin/env tsx
// Layer A — D-RFS-2 reply-as-text streaming (test:streaming-deltas). Proves the claude engine streams
// the agent's REPLY incrementally from the model's text-block deltas: when the model writes its reply
// as plain text, Anthropic emits `content_block_delta` events of type `text_delta` smoothly during
// generation (proven by live probe — see REPLY-FEEL-STREAMING-PERF-INVESTIGATION-2026-05-28.md §4),
// and the engine forwards each fragment as `assistant_delta`. Result: the chat bubble types out as the
// model writes, and voice TTS speaks the first sentence early. Uses an injected fake stream (no API
// key, no network); a >coalesce-window delay between fragments forces ≥2 separate flushes through the
// 50ms DeltaCoalescer.
//
// D-RFS-1 (input_json_delta walk for send_message's `message` field) was SUPERSEDED on 2026-05-28
// because Anthropic delivers `input_json_delta` in a terminal burst (cannot type out). See
// REPLY-FEEL-AND-STREAMING.md §2.1.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../src/engineHost'; // engine-package host bindings (BUILT_IN_TOOLS + defaultHooks)
import { claudeEngine, geminiEngine, openaiEngine } from '@nomik/agent-engine';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

test('claude streaming: a text-block reply streams as ≥2 assistant_delta events', async () => {
  // The model writes its reply as a plain text block; text_delta fragments arrive over time.
  // Three fragments separated by >50ms each → three flushes through the coalescer.
  const fragments = ['Hello there — ', 'this is a multi-chunk ', 'streamed reply.'];
  const fullText = fragments.join('');
  const fakeStream = {
    async *[Symbol.asyncIterator]() {
      yield { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } };
      for (const text of fragments) {
        await sleep(60); // > the 50ms coalescer window → each fragment flushes separately
        yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } };
      }
      yield { type: 'content_block_stop', index: 0 };
    },
    finalMessage: async () => ({
      id: 'm', model: 'claude-sonnet-4-6', role: 'assistant',
      content: [{ type: 'text', text: fullText }],
      stop_reason: 'end_turn', stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    }),
    abort: () => {},
  };
  const client = { messages: { stream: () => fakeStream } };

  const session = claudeEngine.openSession({
    threadId: `stream.deltas.${Date.now()}`,
    systemPrompt: 'sys',
    _client: client as never,
  });
  session.enqueue({ type: 'user', message: { role: 'user', content: 'say hi' } });

  const deltas: string[] = [];
  let sawResult = false;
  for await (const ev of session.events() as AsyncGenerator<{ type: string; text?: string }>) {
    if (ev.type === 'assistant_delta' && ev.text) deltas.push(ev.text);
    if (ev.type === 'turn_result') { sawResult = true; break; }
  }
  session.dispose();

  assert.ok(sawResult, 'turn must complete with a turn_result');
  assert.ok(deltas.length >= 2, `expected ≥2 assistant_delta events, got ${deltas.length}: ${JSON.stringify(deltas)}`);
  assert.equal(deltas.join(''), fullText, 'concatenated deltas must equal the model\'s text reply exactly');
});

test('claude streaming: two text blocks separated by a tool_use block stream with a paragraph break', async () => {
  // Regression for the run-on-sentences bug (2026-05-31): when the model emits
  //   [text("On it…notifications.")]  [tool_use(read_inbox)]  [text("Good — 100 emails…")]
  // the engine used to yield both text blocks back-to-back with no separator, so the chat bubble
  // rendered "notifications.Good — …" concatenated. The fix yields '\n\n' when text_delta crosses
  // to a new content-block index — markdown then renders the two utterances as separate paragraphs.
  const first = 'On it — auditing your inbox now and setting up live notifications.';
  const second = 'Good — 100 personal/professional emails.';
  const fakeStream = {
    async *[Symbol.asyncIterator]() {
      yield { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } };
      await sleep(60);
      yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: first } };
      yield { type: 'content_block_stop', index: 0 };
      yield { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'tu_1', name: 'read_inbox', input: {} } };
      yield { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{}' } };
      yield { type: 'content_block_stop', index: 1 };
      yield { type: 'content_block_start', index: 2, content_block: { type: 'text', text: '' } };
      await sleep(60);
      yield { type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: second } };
      yield { type: 'content_block_stop', index: 2 };
    },
    finalMessage: async () => ({
      id: 'm', model: 'claude-sonnet-4-6', role: 'assistant',
      content: [
        { type: 'text', text: first },
        { type: 'tool_use', id: 'tu_1', name: 'read_inbox', input: {} },
        { type: 'text', text: second },
      ],
      stop_reason: 'end_turn', stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    }),
    abort: () => {},
  };
  const client = { messages: { stream: () => fakeStream } };
  const session = claudeEngine.openSession({ threadId: `stream.multiblock.${Date.now()}`, systemPrompt: 'sys', _client: client as never });
  session.enqueue({ type: 'user', message: { role: 'user', content: 'check inbox' } });

  const deltas: string[] = [];
  for await (const ev of session.events() as AsyncGenerator<{ type: string; text?: string }>) {
    if (ev.type === 'assistant_delta' && ev.text) deltas.push(ev.text);
    if (ev.type === 'turn_result') break;
  }
  session.dispose();

  const joined = deltas.join('');
  assert.ok(
    joined.includes(`${first}\n\n${second}`),
    `expected paragraph break between text blocks, got: ${JSON.stringify(joined)}`,
  );
});

test('claude streaming: turn_result carries streaming-smoothness telemetry (P0 instrumentation)', async () => {
  // REPLY-FEEL P0. With three fragments separated by 60ms each (above the 50ms coalescer window),
  // each fragment flushes separately → gaps recorded; charsPerSec derived from span+chars. Bounds
  // are deliberately loose (the harness clock can wobble) — the assertion is that the fields ARE
  // populated and within reasonable order-of-magnitude, not exact values.
  const fragments = ['First fragment — ', 'second fragment of the reply, ', 'and the third closing fragment.'];
  const fullText = fragments.join('');
  const fakeStream = {
    async *[Symbol.asyncIterator]() {
      yield { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } };
      for (const text of fragments) {
        await sleep(60);
        yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } };
      }
      yield { type: 'content_block_stop', index: 0 };
    },
    finalMessage: async () => ({
      id: 'm', model: 'claude-sonnet-4-6', role: 'assistant',
      content: [{ type: 'text', text: fullText }],
      stop_reason: 'end_turn', stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    }),
    abort: () => {},
  };
  const client = { messages: { stream: () => fakeStream } };
  const session = claudeEngine.openSession({ threadId: `stream.metrics.${Date.now()}`, systemPrompt: 'sys', _client: client as never });
  session.enqueue({ type: 'user', message: { role: 'user', content: 'reply' } });

  type TurnResult = { type: 'turn_result'; deltaGapP50Ms?: number; deltaGapP95Ms?: number; deltaGapP99Ms?: number; charsPerSec?: number };
  let result: TurnResult | undefined;
  for await (const ev of session.events() as AsyncGenerator<TurnResult>) {
    if (ev.type === 'turn_result') { result = ev; break; }
  }
  session.dispose();

  assert.ok(result, 'must reach turn_result');
  assert.ok(typeof result!.deltaGapP95Ms === 'number', 'deltaGapP95Ms must be reported');
  assert.ok(typeof result!.charsPerSec === 'number', 'charsPerSec must be reported');
  // 3 fragments at 60ms each → ~120ms span across 2 gaps; charsPerSec ~ (chars / span_ms × 1000).
  // Loose bounds tolerate harness jitter, but reject zero and obvious-wrong values.
  assert.ok(result!.deltaGapP95Ms! > 0, `deltaGapP95Ms must be > 0 for a paced source, got ${result!.deltaGapP95Ms}`);
  assert.ok(result!.deltaGapP95Ms! < 500, `deltaGapP95Ms unreasonable (>500ms): ${result!.deltaGapP95Ms}`);
  assert.ok(result!.charsPerSec! > 0, `charsPerSec must be > 0, got ${result!.charsPerSec}`);
});

test('claude streaming: a tool-only response (no text block) streams no deltas', async () => {
  // The model calls a tool with no text reply → no text_delta → no assistant_delta. send_message and
  // other tool calls flow through as tool_use events from the post-stream content walk; they don't
  // contribute to the streamed reply text (D-RFS-2: text IS the reply; tools route, they don't reply).
  const fakeStream = {
    async *[Symbol.asyncIterator]() {
      yield { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu_read', name: 'Read', input: {} } };
      await sleep(60);
      yield { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"file_path":"/x.txt"}' } };
      yield { type: 'content_block_stop', index: 0 };
    },
    finalMessage: async () => ({
      id: 'm', model: 'claude-sonnet-4-6', role: 'assistant',
      content: [{ type: 'tool_use', id: 'tu_read', name: 'Read', input: { file_path: '/x.txt' } }],
      stop_reason: 'end_turn', stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    }),
    abort: () => {},
  };
  const client = { messages: { stream: () => fakeStream } };
  const session = claudeEngine.openSession({ threadId: `stream.notool.${Date.now()}`, systemPrompt: 'sys', _client: client as never });
  session.enqueue({ type: 'user', message: { role: 'user', content: 'read it' } });

  let deltas = 0;
  for await (const ev of session.events() as AsyncGenerator<{ type: string }>) {
    if (ev.type === 'assistant_delta') deltas++;
    if (ev.type === 'turn_result') break;
  }
  session.dispose();
  assert.equal(deltas, 0, 'a tool-only turn (no text block) must not emit assistant_delta');
});

test('claude streaming: barge-in mid-stream aborts → turn_result.interrupt with a usable partial', async () => {
  // The model streams a first text fragment, then keeps generating. interrupt() (barge-in / cancel)
  // must abort() the in-flight stream and surface subtype:'interrupt' — with the partial text already
  // streamed preserved (so the chat bubble + TTS keep what was said).
  let aborted = false;
  let abortReject: ((e: unknown) => void) | null = null;
  const fakeStream = {
    abort: () => { aborted = true; if (abortReject) abortReject(new Error('aborted')); },
    async *[Symbol.asyncIterator]() {
      yield { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } };
      await sleep(60);
      yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Partial repl' } };
      // The model is still generating — block until barge-in aborts.
      await new Promise<void>((_resolve, reject) => { abortReject = reject; if (aborted) reject(new Error('aborted')); });
      yield { type: 'content_block_stop', index: 0 }; // never reached
    },
    finalMessage: async () => { throw new Error('aborted-before-final'); },
  };
  const client = { messages: { stream: () => fakeStream } };
  const session = claudeEngine.openSession({ threadId: `stream.bargein.${Date.now()}`, systemPrompt: 'sys', _client: client as never });
  session.enqueue({ type: 'user', message: { role: 'user', content: 'go' } });

  const deltas: string[] = [];
  let subtype: string | undefined;
  for await (const ev of session.events() as AsyncGenerator<{ type: string; text?: string; subtype?: string }>) {
    if (ev.type === 'assistant_delta' && ev.text) { deltas.push(ev.text); session.interrupt(); } // barge in on the first chunk
    if (ev.type === 'turn_result') { subtype = ev.subtype; break; }
  }
  session.dispose();

  assert.ok(deltas.length >= 1, 'the partial reply streamed before the barge-in must be preserved');
  assert.equal(deltas.join(''), 'Partial repl', 'the streamed partial must be exactly what arrived pre-interrupt');
  assert.equal(subtype, 'interrupt', 'a mid-stream barge-in must yield turn_result.interrupt');
});

// ─── ENGINE-ISO-PERIMETER: openai/codex parity ────────────────────────────────────────────────
// D-RFS-2 must be cross-engine — text streams smoothly on every provider; the shared streamReplyTurn
// driver is provider-agnostic; each engine's ReplyStreamSource is the one SDK seam. These tests
// pin openaiCompat's text-delta walk so a regression on openai/codex (both use makeOpenAICompatEngine)
// fails loudly. Gemini is intentionally non-streaming → uses the worker's assistant_text-accumulator
// fallback (Wave B), not the engine streaming path; no test here.

test('openai streaming: a text response streams as ≥2 assistant_delta events', async () => {
  // openaiCompat openaiReplyDeltas walks chunk.choices[0].delta.content (text), iso-perimeter with
  // claudeReplyDeltas walking content_block_delta.text_delta. Fragments separated by >50ms force
  // separate flushes through the coalescer.
  const fragments = ['Hello — ', 'this is a multi-chunk ', 'streamed reply.'];
  const fullText = fragments.join('');
  const fakeStream = {
    async *[Symbol.asyncIterator]() {
      for (const text of fragments) {
        await sleep(60);
        yield { choices: [{ delta: { content: text } }] };
      }
    },
    finalChatCompletion: async () => ({
      id: 'c', model: 'gpt-5', object: 'chat.completion', created: 0,
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: fullText, refusal: null } }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }),
    abort: () => {},
  };
  const client = { chat: { completions: { stream: () => fakeStream } } };

  const session = openaiEngine.openSession({
    threadId: `openai.stream.deltas.${Date.now()}`,
    systemPrompt: 'sys',
    _client: client as never,
  });
  session.enqueue({ type: 'user', message: { role: 'user', content: 'say hi' } });

  const deltas: string[] = [];
  let sawResult = false;
  for await (const ev of session.events() as AsyncGenerator<{ type: string; text?: string }>) {
    if (ev.type === 'assistant_delta' && ev.text) deltas.push(ev.text);
    if (ev.type === 'turn_result') { sawResult = true; break; }
  }
  session.dispose();

  assert.ok(sawResult, 'turn must complete with a turn_result');
  assert.ok(deltas.length >= 2, `expected ≥2 assistant_delta events, got ${deltas.length}: ${JSON.stringify(deltas)}`);
  assert.equal(deltas.join(''), fullText, 'concatenated deltas must equal the model\'s text reply exactly');
});

test('openai streaming: a tool-only response (no text content) streams no deltas', async () => {
  // Iso-perimeter with the claude variant — D-RFS-2: text IS the reply; tool calls route, they
  // don't reply. A response whose chunks carry ONLY tool_calls (no delta.content) must NOT stream.
  const fakeStream = {
    async *[Symbol.asyncIterator]() {
      await sleep(60);
      yield { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'Read', arguments: '{"file_path":"/x.txt"}' } }] } }] };
    },
    finalChatCompletion: async () => ({
      id: 'c', model: 'gpt-5', object: 'chat.completion', created: 0,
      choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, refusal: null, tool_calls: [{ id: 't1', type: 'function', function: { name: 'Read', arguments: '{"file_path":"/x.txt"}' } }] } }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }),
    abort: () => {},
  };
  const client = { chat: { completions: { stream: () => fakeStream } } };
  const session = openaiEngine.openSession({ threadId: `openai.stream.notool.${Date.now()}`, systemPrompt: 'sys', _client: client as never });
  session.enqueue({ type: 'user', message: { role: 'user', content: 'read it' } });

  let deltas = 0;
  for await (const ev of session.events() as AsyncGenerator<{ type: string }>) {
    if (ev.type === 'assistant_delta') deltas++;
    if (ev.type === 'turn_result') break;
  }
  session.dispose();
  assert.equal(deltas, 0, 'a tool-only turn (no text content) must not emit assistant_delta');
});

// ── Gemini streaming (D-RFS-2 parity, 2026-05-28) ───────────────────────────────────────────────
// Closes the parity gap caught by the deep-pass engine-iso scan: Gemini used `generateContent`
// (non-streaming) so the UI never saw assistant_delta on Gemini agents. Now uses
// `generateContentStream` + shared streamReplyTurn driver. Iso-perimeter with claude/openai.

test('gemini streaming: a text reply streams as ≥2 assistant_delta events', async () => {
  const fragments = ['Hi there — ', 'this gemini reply ', 'streams in chunks.'];
  const fullText = fragments.join('');
  const fakeClient = {
    models: {
      // Returns Promise<AsyncGenerator<GenerateContentResponse>> — exactly what the SDK does.
      generateContentStream: async (_params: unknown) => {
        async function* gen() {
          for (let i = 0; i < fragments.length; i++) {
            await sleep(60); // > 50ms coalescer window → each chunk flushes separately
            yield {
              responseId: i === 0 ? 'rsp-1' : undefined,
              text: fragments[i],
              candidates: [{ content: { parts: [{ text: fragments[i] }] }, finishReason: i === fragments.length - 1 ? 'STOP' : undefined }],
              functionCalls: [],
              usageMetadata: i === fragments.length - 1 ? { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 } : undefined,
            };
          }
        }
        return gen();
      },
    },
  };

  const session = geminiEngine.openSession({
    threadId: `gemini.stream.${Date.now()}`,
    systemPrompt: 'sys',
    apiKey: 'fake-key',
    _client: fakeClient as never,
  });
  session.enqueue({ type: 'user', message: { role: 'user', content: 'say hi' } });

  const deltas: string[] = [];
  let sawResult = false;
  for await (const ev of session.events() as AsyncGenerator<{ type: string; text?: string }>) {
    if (ev.type === 'assistant_delta' && ev.text) deltas.push(ev.text);
    if (ev.type === 'turn_result') { sawResult = true; break; }
  }
  session.dispose();

  assert.ok(sawResult, 'turn must complete with a turn_result');
  assert.ok(deltas.length >= 2, `expected ≥2 assistant_delta events, got ${deltas.length}: ${JSON.stringify(deltas)}`);
  assert.equal(deltas.join(''), fullText, 'concatenated deltas must equal the full reply text');
});

test('gemini streaming: a tool-only turn (no text) emits zero assistant_delta', async () => {
  // The model calls a function with no text. No chunk.text → no assistant_delta.
  const fakeClient = {
    models: {
      generateContentStream: async (_params: unknown) => {
        async function* gen() {
          yield {
            responseId: 'rsp-tool',
            text: undefined,
            candidates: [{
              content: { parts: [{ functionCall: { name: 'send_message', args: { to: 'x', message: 'y' } } }] },
              finishReason: 'STOP',
            }],
            functionCalls: [{ name: 'send_message', args: { to: 'x', message: 'y' } }],
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
          };
        }
        return gen();
      },
    },
  };

  const session = geminiEngine.openSession({
    threadId: `gemini.stream.notool.${Date.now()}`,
    systemPrompt: 'sys',
    apiKey: 'fake-key',
    _client: fakeClient as never,
  });
  session.enqueue({ type: 'user', message: { role: 'user', content: 'send the message' } });

  let deltas = 0;
  for await (const ev of session.events() as AsyncGenerator<{ type: string }>) {
    if (ev.type === 'assistant_delta') deltas++;
    if (ev.type === 'turn_result') break;
  }
  session.dispose();
  assert.equal(deltas, 0, 'a tool-only turn (no text) must not emit assistant_delta');
});
