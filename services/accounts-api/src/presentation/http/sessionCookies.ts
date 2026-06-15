// BFF (topology B2, docs/specs/SESSION-MANAGEMENT.md §6.0) — accounts-api is the
// token broker. These helpers set/clear the two httpOnly session cookies that
// carry the access JWT and the refresh token, so the browser never has to store
// a token in JS-readable storage. Cookie NAMES + the refresh path are owned by
// @nomik/platform so the readers (every service middleware + the WS upgrade)
// can't drift from this writer.

import type { CookieOptions, Response } from 'express';
import { ACCESS_COOKIE, REFRESH_COOKIE, REFRESH_COOKIE_PATH } from '@nomik/platform';
import { tokens, cookies } from '@config/environment';

// Parse a JWT-style duration ('30m' | '24h' | '7d' | '900s' | bare-seconds) to ms.
function durationMs(dur: string, fallbackMs: number): number {
  const m = /^(\d+)\s*([smhd])?$/.exec(dur.trim());
  if (!m) return fallbackMs;
  const n = Number(m[1]);
  switch (m[2]) {
    case 's': return n * 1_000;
    case 'm': return n * 60_000;
    case 'h': return n * 3_600_000;
    case 'd': return n * 86_400_000;
    default: return n * 1_000; // bare number = seconds (jsonwebtoken convention)
  }
}

// Cookie maxAge tracks the token TTLs (same env the JWT service reads). Exported
// so the controller can report an honest `expiresIn` instead of a hardcoded lie.
export const ACCESS_MAX_AGE_MS = durationMs(tokens.accessExpiry, 30 * 60_000);
const REFRESH_MAX_AGE_MS = durationMs(tokens.refreshExpiry, 24 * 3_600_000);

// Secure is off on localhost dev (http) and on in prod (https). SameSite=Lax lets
// the cookie ride same-site requests including the WS upgrade; cross-site prod
// deployments split across registrable domains would set sameSite=none + secure.
const SECURE = cookies.secure;
const SAME_SITE: CookieOptions['sameSite'] = cookies.sameSite;
// Host-only on localhost (shared across ports automatically); set to the shared
// parent domain (e.g. `.nomik.app`) in prod so every subdomain receives it.
const DOMAIN = cookies.domain;

function baseOptions(): CookieOptions {
  return { httpOnly: true, secure: SECURE, sameSite: SAME_SITE, domain: DOMAIN, path: '/' };
}

export function setSessionCookies(res: Response, accessToken: string, refreshToken: string): void {
  res.cookie(ACCESS_COOKIE, accessToken, { ...baseOptions(), maxAge: ACCESS_MAX_AGE_MS });
  res.cookie(REFRESH_COOKIE, refreshToken, {
    ...baseOptions(),
    path: REFRESH_COOKIE_PATH, // sent ONLY to /v1/auth/refresh, never to other services
    maxAge: REFRESH_MAX_AGE_MS,
  });
}

export function clearSessionCookies(res: Response): void {
  res.clearCookie(ACCESS_COOKIE, baseOptions());
  res.clearCookie(REFRESH_COOKIE, { ...baseOptions(), path: REFRESH_COOKIE_PATH });
}
