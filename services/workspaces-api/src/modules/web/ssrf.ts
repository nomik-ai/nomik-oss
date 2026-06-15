// SSRF protection — connect-time IP pinning (OWASP SSRF Cheat Sheet "DNS pinning"). Resolve-then-
// validate alone is a DNS-rebinding hole, so we ALSO re-validate the actual IP at TCP-connect time
// via an undici Agent whose connect.lookup vets every resolved address, and we follow redirects
// MANUALLY, re-validating each hop. The fetch runs in OUR network (reaches Postgres/NATS/metadata),
// so this is non-optional. See AGNOSTIC-WEB-TOOLS-SPEC.md §7.
import { Agent, fetch as undiciFetch } from 'undici';
import { isIP } from 'node:net';
import { lookup as dnsLookup } from 'node:dns';
import { WebError } from './types';

// IPv4 ranges to deny: any private/reserved/loopback/link-local/CGNAT/metadata target.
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
function isBlockedV6(ip: string): boolean {
  const x = ip.toLowerCase();
  // ::1 loopback, :: unspecified, ULA fc00::/7 (fc/fd), link-local fe80::/10, IPv4-mapped ::ffff:.
  return x === '::1' || x === '::' || x.startsWith('fc') || x.startsWith('fd')
    || x.startsWith('fe8') || x.startsWith('fe9') || x.startsWith('fea') || x.startsWith('feb')
    || x.startsWith('::ffff:');
}
export function isBlockedIp(ip: string): boolean {
  return isIP(ip) === 6 ? isBlockedV6(ip) : isBlockedV4(ip);
}

// ── Narrow guard: cloud-metadata + loopback ONLY (allows RFC1918) ───────────
// Unlike isBlockedIp (which denies ALL private ranges), this blocks only the
// addresses that have NO legitimate use as a user-supplied endpoint: cloud
// metadata (169.254.0.0/16 — incl. the 169.254.169.254 IMDS across AWS/GCP/Azure),
// loopback, and unspecified. RFC1918 (10/172.16/192.168) is ALLOWED so on-prem
// self-hosted LLM baseURLs keep working. Used by the editable-LLM-baseURL SSRF
// guard — block metadata-credential theft without breaking the self-hosted feature.
const METADATA_LOOPBACK_V4: ReadonlyArray<readonly [string, number]> = [
  ['0.0.0.0', 8], ['127.0.0.0', 8], ['169.254.0.0', 16],
];
export function isMetadataOrLoopbackIp(ip: string): boolean {
  if (isIP(ip) === 6) {
    const x = ip.toLowerCase();
    return x === '::1' || x === '::' || x.startsWith('fe8') || x.startsWith('fe9') || x.startsWith('fea') || x.startsWith('feb');
  }
  return METADATA_LOOPBACK_V4.some(([net, bits]) => inCidr4(ip, net, bits));
}

/** SSRF guard for an editable, user-supplied baseURL (e.g. self_hosted/custom_llm LLM
 *  providers). Rejects cloud-metadata + loopback targets (credential theft / localhost),
 *  but ALLOWS RFC1918 private addresses so legitimate on-prem endpoints work. A hostname
 *  that doesn't resolve from this service is allowed best-effort (it's unreachable for SSRF
 *  from here anyway, matching the validator's existing stance). Throws WebError on a blocked
 *  literal IP, a resolved-to-metadata hostname, or a non-http(s) scheme. */
export async function assertNotMetadataOrLoopback(raw: string): Promise<URL> {
  let u: URL;
  try { u = new URL(raw); } catch { throw new WebError('invalid_url', `Not a valid URL: ${raw}`); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new WebError('blocked_scheme', `Only http(s) URLs are allowed (got ${u.protocol})`);
  }
  if (isIP(u.hostname)) {
    if (isMetadataOrLoopbackIp(u.hostname)) {
      throw new WebError('blocked_ssrf', 'baseURL points at a cloud-metadata / loopback address');
    }
    return u; // literal public or RFC1918 IP — allowed (on-prem self-hosted)
  }
  let addrs: string[];
  try { addrs = await resolveAll(u.hostname); } catch { return u; } // unresolvable here ⇒ unreachable ⇒ allow
  if (addrs.some((a) => isMetadataOrLoopbackIp(a))) {
    throw new WebError('blocked_ssrf', 'baseURL hostname resolves to a cloud-metadata / loopback address');
  }
  return u;
}

function resolveAll(host: string): Promise<string[]> {
  return new Promise((resolve, reject) => {
    dnsLookup(host, { all: true }, (err, addrs) => {
      if (err) return reject(new WebError('dns_error', `DNS resolution failed for ${host}`));
      resolve(addrs.map((a) => a.address));
    });
  });
}

/** Validate scheme + that the hostname resolves ONLY to public addresses. First gate; the dispatcher
 *  below re-checks at connect time so a rebind between here and the socket open is still caught. */
export async function assertPublicUrl(raw: string): Promise<URL> {
  let u: URL;
  try { u = new URL(raw); } catch { throw new WebError('invalid_url', `Not a valid URL: ${raw}`); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new WebError('blocked_scheme', `Only http(s) URLs are allowed (got ${u.protocol})`);
  }
  if (isIP(u.hostname) && isBlockedIp(u.hostname)) {
    throw new WebError('blocked_ssrf', 'URL points at a private/internal address');
  }
  const addrs = await resolveAll(u.hostname);
  if (addrs.length === 0 || addrs.some((a) => isBlockedIp(a))) {
    throw new WebError('blocked_ssrf', 'Hostname resolves to a private/internal address');
  }
  return u;
}

// undici Agent whose connect.lookup re-validates the ACTUAL IP at TCP-connect time — defeats the
// TOCTOU/rebind window between assertPublicUrl() and socket open.
const ssrfAgent = new Agent({
  connect: {
    // Node/undici call this as net's custom lookup. We always resolve ALL addresses to validate
    // them, then answer in the shape the caller asked for: array when opts.all is set, else a single
    // (address, family). Any private/internal address fails the whole connect.
    lookup(hostname: string, opts: { all?: boolean } | undefined, cb: (err: Error | null, address?: any, family?: number) => void) {
      dnsLookup(hostname, { all: true }, (err, addrs) => {
        if (err) return cb(err);
        if (!addrs.length || addrs.some((a) => isBlockedIp(a.address))) {
          return cb(new WebError('blocked_ssrf', 'connect blocked (private IP)'));
        }
        if (opts && opts.all) return cb(null, addrs as unknown as string);
        cb(null, addrs[0].address, addrs[0].family);
      });
    },
  },
});

export interface SafeFetchResult {
  status: number;
  headers: Headers;
  arrayBuffer(): Promise<ArrayBuffer>;
  url: string;
}

/** SSRF-pinned fetch with manual, re-validated redirects and a byte cap. */
export async function safeFetch(
  url: string,
  opts: { maxBytes: number; timeoutMs: number; userAgent: string },
): Promise<SafeFetchResult> {
  let current = await assertPublicUrl(url);
  for (let hop = 0; hop < 5; hop++) {
    const res = await undiciFetch(current.href, {
      dispatcher: ssrfAgent,
      redirect: 'manual',
      headers: { 'user-agent': opts.userAgent, accept: 'text/html,application/xhtml+xml,application/pdf,*/*' },
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      // Re-validate every hop — a redirect must not pivot to an internal target.
      current = await assertPublicUrl(new URL(res.headers.get('location')!, current).href);
      continue;
    }
    const len = Number(res.headers.get('content-length') ?? '0');
    if (len > opts.maxBytes) throw new WebError('too_large', `Response exceeds ${opts.maxBytes} bytes`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength > opts.maxBytes) throw new WebError('too_large', `Response exceeds ${opts.maxBytes} bytes`);
    return {
      status: res.status,
      headers: res.headers as unknown as Headers,
      arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
      url: current.href,
    };
  }
  throw new WebError('too_many_redirects', 'Redirect limit exceeded');
}
