// Public exports for the hook layer. The engine imports from here:
//   import { HookRegistry, defaultHooks } from './hooks';
//   const hooks = new HookRegistry();
//   hooks.registerAll(defaultHooks(memDir));
//   // ...per-session custom hooks here (vault-read guard, tenant ALS bind, etc.)
//   const decision = await hooks.fire('PreToolUse', { toolName, toolInput }, ctx);

// Machinery (HookRegistry + types) moved to @nomik/agent-engine; builtin hooks stay host-side.
export { HookRegistry } from '@nomik/agent-engine';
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
} from '@nomik/agent-engine';
export {
  auditPostToolUse,
  pathGuardPreToolUse,
  bashSanityPreToolUse,
  defaultHooks,
} from './builtin';
