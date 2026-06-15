// Package-internal hooks barrel — the dispatch machinery (registry + types). The host-specific
// builtin hooks (defaultHooks: audit, path-guard, bash-sanity) stay in the worker and reach the
// engines via EngineHost.makeHooks.
export { HookRegistry } from './registry';
export type {
  HookEvent,
  HookCtx,
  HookCallback,
  HookMatcher,
  HookInputs,
  HookOutputs,
  PreToolUseInput,
  PreToolUseOutput,
  PostToolUseInput,
  PostToolUseOutput,
  UserPromptSubmitInput,
  UserPromptSubmitOutput,
  SessionLifecycleInput,
  SessionLifecycleOutput,
  SubagentInput,
  SubagentOutput,
} from './types';
