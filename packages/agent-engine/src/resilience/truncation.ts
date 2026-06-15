// Engine-blind output-truncation policy — D-HEAL-4, AGENT-RESILIENCE-AND-SELF-HEALING.md §5 (P2).
//
// When a turn hits the output-token cap (Anthropic max_tokens / OpenAI finish_reason 'length' /
// Gemini MAX_TOKENS) the response is cut off. Two cases need DIFFERENT handling (Anthropic's
// documented guidance — don't conflate them, and don't expect the model to notice its own cutoff):
//
//   • truncated mid-TOOL-CALL → the tool-call args are incomplete. Re-issue the SAME turn with a
//     higher budget (escalate ×2, capped). If escalation is exhausted, hand it back to the loop so
//     the history guard synthesizes an is_error result and the model adapts (never leave an orphan).
//   • truncated mid-TEXT → inject one "continue" and stitch the two halves.
//
// Each engine computes `trailingToolCall` from its own message shape and calls decideTruncation();
// the POLICY here is shared (iso-perimeter). pause_turn (server-tool continuation) is a separate
// concern handled in-engine — it is NOT a truncation.

export const DEFAULT_MAX_OUTPUT = 16384; // D-HEAL-4: raised from 8192 to halve truncation on document work
export const MAX_OUTPUT_CAP = 32768;     // hard ceiling for on-demand escalation
export const MAX_TOKEN_ESCALATIONS = 2;  // 16384 → 32768 (then cap); bounded so a turn can't spiral cost
export const MAX_TEXT_CONTINUATIONS = 1; // one "continue" stitch for truncated prose

export interface TruncationState {
  escalations: number;    // tool-call budget escalations used this user-turn
  continuations: number;  // text continuations used this user-turn
  maxOutput: number;      // current per-call output cap (starts at DEFAULT_MAX_OUTPUT)
}

export type TruncationAction =
  | 'escalate'                 // discard the truncated response, retry the SAME turn at a higher cap
  | 'synthesize_and_continue'  // escalation exhausted: keep the assistant turn, let the guard answer the orphan, loop
  | 'continue_text'            // truncated prose: push partial text, inject one "continue", loop
  | 'accept';                  // truncation can't be recovered further → end the turn (subtype max_tokens)

export interface TruncationDecision {
  readonly action: TruncationAction;
  /** New per-call output cap when action === 'escalate'. */
  readonly maxOutput?: number;
}

export function freshTruncationState(): TruncationState {
  return { escalations: 0, continuations: 0, maxOutput: DEFAULT_MAX_OUTPUT };
}

/** Decide how to handle a turn that the provider truncated at the output cap. MUTATES `state`
 *  (increments the relevant counter / raises maxOutput) so the caller's next loop reflects it. */
export function decideTruncation(trailingToolCall: boolean, state: TruncationState): TruncationDecision {
  if (trailingToolCall) {
    if (state.escalations < MAX_TOKEN_ESCALATIONS) {
      state.escalations += 1;
      state.maxOutput = Math.min(state.maxOutput * 2, MAX_OUTPUT_CAP);
      return { action: 'escalate', maxOutput: state.maxOutput };
    }
    return { action: 'synthesize_and_continue' };
  }
  if (state.continuations < MAX_TEXT_CONTINUATIONS) {
    state.continuations += 1;
    return { action: 'continue_text' };
  }
  return { action: 'accept' };
}

/** The user-facing nudge appended when continuing truncated prose (carries the concrete external
 *  signal — principle 9: never a free-form "reconsider"). */
export const CONTINUE_TEXT_PROMPT =
  'Your previous reply was cut off by the output-token limit. Continue exactly where you left off — ' +
  'do not repeat what you already wrote.';
