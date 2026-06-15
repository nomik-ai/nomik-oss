// console.nomik.ai is permanently retired (console→workspace unification — see
// docs/specs/CONSOLE-WORKSPACE-UNIFICATION.md). The edge already 308-redirects
// console.nomik.ai/* → app.nomik.ai/*. This canonicalizes the dead host at the
// config boundary so a STALE `APP_URL` on a host can never embed console in a
// transactional-email link (password reset / verify) or an SSO return. It's
// defense-in-depth: the live env should still be corrected, but the app must
// never emit a retired host. Keyed by hostname so it's exact (no substring
// false-positives) and path/query are preserved.
export const RETIRED_HOST_SUCCESSORS: Readonly<Record<string, string>> = {
  'console.nomik.ai': 'app.nomik.ai',
};

export function canonicalizePublicUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    // Not an absolute URL (shouldn't happen for these config values) — leave it.
    return url;
  }
  const successor = RETIRED_HOST_SUCCESSORS[parsed.hostname.toLowerCase()];
  if (!successor) return url;
  parsed.hostname = successor;
  // Strip the trailing slash the parser adds to a bare origin, so origin in →
  // origin out (https://console.nomik.ai → https://app.nomik.ai). A real path
  // (e.g. /sso/error) is preserved untouched.
  return parsed.toString().replace(/\/+$/, '');
}
