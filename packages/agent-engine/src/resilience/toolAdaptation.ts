// Engine-blind tool-failure adaptation — D-HEAL-9, AGENT-RESILIENCE-AND-SELF-HEALING.md §5 (P3).
//
// "Know it failed → try something else." When a tool keeps failing (or the model keeps making the
// SAME call), we inject a nudge that carries the CONCRETE external signal — the real error text + the
// failure/repeat count — into the tool_result the model reads next. This is grounded recovery, NOT a
// free-form "reconsider" prompt: principle 9 (Huang/Kamoi/Reflexion) shows intrinsic reflection
// without new information degrades accuracy, so the nudge must be anchored in the actual failure.
//
// One tracker per session (engine closure). The nudge is appended to the tool_result content so it
// rides the normal tool-pairing (survives the history guard) — no extra message, no shape change.

const FAIL_THRESHOLD = 3;   // consecutive identical failures before the "stop retrying" nudge
// Identical calls (even succeeding) before the "you may be looping" nudge. Set above any natural
// fail→recover→fail pattern (the FAIL nudge already covers repeated failures at 3) so this fires only
// on genuinely pointless repetition, not on a tool that intermittently recovers.
const REPEAT_THRESHOLD = 6;

function stableKey(v: unknown): string {
  const seen = new WeakSet<object>();
  const norm = (x: unknown): unknown => {
    if (x && typeof x === 'object') {
      if (seen.has(x as object)) return null;
      seen.add(x as object);
      if (Array.isArray(x)) return x.map(norm);
      return Object.keys(x as Record<string, unknown>)
        .sort()
        .reduce<Record<string, unknown>>((o, k) => { o[k] = norm((x as Record<string, unknown>)[k]); return o; }, {});
    }
    return x;
  };
  try { return JSON.stringify(norm(v)); } catch { return String(v); }
}

function truncate(s: string, n = 200): string {
  return s.length > n ? s.slice(0, n) + '…' : s;
}

export interface ToolObservation {
  /** Text to append to the tool_result the model reads, or null when no nudge is warranted. */
  readonly nudge: string | null;
  /** True when a loop was detected (same call repeated past the threshold) — for telemetry. */
  readonly loop: boolean;
}

export class ToolAdaptationTracker {
  private readonly consecutiveFails = new Map<string, number>();
  private readonly calls = new Map<string, number>();

  /** Record a tool result and decide whether to nudge. `input` is the tool's parsed input object. */
  observe(tool: string, input: unknown, isError: boolean, errorText: string): ToolObservation {
    const key = tool + '|' + stableKey(input);
    const calls = (this.calls.get(key) ?? 0) + 1;
    this.calls.set(key, calls);
    const fails = isError ? (this.consecutiveFails.get(key) ?? 0) + 1 : 0;
    this.consecutiveFails.set(key, fails);

    if (fails >= FAIL_THRESHOLD) {
      return {
        nudge:
          `\n\n⚠️ This call to \`${tool}\` has now failed ${fails} times with the same input. ` +
          `Error: ${truncate(errorText)}. Stop retrying it unchanged — use a different tool, change the ` +
          `input, or ask Nomik / the operator for help.`,
        loop: false,
      };
    }
    if (calls >= REPEAT_THRESHOLD) {
      return {
        nudge:
          `\n\n⚠️ You've called \`${tool}\` with the same input ${calls} times — you may be looping. ` +
          `Change your approach or move on.`,
        loop: true,
      };
    }
    return { nudge: null, loop: false };
  }
}

/** Append nudge text to a tool_result content that may be a string or a content-block array. */
export function appendNudge<T>(content: T, nudge: string): T {
  if (typeof content === 'string') return (content + nudge) as unknown as T;
  if (Array.isArray(content)) return [...content, { type: 'text', text: nudge }] as unknown as T;
  return content;
}
