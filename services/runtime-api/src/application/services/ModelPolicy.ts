// 🟢 APPLICATION LAYER - WS3 step 3: ModelPolicy.
//
// The SINGLE model-resolution chokepoint per locked decision §218. Every
// container-creation path flows through ModelPolicy.resolve(); any future
// per-turn switch or /api/models/resolve endpoint calls the same function so
// resolution can't drift between session-create and runtime. (The Opus→Sonnet
// cost cap that used to live here was removed 2026-06-06 — no model ceiling.)
//
// Policy v2 (2026-06-06 — Opus ceiling removed fleet-wide; see CLAUDE.md):
//   - NO model ceiling. Any requested model (incl. Opus) passes through. Cost
//     caps (WS3 spend caps) bound spend instead of a hard model gate.
//   - Sonnet is the DEFAULT (not a ceiling) — used only when nothing is requested.
//   - Non-Claude engine models (gpt-5-codex, gemini-*) pass through untouched.
//   - Resolution order: request → persona → env → Sonnet default.

export const SONNET_DEFAULT = 'claude-sonnet-4-6';

export interface ModelPolicyInput {
  requestedModel?: string | null | undefined;
  requestedEngine?: string | null | undefined;
  persona?: Record<string, unknown> | undefined;
  envModel?: string | null | undefined;
}

export interface ModelPolicyResolution {
  model: string;
  engine: string;
}

export class ModelPolicy {
  static resolve(input: ModelPolicyInput): ModelPolicyResolution {
    const model =
      input.requestedModel ||
      (input.persona?.model as string | undefined) ||
      input.envModel ||
      SONNET_DEFAULT;

    const engine =
      input.requestedEngine ||
      (input.persona?.engine as string | undefined) ||
      'claude';

    return { model, engine };
  }

  // For a CLAUDE-side shim env (ANTHROPIC_MODEL — the interactive `claude` CLI
  // / back-compat). Non-Claude engines (codex/gemini/openai) still need a
  // valid Claude model name in this slot, so we fall back to the Sonnet default.
  static anthropicShimModel(resolvedModel: string): string {
    return /^claude/i.test(resolvedModel) ? resolvedModel : SONNET_DEFAULT;
  }
}
