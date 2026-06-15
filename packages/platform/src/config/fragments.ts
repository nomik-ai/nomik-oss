// Reusable zod fragments for service config schemas (see loadConfig.ts).
// These cover the shapes that repeat across services — DB connection target,
// Redis, Sentry, JWT policy — so each service composes rather than re-deriving.
// Pool TUNING (max/min/timeouts) stays in poolConfig.ts (env-driven ops knobs);
// these fragments own the connection TARGET + application policy.

import { z } from 'zod';

// ── primitives ───────────────────────────────────────────────────────────────

/** A TCP port. Accepts a number or a numeric string (YAML scalar / ${VAR}). */
export const zPort = z.coerce.number().int().min(1).max(65535);

/** Non-empty trimmed string. */
export const zNonEmpty = z.string().trim().min(1);

/** A URL-ish string (http(s)/redis/nats/postgres). Kept permissive: localhost,
 *  custom schemes, and `${VAR}`-sourced values must all pass. */
export const zUrl = z.string().trim().min(1);

/** Boolean from YAML (real bool), a numeric 1/0, OR a string ("true"/"1"). */
export const zBool = z.preprocess((v) => {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v === 1;
  if (typeof v === 'string') return v.trim().toLowerCase() === 'true' || v.trim() === '1';
  return v;
}, z.boolean());

/** A list of strings. Accepts a real YAML list OR a comma-separated string
 *  (so an interpolated `${ALLOWED_ORIGINS}` still works during migration). */
export const zStringArray = z.preprocess((v) => {
  if (Array.isArray(v)) return v;
  if (typeof v === 'string') return v.split(',').map((s) => s.trim()).filter(Boolean);
  return v;
}, z.array(z.string()));

// ── composable fragments ─────────────────────────────────────────────────────

/** Postgres connection TARGET. Either a full `url` (which embeds the password —
 *  source it from `${...}`) or discrete host/port/db/user + `${DB_PASSWORD}`.
 *  Tuning (pool size, timeouts) is NOT here — that's poolConfig.ts. */
export const databaseSchema = z
  .object({
    url: zUrl.optional(),
    host: z.string().trim().optional(),
    port: zPort.optional(),
    database: z.string().trim().optional(),
    user: z.string().trim().optional(),
    password: z.string().optional(),
    /** Optional cross-tenant superuser URL (background jobs without RLS ctx). */
    superuserUrl: zUrl.optional(),
  })
  .refine((d) => Boolean(d.url) || (d.host && d.database && d.user), {
    message: 'database needs either `url` or host+database+user',
  });

export const redisSchema = z.object({
  url: zUrl,
});

/** Sentry: dsn/auth are secrets (`${...}`); environment/org/project are config. */
export const sentrySchema = z.object({
  dsn: z.string().optional(),
  environment: z.string().trim().optional(),
  org: z.string().trim().optional(),
  project: z.string().trim().optional(),
});

/** JWT policy. Keys (public/private) are secrets sourced from `${...}`; issuer/
 *  audience/expiries are committed config. */
export const jwtSchema = z.object({
  issuer: zNonEmpty,
  audience: zNonEmpty,
  accessExpiry: zNonEmpty.default('30m'),
  refreshExpiry: zNonEmpty.default('24h'),
  publicKey: z.string().optional(),
  privateKey: z.string().optional(),
  jwksUrl: zUrl.optional(),
});

export type DatabaseConfig = z.infer<typeof databaseSchema>;
export type RedisConfig = z.infer<typeof redisSchema>;
export type SentryConfig = z.infer<typeof sentrySchema>;
export type JwtConfig = z.infer<typeof jwtSchema>;
