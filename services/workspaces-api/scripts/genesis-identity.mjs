// Context Genesis — OWNER identity extraction ("the model of you"). The classifier organizes
// senders; THIS reads facts about the mailbox owner: their digital footprint (banks · social ·
// SaaS · government) grouped from the senders they receive, plus job/employer/location/website
// reasoned by an LLM from their own SENT-mail signatures (multilingual). Read-only.

import { cachedFull } from '../../../poc/context-genesis/cache.mjs';
import { chat } from '../../../poc/context-genesis/llm.mjs';
import { readBody, cleanText } from '../../../poc/context-genesis/gmail.mjs';

// Social platforms — presence of their notification emails means the owner HAS that account.
const SOCIAL = {
  'linkedin.com': 'LinkedIn', 'facebookmail.com': 'Facebook', 'facebook.com': 'Facebook',
  'instagram.com': 'Instagram', 'x.com': 'X', 'twitter.com': 'X', 'github.com': 'GitHub',
  'tiktok.com': 'TikTok', 'youtube.com': 'YouTube', 'reddit.com': 'Reddit', 'medium.com': 'Medium',
  'discord.com': 'Discord', 'meetup.com': 'Meetup', 'strava.com': 'Strava', 'pinterest.com': 'Pinterest',
};
const socialOf = (domain) => { for (const [d, name] of Object.entries(SOCIAL)) if (domain === d || domain.endsWith('.' + d)) return name; return null; };


async function llmIdentity(name, signatures) {
  if (!signatures.length) return {};
  try {
    const prompt = `These are email signatures written by "${name}". Extract ONLY facts that actually appear, as JSON `
      + '{"job":"<role/title or \\"\\">","employer":"<company or \\"\\">","location":"<city/country or \\"\\">","website":"<url or \\"\\">","phone":"<phone or \\"\\">"}. '
      + `Any language. Do not invent. Signatures:\n${[...new Set(signatures)].slice(0, 5).join('\n---\n').slice(0, 2000)}`;
    const o = JSON.parse(await chat(prompt, { json: true, timeout: 20000 }));
    const clean = (v) => cleanText(v, 80);
    return { job: clean(o.job), employer: clean(o.employer), location: clean(o.location), website: clean(o.website), phone: clean(o.phone) };
  } catch { return {}; }
}

export async function extractIdentity({ gmail, senders, saas, myEmail, myName }) {
  // 1) digital footprint — the owner's accounts, grouped by what they receive (cheap, no LLM)
  const socialPlatforms = [...new Set(senders.map((s) => socialOf(s.domain)).filter(Boolean))];
  const banks = [...new Set(senders.filter((s) => s.badges?.companyType === 'bank').map((s) => s.name || s.domain))].slice(0, 8);
  const government = [...new Set(senders.filter((s) => s.badges?.companyType === 'gov').map((s) => s.name || s.domain))].slice(0, 6);
  const shopping = [...new Set(senders.filter((s) => s.badges?.companyType === 'ecommerce').map((s) => s.name || s.domain))].slice(0, 8);
  const tools = [...new Set((saas || []).map((s) => s.name || s.domain))].slice(0, 14);

  // 2) job/employer/location/website/phone — from the owner's own SENT-mail signatures (LLM)
  let bio = {};
  try {
    const list = await gmail.users.messages.list({ userId: 'me', q: 'from:me -in:chats', maxResults: 10 });
    const sigs = [];
    for (const m of (list.data.messages || [])) {
      const full = await cachedFull(gmail, m.id);
      const lines = readBody(full, { prefer: 'plain', keepLines: true }).split('\n').map((l) => l.trim()).filter(Boolean);
      const sig = lines.slice(-10).join('\n');
      if (sig.length > 12) sigs.push(sig);
    }
    bio = await llmIdentity(myName, sigs);
  } catch { /* footprint still returns */ }

  return { name: myName, email: myEmail, ...bio, socialPlatforms, banks, government, shopping, tools };
}
