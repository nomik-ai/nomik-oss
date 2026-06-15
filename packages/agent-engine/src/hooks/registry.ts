// HookRegistry — per-engine-session lifecycle hook dispatcher. Mirrors the Claude Agent SDK's
// fire-all-matching semantics with the standard chain/short-circuit rules per event type:
//
//   PreToolUse        chain transformedInput through hooks; STOP at first deny.
//   PostToolUse       chain transformedResult through hooks; no deny semantics.
//   UserPromptSubmit  any hook returning block:true STOPS the prompt; injectedContext concatenates.
//   SessionStart/End/Stop  side-effect only; outputs ignored.
//   SubagentStart/Stop     side-effect only; outputs ignored.

import { sentry } from '../observability/trace';
import type {
  HookCallback,
  HookCtx,
  HookEvent,
  HookInputs,
  HookMatcher,
  HookOutputs,
  PostToolUseInput,
  PostToolUseOutput,
  PreToolUseInput,
  PreToolUseOutput,
  UserPromptSubmitInput,
  UserPromptSubmitOutput,
} from './types';

type AnyMatcher = HookMatcher<HookEvent>;

export class HookRegistry {
  private readonly hooks: Partial<Record<HookEvent, AnyMatcher[]>> = {};

  register<E extends HookEvent>(event: E, hook: HookMatcher<E>): void {
    (this.hooks[event] ??= []).push(hook as AnyMatcher);
  }

  /** Bulk-register helper. Pairs of (event, hook) — typed loosely via the generic at the call site. */
  registerAll(entries: Array<{ event: HookEvent; hook: HookMatcher<HookEvent> }>): void {
    for (const e of entries) (this.hooks[e.event] ??= []).push(e.hook);
  }

  count(event?: HookEvent): number {
    if (event) return this.hooks[event]?.length ?? 0;
    return Object.values(this.hooks).reduce((n, l) => n + (l?.length ?? 0), 0);
  }

  async fire<E extends HookEvent>(event: E, input: HookInputs[E], ctx: HookCtx): Promise<HookOutputs[E]> {
    const matchers = this.hooks[event] ?? [];

    switch (event) {
      case 'PreToolUse': {
        const baseInput = input as PreToolUseInput;
        let currentInput = baseInput.toolInput;
        for (const m of matchers) {
          if (!matchesToolName(m.matcher, baseInput.toolName)) continue;
          let out: PreToolUseOutput;
          try {
            out = (await (m.fn as HookCallback<'PreToolUse'>)(
              { toolName: baseInput.toolName, toolInput: currentInput },
              ctx,
            )) as PreToolUseOutput;
          } catch (err) {
            // D-HEAL-10: a thrown decision hook degrades to a no-op (allow, no transform), never a
            // turn crash. A broken policy/audit hook should reduce capability, not brick the agent.
            captureHookError(err, 'PreToolUse', ctx);
            continue;
          }
          if (out.permissionDecision === 'deny') return out as HookOutputs[E];
          if (out.transformedInput !== undefined) currentInput = out.transformedInput;
        }
        const transformed = currentInput === baseInput.toolInput ? {} : { transformedInput: currentInput };
        return transformed as HookOutputs[E];
      }

      case 'PostToolUse': {
        const baseInput = input as PostToolUseInput;
        let currentResult = baseInput.toolResult;
        for (const m of matchers) {
          if (!matchesToolName(m.matcher, baseInput.toolName)) continue;
          let out: PostToolUseOutput;
          try {
            out = (await (m.fn as HookCallback<'PostToolUse'>)(
              { toolName: baseInput.toolName, toolInput: baseInput.toolInput, toolResult: currentResult },
              ctx,
            )) as PostToolUseOutput;
          } catch (err) {
            captureHookError(err, 'PostToolUse', ctx); // D-HEAL-10: degrade to no transform
            continue;
          }
          if (out.transformedResult !== undefined) currentResult = out.transformedResult;
        }
        const transformed = currentResult === baseInput.toolResult ? {} : { transformedResult: currentResult };
        return transformed as HookOutputs[E];
      }

      case 'UserPromptSubmit': {
        const baseInput = input as UserPromptSubmitInput;
        let injected = '';
        for (const m of matchers) {
          let out: UserPromptSubmitOutput;
          try {
            out = (await (m.fn as HookCallback<'UserPromptSubmit'>)(baseInput, ctx)) as UserPromptSubmitOutput;
          } catch (err) {
            captureHookError(err, 'UserPromptSubmit', ctx); // D-HEAL-10: degrade to no block/inject
            continue;
          }
          if (out.block) return out as HookOutputs[E];
          if (out.injectedContext) injected += (injected ? '\n\n' : '') + out.injectedContext;
        }
        return (injected ? { injectedContext: injected } : {}) as HookOutputs[E];
      }

      default: {
        // Side-effect-only events: fire all, return {}. Errors in one hook don't stop the rest.
        await Promise.all(matchers.map(async (m) => {
          try {
            await (m.fn as HookCallback<HookEvent>)(input, ctx);
          } catch (err) {
            // Swallow — side-effect hooks (audit, telemetry) MUST NOT crash the turn loop.
            captureHookError(err, event, ctx);
          }
        }));
        return {} as HookOutputs[E];
      }
    }
  }
}

/** Report a hook failure to Sentry without throwing. Fingerprinted per event so a single broken
 *  hook groups into one issue rather than shattering across turns. */
function captureHookError(err: unknown, event: HookEvent, ctx: HookCtx): void {
  try {
    sentry()?.captureException(err, {
      tags: { layer: 'hook', event, agent: ctx.agentId, thread: ctx.threadId },
      fingerprint: ['hook-error', event],
    });
  } catch { /* */ }
}

function matchesToolName(matcher: string | RegExp | undefined, toolName: string): boolean {
  if (matcher === undefined) return true;
  if (typeof matcher === 'string') return matcher === toolName;
  return matcher.test(toolName);
}
