// SSRF egress guard — runtime-api's own boundary (next-UX P4 frame 22 hardening / SECURITY-FIXES §4.4).
//
// An engine='external' agent's brain endpoint is SSRF-validated at BIND-time (workspaces-api
// modules/web/ssrf.ts). But the sandbox network is `Internal: false` (D-TNI-4 — outbound NAT is
// permitted for apt/npm/model APIs), so a hostname that was public at bind can DNS-rebind to a
// private/metadata address before the session is provisioned. runtime-api therefore RE-VALIDATES the
// resolved endpoint at session-create, before injecting EXTERNAL_AGENT_URL — closing the bind→provision
// TOCTOU window. (Per-turn in-sandbox re-pin is a larger follow-on; this is the host-side provision gate.)
//
// Deliberately a small per-service copy, NOT a cross-service import: the blocked-range table is the
// stable OWASP set and is mirrored verbatim from workspaces-api's guard. Unifying both into a shared
// `@nomik/platform` egress module is the documented §4.4 cleanup — a separate, platform-touching slice.

import { isIP } from 'node:net';
import { lookup as dnsLookup } from 'node:dns';

export class SsrfBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SsrfBlockedError';
  }
}

// IPv4 ranges to deny: private/reserved/loopback/link-local/CGNAT/metadata (mirrors workspaces-api).
const BLOCKED_V4: ReadonlyArray<readonly [string, number]> = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['224.0.0.0', 4], ['240.0.0.0', 4],
];

function ipToInt(ip: string): number {
  return ip.split('.').reduce((acc, oct) => (acc << 8) + Number(oct), 0) >>> 0;
}
function inCidr4(ip: string, net: string, bits: number): boolean {
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (ipToInt(ip) & mask) === (ipToInt(net) & mask);
}
function isBlockedV4(ip: string): boolean {
  return BLOCKED_V4.some(([net, bits]) => inCidr4(ip, net, bits));
}
// Expand a (possibly `::`-compressed) IPv6 address to its 8 hextets as numbers. Returns null
// if it isn't a parseable IPv6 literal. The leading hextet drives the range checks below.
function expandV6(ip: string): number[] | null {
  const x = ip.toLowerCase();
  const halves = x.split('::');
  if (halves.length > 2) return null;
  const parse = (s: string): number[] => (s ? s.split(':').filter((p) => p !== '') : []).map((p) => parseInt(p, 16));
  const head = parse(halves[0]);
  const tail = halves.length === 2 ? parse(halves[1]) : [];
  const fill = 8 - head.length - tail.length;
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return null;
  const out = [...head, ...new Array(Math.max(fill, 0)).fill(0), ...tail];
  return out.length === 8 && out.every((h) => Number.isInteger(h) && h >= 0 && h <= 0xffff) ? out : null;
}

function isBlockedV6(ip: string): boolean {
  const x = ip.toLowerCase();
  // IPv4-mapped (::ffff:a.b.c.d / ::ffff:hhhh:hhhh) — re-check the embedded v4 against the v4 blocklist.
  const mapped = x.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isBlockedV4(mapped[1]);
  const h = expandV6(x);
  if (!h) {
    // Unparseable — fail closed if it carries a known-bad textual prefix, else block to be safe.
    return true;
  }
  const [h0] = h;
  // :: unspecified, ::1 loopback.
  if (h.every((p) => p === 0)) return true;                 // ::
  if (h.slice(0, 7).every((p) => p === 0) && h[7] === 1) return true; // ::1
  // IPv4-mapped in numeric form ::ffff:w.x.y.z → h[5]===0xffff, h[6]/h[7] carry the v4.
  if (h.slice(0, 5).every((p) => p === 0) && h[5] === 0xffff) {
    const v4 = `${(h[6] >> 8) & 0xff}.${h[6] & 0xff}.${(h[7] >> 8) & 0xff}.${h[7] & 0xff}`;
    return isBlockedV4(v4);
  }
  // fc00::/7 ULA (top 7 bits = 1111110 → first byte fc or fd).
  if ((h0 >> 8) === 0xfc || (h0 >> 8) === 0xfd) return true;
  // fe80::/10 link-local AND fec0::/10 deprecated site-local: top 10 bits select fe8/9/a/b and fec/d/e/f.
  if ((h0 & 0xffc0) === 0xfe80) return true; // fe80::/10
  if ((h0 & 0xffc0) === 0xfec0) return true; // fec0::/10 (site-local, deprecated)
  return false;
}

/** True iff `ip` is a private/reserved/loopback/link-local/metadata address. Pure (no DNS). */
export function isBlockedIp(ip: string): boolean {
  return isIP(ip) === 6 ? isBlockedV6(ip) : isBlockedV4(ip);
}

function resolveAll(host: string): Promise<string[]> {
  return new Promise((resolve, reject) => {
    dnsLookup(host, { all: true }, (err, addrs) => {
      if (err) return reject(new SsrfBlockedError(`DNS resolution failed for ${host}`));
      resolve(addrs.map((a) => a.address));
    });
  });
}

/** Throw SsrfBlockedError unless `raw` is an http(s) URL whose host resolves ONLY to public
 *  addresses. The provision-time re-validation for an external agent's brain endpoint. */
export async function assertPublicUrl(raw: string): Promise<URL> {
  let u: URL;
  try { u = new URL(raw); } catch { throw new SsrfBlockedError(`Not a valid URL: ${raw}`); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new SsrfBlockedError(`Only http(s) URLs are allowed (got ${u.protocol})`);
  }
  if (isIP(u.hostname) && isBlockedIp(u.hostname)) {
    throw new SsrfBlockedError('Endpoint points at a private/internal address');
  }
  const addrs = await resolveAll(u.hostname);
  if (addrs.length === 0 || addrs.some((a) => isBlockedIp(a))) {
    throw new SsrfBlockedError('Endpoint resolves to a private/internal address');
  }
  return u;
}
