// Provenance gating — the structural anti-prompt-injection defense (Anthropic's centerpiece for
// web_fetch): a URL may only be fetched if it already appeared in TRUSTED context (a prior
// web_search result or an incoming user message), never one the model invented from fetched page
// content. Per-session (per-thread) allowlist. See docs/specs/AGNOSTIC-WEB-TOOLS-SPEC.md §5.3/§7.5.
const seen = new Map<string, Set<string>>(); // threadId → normalized URLs

function norm(u: string): string {
  try {
    const x = new URL(u);
    x.hash = '';
    return x.href.replace(/\/$/, '');
  } catch {
    return u;
  }
}

export function recordUrls(threadId: string, urls: string[]): void {
  const set = seen.get(threadId) ?? new Set<string>();
  for (const u of urls) if (u) set.add(norm(u));
  seen.set(threadId, set);
}

export function isProvenanced(threadId: string, url: string): boolean {
  return seen.get(threadId)?.has(norm(url)) ?? false;
}

/** Extract bare URLs from free text (incoming user messages) so the model can fetch what the user
 *  pasted without a search first. */
export function recordUrlsFromText(threadId: string, text: string): void {
  const urls = text.match(/https?:\/\/[^\s<>"')]+/g);
  if (urls?.length) recordUrls(threadId, urls);
}

export function dropThread(threadId: string): void {
  seen.delete(threadId);
}
