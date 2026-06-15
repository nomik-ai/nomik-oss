// Shared session-cookie contract for the BFF (topology B2, docs/specs/SESSION-MANAGEMENT.md §6.0).
// accounts-api SETS these httpOnly cookies; every service's auth middleware and the
// runtime-api WebSocket upgrade READ the access cookie. The names + refresh path live
// here so the writer and readers can never drift.

/** Access JWT (RS256, ~30m) — the single token every service verifies. */
export const ACCESS_COOKIE = 'aw_at';
/** Opaque refresh token (~24h) — path-scoped so it's sent ONLY to the refresh endpoint. */
export const REFRESH_COOKIE = 'aw_rt';
/** Path the refresh cookie is scoped to — never sent to any other route/service. */
export const REFRESH_COOKIE_PATH = '/v1/auth/refresh';

// Minimal RFC 6265 cookie-header parser — no dependency. Returns the named cookie's
// value (URL-decoded), or undefined. Tolerates surrounding spaces and value-less pairs.
export function parseCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) {
      try {
        return decodeURIComponent(part.slice(eq + 1).trim());
      } catch {
        return part.slice(eq + 1).trim();
      }
    }
  }
  return undefined;
}
