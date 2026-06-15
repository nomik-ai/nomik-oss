// Layered, committed, per-env config — the non-secret half of service config.
// See docs/specs/CONFIG-SYSTEM.md for the rationale + the secret-vs-config split.
//
// The problem this closes: every service read `process.env.*` directly, with a
// `|| localhost` default at each call site, and the only committed record of the
// non-secret config (ports, peer URLs, hosts, CORS origins, timeouts, feature
// flags, model defaults) was the `.env.example` docs — which drift, are never
// loaded, and mix freely with real secrets in the git-ignored `.env`. Result:
// non-secret config is untracked and we "lose track" of it across deploys.
//
// The model:
//   • Non-secret config  → committed YAML, one file per env, deep-merged:
//       config/default.yaml      (shared base — always loaded)
//       config/<APP_ENV>.yaml    (dev|staging|production override — optional)
//       config/local.yaml        (per-developer override — git-ignored, optional)
//   • Secrets            → stay in `.env` (git-ignored), referenced from the YAML
//       by name via `${VAR}` / `${VAR:-default}`. The placeholder NAME is the
//       committed inventory; the VALUE never enters git.
//   • One zod schema per service validates the merged+interpolated result at
//       boot and FAILS FAST (naming the offending path) — same ethos as
//       poolConfig.ts and serviceEnv.ts.
//
// APP_ENV (resolveAppEnv) is the single env selector, reused from serviceEnv.ts.

import * as fs from 'fs';
import * as path from 'path';
import { parse as parseYaml } from 'yaml';
import type { z } from 'zod';
import { resolveAppEnv, type AppEnv } from './serviceEnv';

// The committed env-layer filename per tier. Full names (the operator-facing
// convention: development.yaml / staging.yaml / production.yaml); the short
// canonical AppEnv name (dev.yaml / prod.yaml) is accepted as a fallback alias.
const ENV_LAYER_CANDIDATES: Record<AppEnv, string[]> = {
  dev: ['development', 'dev'],
  staging: ['staging'],
  production: ['production', 'prod'],
};

// ── plain-object deep merge (override wins; arrays REPLACE, not concat) ───────
// Arrays replace because config arrays are whole values (a CORS origin list, a
// peer set) — an env that sets `cors.origins` means exactly that list, never a
// silent append onto the base.
type Plain = Record<string, unknown>;
const isPlainObject = (v: unknown): v is Plain =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

export function deepMerge<T extends Plain>(base: T, override: Plain): T {
  const out: Plain = { ...base };
  for (const [k, ov] of Object.entries(override)) {
    if (ov === undefined) continue;
    const bv = out[k];
    out[k] = isPlainObject(bv) && isPlainObject(ov) ? deepMerge(bv, ov) : ov;
  }
  return out as T;
}

// ── ${VAR} / ${VAR:-default} interpolation from the environment ──────────────
// Rules:
//   • `${VAR}`            → env value; if unset and the string is EXACTLY the
//                           token, the value becomes `undefined` (key dropped →
//                           zod reports a clean "required" error for the path,
//                           and optional fields simply stay unset). If unset and
//                           the token is embedded in a larger string → "".
//   • `${VAR:-default}`   → env value, or `default` (literal) when unset/empty.
// Only `string` leaves are scanned; numbers/booleans/arrays of scalars recurse.
const TOKEN = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;

function interpolateString(s: string, env: NodeJS.ProcessEnv): string | undefined {
  // Whole-value single token with no default and an unset var → undefined.
  const whole = s.match(/^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/);
  if (whole) {
    const v = env[whole[1]];
    return v === undefined || v === '' ? undefined : v;
  }
  return s.replace(TOKEN, (_m, name: string, def?: string) => {
    const v = env[name];
    if (v !== undefined && v !== '') return v;
    return def ?? '';
  });
}

export function interpolate(value: unknown, env: NodeJS.ProcessEnv): unknown {
  if (typeof value === 'string') return interpolateString(value, env);
  if (Array.isArray(value)) {
    return value.map((v) => interpolate(v, env)).filter((v) => v !== undefined);
  }
  if (isPlainObject(value)) {
    const out: Plain = {};
    for (const [k, v] of Object.entries(value)) {
      const iv = interpolate(v, env);
      if (iv !== undefined) out[k] = iv; // drop keys whose ${VAR} resolved empty
    }
    return out;
  }
  return value;
}

// ── config-dir resolution (robust across `tsx src/` dev and `dist/` prod) ─────
// Ascends from `startDir` (pass the calling module's __dirname) until it finds a
// `config/` folder containing `default.yaml`. Works whether the compiled code
// lives in `src/config/` (dev) or `dist/config/` (prod) because the YAML files
// are committed at the SERVICE ROOT (`<svc>/config/`), a sibling of both.
// maxUp=4 is enough for the real layouts (src/config -> src -> <svc>, and
// dist/config -> dist -> <svc>) while refusing to climb out of the service to a
// repo-level config/ (which would be a wrong-service false match).
export function findConfigDir(startDir: string, maxUp = 4): string {
  let dir = startDir;
  for (let i = 0; i <= maxUp; i++) {
    const child = path.join(dir, 'config', 'default.yaml');
    if (fs.existsSync(child)) return path.join(dir, 'config');
    if (path.basename(dir) === 'config' && fs.existsSync(path.join(dir, 'default.yaml'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(
    `[config] no config/default.yaml found ascending from ${startDir} (looked up ${maxUp} levels)`
  );
}

function readYamlIfPresent(file: string): Plain {
  if (!fs.existsSync(file)) return {};
  const raw = fs.readFileSync(file, 'utf8');
  const parsed = parseYaml(raw);
  if (parsed == null) return {}; // empty file
  if (!isPlainObject(parsed)) {
    throw new Error(`[config] ${file} must be a YAML mapping at the top level (got ${typeof parsed})`);
  }
  return parsed;
}

export interface LoadServiceConfigOptions<S extends z.ZodTypeAny> {
  /** Service name, used only in error messages. */
  service: string;
  /** Absolute path to the `config/` dir (use `findConfigDir(__dirname)`). */
  configDir: string;
  /** The service's zod schema. The merged+interpolated YAML is parsed through it. */
  schema: S;
  /** Override env (tests). Defaults to process.env. */
  env?: NodeJS.ProcessEnv;
}

const cache = new Map<string, unknown>();

/**
 * Load + validate a service's config. Reads default.yaml, the APP_ENV layer, and
 * local.yaml (if present), deep-merges them, interpolates `${VAR}` from env, and
 * validates through the schema. Throws at boot — naming the offending path — on
 * any validation failure, so a mis-set config can never reach the first request.
 *
 * Cached per service when run against the real process.env.
 */
export function loadServiceConfig<S extends z.ZodTypeAny>(
  opts: LoadServiceConfigOptions<S>
): z.infer<S> {
  const env = opts.env ?? process.env;
  const useCache = env === process.env;
  if (useCache && cache.has(opts.service)) return cache.get(opts.service) as z.infer<S>;

  const { appEnv } = resolveAppEnv(env);

  const base = readYamlIfPresent(path.join(opts.configDir, 'default.yaml'));
  if (Object.keys(base).length === 0 && !fs.existsSync(path.join(opts.configDir, 'default.yaml'))) {
    throw new Error(`[config] ${opts.service}: ${path.join(opts.configDir, 'default.yaml')} is required`);
  }
  const envLayerFile = ENV_LAYER_CANDIDATES[appEnv]
    .map((n) => path.join(opts.configDir, `${n}.yaml`))
    .find((f) => fs.existsSync(f));
  const envLayer = envLayerFile ? readYamlIfPresent(envLayerFile) : {};
  const localLayer = readYamlIfPresent(path.join(opts.configDir, 'local.yaml'));

  const merged = deepMerge(deepMerge(base, envLayer), localLayer);
  const interpolated = interpolate(merged, env) as Plain;

  const parsed = opts.schema.safeParse(interpolated);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('; ');
    throw new Error(
      `[config] ${opts.service} @ APP_ENV=${appEnv} — invalid config (fix config/*.yaml or the ${'${VAR}'} env it references):\n  ${issues}`
    );
  }

  if (useCache) cache.set(opts.service, parsed.data);
  return parsed.data as z.infer<S>;
}

/** Test-only: drop the per-service cache. */
export function __resetConfigCache(): void {
  cache.clear();
}
