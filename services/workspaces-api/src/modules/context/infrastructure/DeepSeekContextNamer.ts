// 🟡 INFRASTRUCTURE — P3 self-naming over the shared DeepSeek client (structured tool-output). Names a
// discovered group from its members + kind; zod-validated with one retry. No key → null (caller keeps
// the deterministic labels — honest emptiness).

import type { Logger } from 'winston';
import { ContextNameSchema, CONTEXT_NAME_TOOL_SCHEMA, type ContextName } from '../domain/contextName';
import type { ContextNamer, NameInput } from '../application/ContextNamer';
import { deepseekToolCall, deepseekConfigFromEnv, type DeepSeekConfig } from './deepseek';

const SYSTEM = `You name a group of people and organizations that recur together in someone's inbox — a real project or relationship in their working life — AND describe who's involved. You are given the members, their organizations (by domain), and the topic words from their subjects. Work in WHATEVER LANGUAGE the members/subjects are in (French, English, …). Read each organization's ROLE from its domain or name — "avocats"/"law" = a lawyer, "régie"/"immobilier" = a property agency, a VC/"capital"/"ventures" = an investor, a bank, a "ministère"/"urssaf"/".gouv" = a public authority, a school. Then: (1) a short, SPECIFIC name for what this actually IS in the person's own words; (2) one specific sentence saying what it is AND who the key players are, each named with their role. Never use a raw domain, an email, a word fragment ("Invitation", "Gmt"), or a generic bucket ("Business"/"Personal"). Never invent a fact you can't see — if a role is unclear, say so. Answer ONLY by calling the record_context_name tool.`;

export class DeepSeekContextNamer implements ContextNamer {
  constructor(private readonly cfg: DeepSeekConfig, private readonly logger?: Logger) {}

  static fromEnv(logger?: Logger): DeepSeekContextNamer | null {
    const cfg = deepseekConfigFromEnv(1024); // room for the model's thinking + the name & who's-who sentence
    return cfg ? new DeepSeekContextNamer(cfg, logger) : null;
  }

  async name(input: NameInput): Promise<ContextName> {
    const people = (input.people ?? []).slice(0, 24)
      .map((p) => (p.org ? `${p.name} (${p.org})` : p.name)).join(', ')
      || input.members.slice(0, 24).join(', ');
    const user = [
      `kind: ${input.kind}`,
      `current label: ${input.currentLabel}`,
      input.orgs?.length ? `organizations: ${input.orgs.slice(0, 16).join(', ')}` : '',
      input.topics?.length ? `topic words: ${input.topics.slice(0, 8).join(', ')}` : '',
      `people (${(input.people ?? input.members).length}): ${people}`,
    ].filter(Boolean).join('\n');
    let lastErr: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const raw = await deepseekToolCall(this.cfg, { system: SYSTEM, toolName: 'record_context_name', toolSchema: CONTEXT_NAME_TOOL_SCHEMA, userContent: user });
        // COERCE before validating — a cheap model occasionally returns a too-long description or a
        // non-string field. Clamp + stringify (keep the name, drop nothing) instead of failing the whole
        // call; only a genuinely empty name falls through to the retry / deterministic label.
        return ContextNameSchema.parse(coerceName(raw));
      } catch (e) {
        lastErr = e;
        this.logger?.warn?.('context.name.retry', { attempt, error: (e as Error)?.message });
      }
    }
    throw new Error(`naming failed: ${(lastErr as Error)?.message ?? lastErr}`);
  }
}

/** Stringify + clamp the model's raw reply into the {name, description} the schema expects — so a long
 *  description or an array/object field is salvaged (clamped at a word boundary), not rejected. */
function coerceName(raw: unknown): { name: string; description: string } {
  const o = (raw ?? {}) as Record<string, unknown>;
  const str = (v: unknown): string => (Array.isArray(v) ? v.map(String).join(' ') : v == null ? '' : String(v)).trim();
  const clamp = (s: string, n: number): string => {
    if (s.length <= n) return s;
    const cut = s.slice(0, n - 1);
    const sp = cut.lastIndexOf(' ');
    return `${(sp > n * 0.6 ? cut.slice(0, sp) : cut).trim()}…`;
  };
  return { name: clamp(str(o.name), 64), description: clamp(str(o.description), 300) };
}
