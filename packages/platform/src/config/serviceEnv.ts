// Service env discriminator + fail-fast validation (D-PROV-1, D-PROV-2).
// docs/specs/PROVISIONING-LIFECYCLE.md.
//
// Problem this closes: "staging IS production", but security/behaviour today
// gates on NODE_ENV, and every service reads process.env with `|| localhost`
// fallbacks. A deployed tier missing a secret (e.g. PLATFORM_VAULT_KEY) or an
// inter-service URL doesn't fail the boot — it silently uses a dev fallback
// and dies on the first real request (or, worse, the vault dev-key fallback).
//
// This module gives one tier discriminator (APP_ENV) and a boot-time check
// that fails LOUDLY in a migrated deployed tier and WARNS (never throws) in a
// tier that hasn't been migrated yet — so rolling it out can't brick anything:
//   - dev                         → no checks
//   - APP_ENV unset (transition)  → WARN only (operator sees what to add)
//   - APP_ENV=staging|production  → FATAL (throws → deploy fails, never boots
//                                    against a half-config)
// The operator flips a tier to fatal by setting APP_ENV there, AFTER its
// secrets are in place — APP_ENV presence is the switch.

export type AppEnv = 'dev' | 'staging' | 'production';

export interface ServiceEnvVar {
  /** env var name, e.g. 'PLATFORM_VAULT_KEY' */
  name: string;
  /** must be present (non-empty) in staging/production */
  requiredInDeployed?: boolean;
  /** reject a value containing localhost/127.0.0.1 in staging/production —
   *  catches a leaked dev default that would break service discovery */
  noLocalhostInDeployed?: boolean;
}

export interface ServiceEnvSpec {
  service: string;
  vars: ServiceEnvVar[];
}

export interface ServiceEnvResult {
  appEnv: AppEnv;
  /** true when APP_ENV was explicitly set (vs derived from NODE_ENV) */
  explicit: boolean;
  /** every problem found — thrown only in an explicitly-migrated deployed tier */
  problems: string[];
}

const LOCALHOSTS = ['localhost', '127.0.0.1', '0.0.0.0', '::1'];

/**
 * Resolve the tier. APP_ENV is canonical; when unset we derive a non-fatal
 * guess from NODE_ENV so the transition window still gets useful WARN output.
 * Throws only on an explicitly-invalid APP_ENV value (a typo is a real bug).
 */
export function resolveAppEnv(
  env: NodeJS.ProcessEnv = process.env
): { appEnv: AppEnv; explicit: boolean } {
  const raw = (env.APP_ENV ?? '').trim().toLowerCase();
  if (raw === 'dev' || raw === 'development') return { appEnv: 'dev', explicit: true };
  if (raw === 'staging') return { appEnv: 'staging', explicit: true };
  if (raw === 'production' || raw === 'prod') return { appEnv: 'production', explicit: true };
  if (raw) {
    throw new Error(`APP_ENV must be one of dev|staging|production (got '${env.APP_ENV}')`);
  }
  const node = (env.NODE_ENV ?? '').trim().toLowerCase();
  return { appEnv: node === 'production' ? 'production' : 'dev', explicit: false };
}

function isLocalhost(value: string): boolean {
  return LOCALHOSTS.some((h) => value.includes(h));
}

/** Pure check — never throws (except invalid APP_ENV). Returns all problems. */
export function checkServiceEnv(
  spec: ServiceEnvSpec,
  env: NodeJS.ProcessEnv = process.env
): ServiceEnvResult {
  const { appEnv, explicit } = resolveAppEnv(env);
  const problems: string[] = [];
  if (appEnv !== 'dev') {
    for (const v of spec.vars) {
      const val = (env[v.name] ?? '').trim();
      if (v.requiredInDeployed && !val) {
        problems.push(`${v.name} is required in ${appEnv} (unset/empty)`);
        continue;
      }
      if (v.noLocalhostInDeployed && val && isLocalhost(val)) {
        problems.push(
          `${v.name} points at localhost in ${appEnv} ('${val}') — set the real ${appEnv} value`
        );
      }
    }
  }
  return { appEnv, explicit, problems };
}

/**
 * Boot-time gate. Fatal in an explicitly-migrated deployed tier; warn-only
 * during the transition (APP_ENV unset); no-op in dev. Call once at the top of
 * each service's server bootstrap.
 */
export function assertServiceEnv(
  spec: ServiceEnvSpec,
  opts: { env?: NodeJS.ProcessEnv; log?: (msg: string) => void } = {}
): ServiceEnvResult {
  const env = opts.env ?? process.env;
  const log = opts.log ?? ((m: string) => console.error(m));
  const result = checkServiceEnv(spec, env);
  if (result.problems.length === 0) return result;

  const header = `[service-env] ${spec.service} @ APP_ENV=${result.appEnv}`;
  const body = result.problems.map((p) => `  • ${p}`).join('\n');

  if (result.explicit) {
    throw new Error(`${header} — refusing to boot:\n${body}`);
  }
  log(`${header} (APP_ENV not set → WARN only; set APP_ENV to enforce):\n${body}`);
  return result;
}
