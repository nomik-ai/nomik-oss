// Compute the engine + model strings the in-sandbox oraclePrep resolver will
// pick. Runtime-api needs the SAME pair to reconcile agent.agents.{engine,model}
// against the env-driven runtime (closes the seed-time placeholder drift —
// OracleSeeder.ts hardcodes `claude` / `claude-sonnet-4-6` regardless of
// which provider Nomik actually runs on).
//
// ⚠ Truth source: agent-runtime/agent-worker/src/engines/oraclePrep.ts
// `resolveOracleConfig()`. This file is a deliberate narrow mirror — keeps
// the precedence + defaults byte-equivalent for the engine + model slots only
// (apiKey / baseURL are sandbox-internal, runtime-api never needs them). If
// the worker-side resolver gains a new engine or shifts a default, mirror it
// here in the same commit — the symptom of drift is the exact bug this file
// was added to fix. Operator-facing env names NOMIK_ORACLE_* stay per D-ORC-7.

export type OracleEngineName = 'claude' | 'gemini' | 'openai' | 'codex';

export interface OracleRuntimeIdentity {
  engine: OracleEngineName;
  model: string;
}

const DEFAULT_MODEL_BY_ENGINE: Record<OracleEngineName, string> = {
  claude: 'claude-haiku-4-5-20251001',
  gemini: 'gemini-3.5-flash',
  openai: 'gpt-5.5',
  codex: 'gpt-5-codex',
};

export function resolveOracleRuntimeIdentity(env: NodeJS.ProcessEnv = process.env): OracleRuntimeIdentity {
  const engineRaw = (env.NOMIK_ORACLE_ENGINE || 'claude').toLowerCase();
  const engine = (['claude', 'gemini', 'openai', 'codex'] as const).find((e) => e === engineRaw) ?? 'claude';

  // claude lane keeps the PROVIDER (anthropic | deepseek) sub-selector so flipping
  // DeepSeek↔Anthropic stays a single .env edit. Other engines key directly off
  // NOMIK_ORACLE_{ENGINE}_MODEL.
  const providerKey = engine === 'claude'
    ? (env.NOMIK_ORACLE_PROVIDER || 'anthropic').toUpperCase()
    : engine.toUpperCase();

  const model =
    env[`NOMIK_ORACLE_${providerKey}_MODEL`] ||
    env.ORACLE_MODEL_DEFAULT ||
    DEFAULT_MODEL_BY_ENGINE[engine];

  return { engine, model };
}
