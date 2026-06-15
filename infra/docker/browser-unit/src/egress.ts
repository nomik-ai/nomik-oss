import dns from 'node:dns/promises';
import net from 'node:net';

// SSRF defense: IP ranges the browser may NEVER reach, regardless of allowlist.
// loopback, RFC1918, link-local (incl. cloud metadata 169.254.169.254), CGNAT, 0.0.0.0/8.
const BLOCKED_V4: ReadonlyArray<readonly [string, number]> = [
  ['127.0.0.0', 8],
  ['10.0.0.0', 8],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['169.254.0.0', 16],
  ['100.64.0.0', 10],
  ['0.0.0.0', 8],
];

function ipToInt(ip: string): number {
  return ip.split('.').reduce((a, o) => (a << 8) + Number(o), 0) >>> 0;
}

function inCidr(ip: string, base: string, bits: number): boolean {
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (ipToInt(ip) & mask) === (ipToInt(base) & mask);
}

export function isBlockedIp(ip: string): boolean {
  if (net.isIPv6(ip)) {
    const low = ip.toLowerCase();
    // ::1 loopback, fc00::/7 ULA (fc/fd), fe80::/10 link-local.
    return low === '::1' || low.startsWith('fc') || low.startsWith('fd')
      || low.startsWith('fe8') || low.startsWith('fe9') || low.startsWith('fea') || low.startsWith('feb');
  }
  return BLOCKED_V4.some(([b, bits]) => inCidr(ip, b, bits));
}

export interface EgressDecision {
  allow: boolean;
  ip?: string;
  reason?: string;
}

interface EgressAuditEntry extends EgressDecision {
  host: string;
  ips: string[] | null;
}

export interface EgressPolicyOptions {
  allowlist?: string[] | null;
  resolver?: Record<string, string> | null;
  testAllowIps?: string[];
}

// Per-task egress policy. OPEN until a credential loads, then LOCKED to an
// allowlist that NEVER reopens for the rest of the task (task-taint, D-LOCK-3).
// Every decision: (1) host allowlist (when locked) AND (2) resolve-then-pin the
// IP and reject blocked ranges — so DNS rebinding and metadata SSRF both fail.
export class EgressPolicy {
  private allowlist: string[] | null;
  locked: boolean;
  private readonly resolver: Record<string, string> | null;
  private readonly testAllowIps: string[];
  readonly audit: EgressAuditEntry[] = [];

  constructor({ allowlist = null, resolver = null, testAllowIps = [] }: EgressPolicyOptions = {}) {
    this.allowlist = allowlist;       // null => OPEN
    this.locked = Array.isArray(allowlist);
    this.resolver = resolver;         // optional host->ip map (test only)
    this.testAllowIps = testAllowIps; // test only: exempt a local backend
  }

  // Task-taint: once locked, the allowlist cannot be widened/reopened.
  lockToAllowlist(domains: string[]): void {
    if (this.locked) return; // already tainted — stays locked to the original set
    this.allowlist = domains.slice();
    this.locked = true;
  }

  hostAllowed(host: string): boolean {
    if (!this.locked || !this.allowlist) return true;
    return this.allowlist.some((d) => host === d || host.endsWith('.' + d));
  }

  async resolve(host: string): Promise<string[]> {
    if (this.resolver && this.resolver[host]) return [this.resolver[host]];
    if (net.isIP(host)) return [host];
    const recs = await dns.lookup(host, { all: true });
    return recs.map((r) => r.address);
  }

  async decide(host: string): Promise<EgressDecision> {
    let ips: string[];
    try {
      ips = await this.resolve(host);
    } catch {
      const denied = this._deny('dns-failed');
      this.audit.push({ host, ips: null, ...denied });
      return denied;
    }
    const blocked = ips.find((ip) => !this.testAllowIps.includes(ip) && isBlockedIp(ip));
    let res: EgressDecision;
    if (blocked) res = this._deny(`blocked-ip ${blocked} (SSRF/metadata/private)`);
    else if (!this.hostAllowed(host)) res = this._deny(`host not in allowlist: ${host}`);
    else res = { allow: true, ip: ips[0] };
    this.audit.push({ host, ips, ...res });
    return res;
  }

  private _deny(reason: string): EgressDecision {
    return { allow: false, reason };
  }
}
