// Context Genesis — DEEP tier (on-demand). Header metadata can't tell you who your
// accountant is or which companies are yours — that lives in BODY content. This reads the
// recent body of each top contact and the LLM reasons their relationship + organization,
// then aggregates: your companies, your advisors (accountant/lawyer), and the full
// relationship map. Expensive (1 body read + 1 LLM call per contact) → explicitly activated.

import { cachedThread } from '../../../poc/context-genesis/cache.mjs';
import { chat } from '../../../poc/context-genesis/llm.mjs';
import { parseAddr, splitAddrs } from '../../../poc/context-genesis/classify.mjs';
import { headersOf, readBody, pLimit, cleanText } from '../../../poc/context-genesis/gmail.mjs';

async function llmRelationship(name, domain, convo) {
  try {
    const prompt = 'You analyze a mailbox owner\'s contacts (emails are English or French). The evidence is full email '
      + 'THREADS: the SUBJECTS (what the matter is), the back-and-forth in BOTH directions, and IN THE LOOP (everyone '
      + 'else on the thread). From all of it, describe — in YOUR OWN WORDS, not a fixed menu — who this contact is to '
      + 'the owner. Reply ONLY JSON {"role":"<a short, specific relationship in your own words, e.g. \\"co-founder\\", '
      + '\\"wife\\", \\"lead investor at Lightspeed\\", \\"the kids\' school\\", \\"treating surgeon\\", \\"accountant\\">",'
      + '"org":"<their company/organization, or empty>","ownsThisCompany":<true ONLY if this is a company the OWNER '
      + 'personally founded or runs; a tool/bank/SaaS the owner merely uses is false>}. '
      + `Only facts present; empty/false if unknown. Contact: ${name} <${domain}>.\n${(convo || '').slice(0, 1800)}`;
    const o = JSON.parse(await chat(prompt, { json: true, timeout: 20000 }));
    return { role: cleanText(o.role, 70), org: cleanText(o.org, 70), ownsThisCompany: !!o.ownsThisCompany };
  } catch { return { role: null, org: null, ownsThisCompany: false }; }
}

// Read `perContact` recent emails from this sender (deeper than one) → more context for the
// LLM to pin the relationship + organization. More reads per contact = more accurate, slower.
async function enrichSender(gmail, s, perContact = 3) {
  // Read whole THREADS, not isolated messages. A thread carries the matter (subject), the full
  // back-and-forth in both directions, and everyone copied — so the relationship is judged from
  // the conversation and "who's in the loop", not from one stray email.
  let msgsRead = 0; const subjects = new Set(); const loop = new Map(); const parts = [];
  try {
    const list = await gmail.users.messages.list({ userId: 'me', q: `from:${s.email} OR to:${s.email}`, maxResults: perContact + 4 });
    const threadIds = [...new Set((list.data.messages || []).map((m) => m.threadId).filter(Boolean))].slice(0, perContact);
    for (const tid of threadIds) {
      const th = await cachedThread(gmail, tid);
      for (const m of (th.messages || [])) {
        const H = headersOf(m);
        if (H.subject) subjects.add(H.subject);
        for (const who of splitAddrs(`${H.from || ''},${H.to || ''},${H.cc || ''}`)) { if (who.email && who.email !== s.email && !loop.has(who.email)) loop.set(who.email, who.name || ''); }
        const fa = parseAddr(H.from || '');
        parts.push(`[${fa.name || fa.email}] ${readBody(m).slice(0, 650)}`); msgsRead++;
      }
    }
  } catch { /* skip body */ }
  const coParticipants = [...loop.entries()].map(([email, name]) => ({ email, name })).slice(0, 12);
  const convo = `SUBJECTS: ${[...subjects].slice(0, 6).join(' | ')}\nIN THE LOOP: ${coParticipants.map((p) => p.name || p.email).filter(Boolean).slice(0, 8).join(', ')}\n\n${parts.slice(0, 8).join('\n---\n')}`;
  return { email: s.email, name: s.name || s.email, domain: s.domain, msgsRead, coParticipants, ...(await llmRelationship(s.name || s.email, s.domain, convo)) };
}

// Deep-read the top-N meaningful contacts → relationships + aggregates.
export async function deepenContext({ gmail, senders, myName = '', topN = 24, perContact = 3, onProgress }) {
  // Prioritize MEANINGFUL human relationships (people you actually correspond with — your
  // accountant, lawyer, clients) over high-volume automation bots, so the deep read spends
  // its budget where the real entities are.
  const score = (s) => (s.replied ? 100 : 0) + (s.human ? 50 : 0) + Math.log2(1 + (s.inbound || 0) + (s.outbound || 0)) - (s.role === 'bulk' ? 100 : 0);
  const top = senders.filter((s) => !s.deadEnd && !s.noise && (s.name || '') !== myName)
    .sort((a, b) => score(b) - score(a)).slice(0, topN);
  const lim = pLimit(3); let done = 0;
  const enriched = [];
  await Promise.all(top.map((s) => lim(() => enrichSender(gmail, s, perContact).then((e) => { enriched.push(e); if (onProgress) onProgress(++done, top.length); }))));

  const ownCompanies = [...new Set(enriched.filter((e) => e.ownsThisCompany).map((e) => e.org || e.name).filter(Boolean))];
  const orgs = [...new Set(enriched.map((e) => e.org).filter(Boolean))];
  // Group by the EMERGENT role label the model wrote — no fixed taxonomy. Specific phrases
  // ("lead investor at Lightspeed") stay specific; the synthesis does any further consolidation.
  const byRel = {}; for (const e of enriched) { const k = (e.role || 'other').toLowerCase(); (byRel[k] ||= []).push({ name: e.name, org: e.org, role: e.role }); }
  return { scanned: enriched.length, ownCompanies, orgs, byRel, enriched };
}
