// Shared trust-proxy contract for every *-api service.
//
// Cloudflare → Tailscale Funnel / Cloudflare Tunnel → Traefik → service. By
// the time a request reaches Express, the TCP source IP is Traefik's bridge
// address (the Docker `coolify` network, in the 172.16.0.0/12 block). To get
// the real client IP, Express must trust the proxy chain — otherwise req.ip
// resolves to that bridge IP for every request, and per-IP rate limiters
// (auth:register, auth:login, …) bucket every user globally instead of
// per-client.
//
// We deliberately do NOT use `app.set('trust proxy', true)`: that accepts
// X-Forwarded-For from ANY caller, letting a forged header spoof req.ip and
// bypass per-IP limits. Explicit CIDRs only trust XFF from the loopback +
// the reverse-proxy subnet — which is exactly how our edge actually reaches us.
//
// SECURITY (AUDIT §6.2 follow-up): the old default trusted the WHOLE Docker
// supernet `172.16.0.0/12` (1M addresses). Every sandbox container that shares
// a Docker bridge in that range could therefore forge `X-Forwarded-For` and
// spoof `req.ip`, defeating the per-IP rate limiters (auth:register/login/…).
// A compromised sandbox should never be able to do that. We now trust ONLY the
// loopback + a SINGLE configurable reverse-proxy subnet, defaulting to the
// narrow `172.18.0.0/16` Traefik/edge network rather than the /12 supernet.
//
// Override per-env with `TRUSTED_PROXY_CIDR` — a comma-separated list of CIDRs
// (and/or the `loopback`/`linklocal`/`uniquelocal` Express aliases). Set it to
// the exact subnet your reverse proxy bridges from (e.g. the Coolify `coolify`
// network's CIDR, visible via `docker network inspect coolify`). Keep it as
// tight as possible — every address you trust here can spoof client IPs.
//
// See docs/deployment/AUDIT-2026-05-29.md §6.2.

import type { Application } from 'express';

// Narrow default: loopback + the conventional edge/reverse-proxy /16 (Traefik's
// default user-defined bridge). NOT the 172.16.0.0/12 supernet — that admitted
// every sandbox sharing any Docker bridge in the range. Override via env when
// the actual proxy subnet differs (see header).
const DEFAULT_TRUSTED_PROXIES: ReadonlyArray<string> = [
  'loopback',         // 127.0.0.0/8 + ::1/128 — Express alias
  '172.18.0.0/16',    // edge/reverse-proxy bridge (override via TRUSTED_PROXY_CIDR)
];

// Parse the env override: comma-separated CIDRs / Express aliases, trimmed,
// blanks dropped. Empty/unset → the narrow default above.
function resolveTrustedProxies(): string[] {
  const raw = process.env.TRUSTED_PROXY_CIDR;
  if (!raw) return [...DEFAULT_TRUSTED_PROXIES];
  const parsed = raw.split(',').map((s) => s.trim()).filter(Boolean);
  return parsed.length > 0 ? parsed : [...DEFAULT_TRUSTED_PROXIES];
}

// Exposed for tests/diagnostics — the effective trusted set (resolved once).
export const TRUSTED_PROXIES: ReadonlyArray<string> = resolveTrustedProxies();

export function mountTrustProxy(app: Application): void {
  app.set('trust proxy', [...TRUSTED_PROXIES]);
}
