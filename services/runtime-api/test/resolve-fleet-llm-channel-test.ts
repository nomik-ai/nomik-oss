#!/usr/bin/env tsx
// Unit tests for the PER-AGENT fleet LLM-channel resolution (DeepSeek connector
// + per-agent provider switching). Pure function — no docker/vault/db.
//
// Run: pnpm exec tsx --test test/resolve-fleet-llm-channel-test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveFleetLlmChannel } from '../src/application/usecases/CreateSession/resolveFleetLlmChannel';

const NONE = { apiKey: '' };

test('claude lane — agent model is deepseek-* → DeepSeek, even when anthropic is also active', () => {
  const ch = resolveFleetLlmChannel({
    kind: 'specialist',
    anthropic: { apiKey: 'sk-ant' },
    deepseek: { apiKey: 'sk-ds', baseURL: 'https://api.deepseek.com/anthropic' },
    policyModel: 'deepseek-v4-flash', policyEngine: 'claude',
  });
  assert.equal(ch.apiKey, 'sk-ds');
  assert.equal(ch.baseURL, 'https://api.deepseek.com/anthropic');
  assert.equal(ch.engine, 'claude');
  assert.equal(ch.model, 'deepseek-v4-flash');
});

test('claude lane — agent model is claude-* → Anthropic, even when deepseek is also active (per-agent switch back)', () => {
  const ch = resolveFleetLlmChannel({
    kind: 'specialist',
    anthropic: { apiKey: 'sk-ant' },
    deepseek: { apiKey: 'sk-ds' },
    policyModel: 'claude-sonnet-4-6', policyEngine: 'claude',
  });
  assert.equal(ch.apiKey, 'sk-ant');
  assert.equal(ch.engine, 'claude');
  assert.equal(ch.model, 'claude-sonnet-4-6');
});

test('deepseek model WITHOUT stored baseURL → canonical compat URL', () => {
  const ch = resolveFleetLlmChannel({
    kind: 'specialist', anthropic: NONE, deepseek: { apiKey: 'sk-ds' },
    policyModel: 'deepseek-v4-flash', policyEngine: 'claude',
  });
  assert.equal(ch.baseURL, 'https://api.deepseek.com/anthropic');
  assert.equal(ch.model, 'deepseek-v4-flash');
});

test('workspace fallback — claude-model agent but only DeepSeek active → DeepSeek with a deepseek model', () => {
  // Preserves "connect DeepSeek → default fleet comes online" for agents that
  // never explicitly picked a provider (policy default = claude-sonnet).
  const ch = resolveFleetLlmChannel({
    kind: 'specialist', anthropic: NONE, deepseek: { apiKey: 'sk-ds' },
    policyModel: 'claude-sonnet-4-6', policyEngine: 'claude',
  });
  assert.equal(ch.apiKey, 'sk-ds');
  assert.equal(ch.engine, 'claude');
  assert.equal(ch.model, 'deepseek-v4-flash');
});

test('no deepseek binding → anthropic binding + ModelPolicy defaults stand', () => {
  const ch = resolveFleetLlmChannel({
    kind: 'specialist',
    anthropic: { apiKey: 'sk-ant', baseURL: 'https://custom.example/anthropic' },
    deepseek: NONE,
    policyModel: 'claude-haiku-4-5', policyEngine: 'claude',
  });
  assert.equal(ch.apiKey, 'sk-ant');
  assert.equal(ch.baseURL, 'https://custom.example/anthropic');
  assert.equal(ch.model, 'claude-haiku-4-5');
});

test('non-claude engine (gemini) passes through — never coerced to claude/deepseek even if deepseek active', () => {
  const ch = resolveFleetLlmChannel({
    kind: 'specialist',
    anthropic: NONE,
    deepseek: { apiKey: 'sk-ds', baseURL: 'https://api.deepseek.com/anthropic' },
    policyModel: 'gemini-2.5-flash', policyEngine: 'gemini',
  });
  assert.equal(ch.engine, 'gemini');
  assert.equal(ch.model, 'gemini-2.5-flash');
});

test('no bindings at all → empty creds + policy defaults (engine fails loud at call time)', () => {
  const ch = resolveFleetLlmChannel({
    kind: 'specialist', anthropic: NONE, deepseek: NONE,
    policyModel: 'claude-sonnet-4-6', policyEngine: 'claude',
  });
  assert.equal(ch.apiKey, '');
  assert.equal(ch.baseURL, '');
  assert.equal(ch.engine, 'claude');
  assert.equal(ch.model, 'claude-sonnet-4-6');
});

test('per-agent pin (openai-compat provider, e.g. Groq) → uses the pinned engine/key/baseURL/model', () => {
  const ch = resolveFleetLlmChannel({
    kind: 'specialist',
    anthropic: { apiKey: 'sk-ant' }, // present but the pin wins
    deepseek: NONE,
    policyModel: 'llama-3.3-70b-versatile', policyEngine: 'codex',
    pinned: { engine: 'codex', apiKey: 'gsk_groq', baseURL: 'https://api.groq.com/openai/v1', model: 'llama-3.3-70b-versatile' },
  });
  assert.equal(ch.apiKey, 'gsk_groq');
  assert.equal(ch.baseURL, 'https://api.groq.com/openai/v1');
  assert.equal(ch.engine, 'codex');
  assert.equal(ch.model, 'llama-3.3-70b-versatile');
});

test('per-agent pin falls back to ModelPolicy engine/model when the binding stored none', () => {
  const ch = resolveFleetLlmChannel({
    kind: 'specialist', anthropic: NONE, deepseek: NONE,
    policyModel: 'mistral-large-latest', policyEngine: 'codex',
    pinned: { apiKey: 'mk', baseURL: 'https://api.mistral.ai/v1' },
  });
  assert.equal(ch.apiKey, 'mk');
  assert.equal(ch.engine, 'codex');
  assert.equal(ch.model, 'mistral-large-latest');
});

test('per-agent pin with EMPTY key → ignored, falls through to claude-lane logic', () => {
  const ch = resolveFleetLlmChannel({
    kind: 'specialist',
    anthropic: { apiKey: 'sk-ant' }, deepseek: NONE,
    policyModel: 'claude-sonnet-4-6', policyEngine: 'claude',
    pinned: { engine: 'codex', apiKey: '', baseURL: 'https://api.groq.com/openai/v1' },
  });
  assert.equal(ch.apiKey, 'sk-ant');
  assert.equal(ch.engine, 'claude');
});

test('oracle ignores a per-agent pin (host NOMIK_ORACLE_* only)', () => {
  const ch = resolveFleetLlmChannel({
    kind: 'oracle', anthropic: NONE, deepseek: NONE,
    policyModel: 'claude-sonnet-4-6', policyEngine: 'claude',
    pinned: { engine: 'codex', apiKey: 'gsk_groq', baseURL: 'https://api.groq.com/openai/v1', model: 'x' },
  });
  assert.equal(ch.apiKey, '');
  assert.equal(ch.model, 'claude-sonnet-4-6');
});

test('oracle kind NEVER routes through a deepseek connector binding', () => {
  // Nomik ignores connectors entirely (reads NOMIK_ORACLE_* from host env).
  const ch = resolveFleetLlmChannel({
    kind: 'oracle',
    anthropic: NONE,
    deepseek: { apiKey: 'sk-ds', baseURL: 'https://api.deepseek.com/anthropic' },
    policyModel: 'claude-sonnet-4-6', policyEngine: 'claude',
  });
  assert.equal(ch.apiKey, '');
  assert.equal(ch.model, 'claude-sonnet-4-6');
});
