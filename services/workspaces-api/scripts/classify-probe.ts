/* eslint-disable no-console */
// TEMP probe — run the production sender classifier over the cached real mailbox and print the
// operator's named cases + role distribution. Deterministic, offline. Delete after verification.
import os from 'node:os';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { buildSenderGraph } from '../src/modules/context/domain/SenderGraph';
import type { MessageMeta } from '../src/modules/context/domain/sweep';

const SNAP = path.join(os.homedir(), '.context-genesis', 'snapshot.json');
const raw = JSON.parse(readFileSync(SNAP, 'utf8'));
const owner: string = raw.owner || raw.account || 'gabriel.klein.fr@gmail.com';
const msgs: any[] = Array.isArray(raw) ? raw : raw.messages ?? [];
const metas: MessageMeta[] = msgs.map((m) => (m.headers && !m.payload ? m : m)); // snapshot stores MessageMeta already
const { senders } = buildSenderGraph(metas as MessageMeta[], owner);

const NAMES = ['hemant', 'benjamin tincq', 'mako', 'finance team', 'raphael berger', 'schneider alexine', 'cloudflare', 'chatgpt', 'mailchimp', 'stripe', 'qonto', 'urssaf'];
const hit = (s: any) => NAMES.some((x) => `${s.name} ${s.email}`.toLowerCase().includes(x));
console.log(`owner=${owner}  senders=${senders.length}`);
const dist: Record<string, number> = {};
for (const s of senders) dist[s.role] = (dist[s.role] || 0) + 1;
console.log('role dist:', JSON.stringify(dist));
const relDist: Record<string, number> = {};
for (const s of senders) relDist[s.relationRole] = (relDist[s.relationRole] || 0) + 1;
console.log('relationRole dist:', JSON.stringify(relDist));
console.log('--- named cases ---');
for (const s of senders.filter(hit).slice(0, 40)) {
  console.log(`${String(s.role).padEnd(13)} rel=${String(s.relationRole).padEnd(9)} sens=${String(s.sensitivity).padEnd(9)} bulk=${s.bulk ? 1 : 0} repl=${s.replied ? 1 : 0} dOut=${(s as any).directOut ?? '?'} | ${s.name} <${s.email}>`);
}
