// robots.txt compliance — reputable AI fetchers (Claude-User, ChatGPT-User) honor robots.txt and
// identify themselves. We fetch + cache robots.txt per host (24h), evaluate our UA token, and refuse
// disallowed paths. See AGNOSTIC-WEB-TOOLS-SPEC.md §7.6. (Hosts are SSRF-validated by the caller
// before this runs.)
const TTL_MS = 24 * 60 * 60 * 1000;

interface Rules { disallow: string[]; allow: string[] }
const cache = new Map<string, { rules: Rules; at: number }>();

// Minimal robots parser: collect Allow/Disallow for the groups matching our UA token or `*`.
function parse(txt: string, uaToken: string): Rules {
  const lines = txt.split(/\r?\n/);
  const groups: Array<{ agents: string[]; allow: string[]; disallow: string[] }> = [];
  let cur: { agents: string[]; allow: string[]; disallow: string[] } | null = null;
  let lastWasAgent = false;
  for (const raw of lines) {
    const line = raw.replace(/#.*$/, '').trim();
    if (!line) continue;
    const idx = line.indexOf(':');
    if (idx < 0) continue;
    const field = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    if (field === 'user-agent') {
      if (!cur || !lastWasAgent) { cur = { agents: [], allow: [], disallow: [] }; groups.push(cur); }
      cur.agents.push(value.toLowerCase());
      lastWasAgent = true;
    } else if (cur && (field === 'disallow' || field === 'allow')) {
      lastWasAgent = false;
      if (field === 'disallow') cur.disallow.push(value);
      else cur.allow.push(value);
    } else {
      lastWasAgent = false;
    }
  }
  const ua = uaToken.toLowerCase();
  const matched = groups.filter((g) => g.agents.some((a) => a === '*' || ua.includes(a)));
  // Prefer the most specific (named UA) group; fall back to '*'.
  const named = matched.filter((g) => g.agents.some((a) => a !== '*'));
  const chosen = named.length ? named : matched;
  return {
    disallow: chosen.flatMap((g) => g.disallow).filter(Boolean),
    allow: chosen.flatMap((g) => g.allow).filter(Boolean),
  };
}

async function rulesFor(origin: string, userAgent: string): Promise<Rules> {
  const hit = cache.get(origin);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.rules;
  let rules: Rules = { disallow: [], allow: [] };
  try {
    const res = await fetch(`${origin}/robots.txt`, {
      headers: { 'user-agent': userAgent },
      signal: AbortSignal.timeout(8000),
    });
    if (res.ok) rules = parse(await res.text(), userAgent);
  } catch {
    // No robots.txt reachable → default allow (standard behavior).
  }
  cache.set(origin, { rules, at: Date.now() });
  return rules;
}

export function makeRobots(userAgent: string, botToken: string) {
  // `userAgent` is the full wire UA (browser-compatible) used to FETCH robots.txt; `botToken` is our
  // identifier (e.g. "nomikagent") that robots groups are MATCHED against — so a Mozilla-compatible
  // wire UA still honors rules written for our bot (or `*`).
  const uaToken = botToken.toLowerCase();
  return {
    async allowed(href: string): Promise<boolean> {
      let u: URL;
      try { u = new URL(href); } catch { return false; }
      const rules = await rulesFor(u.origin, uaToken);
      const path = u.pathname + u.search;
      const longest = (list: string[]): number =>
        list.filter((r) => r === '' ? false : path.startsWith(r)).reduce((m, r) => Math.max(m, r.length), -1);
      const dis = longest(rules.disallow);
      if (dis < 0) return true;            // no disallow matches
      const allow = longest(rules.allow);
      return allow >= dis;                 // a more-specific Allow wins
    },
  };
}
export type Robots = ReturnType<typeof makeRobots>;
