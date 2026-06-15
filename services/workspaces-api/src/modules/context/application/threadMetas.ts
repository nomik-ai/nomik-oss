// 🔵 APPLICATION LAYER — Context Genesis: group message metadata into per-thread participant sets.
//
// DiscoverContexts reads from/to/cc per thread to build the co-participation community graph, and
// list-id/list-unsubscribe on any message marks the thread bulk (a wide newsletter is not a community).
// One MessageMeta per message → one ThreadMeta per thread (merged participants). Pure.

import type { ThreadMeta } from './DiscoverContexts';
import type { MessageMeta } from '../domain/sweep';
import type { ThreadInput } from './ThreadIntent';
import { parseAddr } from '../domain/mail';

export function toThreadMetas(metas: MessageMeta[]): ThreadMeta[] {
  const byThread = new Map<string, { from: Set<string>; to: Set<string>; subjects: Set<string>; bulk: boolean; auto: boolean }>();
  for (const m of metas) {
    const tid = m.threadId || m.id;
    let t = byThread.get(tid);
    if (!t) { t = { from: new Set(), to: new Set(), subjects: new Set(), bulk: false, auto: false }; byThread.set(tid, t); }
    const h = m.headers || {};
    if (h.from) t.from.add(h.from);
    for (const k of ['to', 'cc']) if (h[k]) t.to.add(h[k]);
    if (h.subject) t.subjects.add(h.subject);
    if (h['list-id'] || h['list-unsubscribe']) t.bulk = true;
    // RFC-3834 / Precedence automation markers — forwarded so DiscoverContexts can drop auto-generated
    // threads (calendar invites, notifications) from the co-participation graph, wherever the data sets them.
    const as = (h['auto-submitted'] || '').toLowerCase();
    const prec = (h['precedence'] || '').toLowerCase();
    if ((as && as !== 'no') || prec === 'bulk' || prec === 'list' || prec === 'junk' || h['x-auto-response-suppress']) t.auto = true;
  }
  return [...byThread.entries()].map(([threadId, t]): ThreadMeta => ({
    threadId,
    headers: {
      from: [...t.from].join(', '),
      to: [...t.to].join(', '),
      ...(t.subjects.size ? { subject: [...t.subjects].join(' · ') } : {}),
      ...(t.bulk ? { 'list-id': 'bulk' } : {}),
      ...(t.auto ? { 'auto-submitted': 'auto-generated' } : {}),
    },
  }));
}

/** Group metadata into per-thread message lists (the structural ThreadInput the ranker reads) PLUS the
 *  message ids per thread (so the comprehension pass can body-read the distilled few). One pass, pure. */
export function threadsFromMetas(metas: readonly MessageMeta[]): { threads: ThreadInput[]; idsByThread: Map<string, string[]> } {
  const byThread = new Map<string, { messages: ThreadInput['messages']; ids: string[] }>();
  for (const m of metas) {
    const tid = m.threadId || m.id;
    const h = m.headers || {};
    const from = parseAddr(h.from || '');
    if (!from.email) continue;
    let t = byThread.get(tid);
    if (!t) { t = { messages: [], ids: [] }; byThread.set(tid, t); }
    t.messages.push({
      fromEmail: from.email, fromName: from.name, when: Number(m.internalDate || 0),
      subject: h.subject, snippet: m.snippet, bulk: !!(h['list-id'] || h['list-unsubscribe']),
      rfc822: h['message-id'], // RFC-822 Message-ID → the Gmail deep-link
    });
    t.ids.push(m.id);
  }
  const threads: ThreadInput[] = [];
  const idsByThread = new Map<string, string[]>();
  for (const [threadId, t] of byThread) { threads.push({ threadId, messages: t.messages }); idsByThread.set(threadId, t.ids); }
  return { threads, idsByThread };
}
