// Context Genesis — the SCORER (F0). Runs the REAL production classifier (SenderGraph.buildSenderGraph
// → classifySender) over the committed eval set and reports precision/recall/F1 + a confusion matrix +
// the exact misses. This is what turns every magic number into a closeable ticket: change a knob, run
// `pnpm genesis:score`, see the number move.
//
//   pnpm genesis:score                 # print the scorecard
//   pnpm genesis:score --gate          # also exit non-zero if accuracy drops below the locked baseline
//
// Real-inbox scoring (over ~/.context-genesis/snapshot.json + a labels file) is a follow-on; this
// committed slice is the deterministic floor that runs in CI.

import { buildSenderGraph } from '../src/modules/context/domain/SenderGraph';
import type { MessageMeta, SenderProfile } from '../src/modules/context/domain/sweep';
import { CASES, OWNER, type EvalCase } from '../test/fixtures/genesis-eval';

// Baselines locked from the current classifier (a regression drops below; a fix RAISES these, then
// bump the numbers here). Raised after P2's custom-domain-person override closed the kind gap
// (person-recall 0.56 → 1.00). Sensitivity is still 0.95 — the bank-noreply tier miss is open.
const BASELINE = { kind: 0.95, bucket: 0.95, sensitivity: 0.90, role: 0.90 };

const DAY = 86_400_000;
const NOW = 1_750_000_000_000; // fixed clock → deterministic priority/recency

function buildMetas(cases: readonly EvalCase[]): MessageMeta[] {
  const metas: MessageMeta[] = [];
  cases.forEach((c, i) => {
    const fromHeader = `${c.name} <${c.from}>`;
    const headers: Record<string, string> = { from: fromHeader, to: OWNER, subject: c.subject ?? '' };
    if (c.bulk) { headers['list-id'] = `<list-${i}.example>`; headers['list-unsubscribe'] = '<mailto:u@example>'; }
    metas.push({ id: `in-${i}`, threadId: `t-${i}`, internalDate: NOW - i * DAY, headers });
    if (c.replied) metas.push({ id: `out-${i}`, threadId: `t-${i}`, internalDate: NOW - i * DAY + 3_600_000,
      headers: { from: OWNER, to: fromHeader, subject: `Re: ${c.subject ?? ''}` } });
    if (c.youInvoiced) metas.push({ id: `inv-${i}`, threadId: `t-${i}`, internalDate: NOW - i * DAY + 7_200_000,
      headers: { from: OWNER, to: fromHeader, subject: 'Invoice #INV-1042 — €1,500 due' } }); // owner bills them → customer
  });
  return metas;
}

const kindOf = (role: SenderProfile['role']): 'person' | 'org' => (role === 'person' ? 'person' : 'org');
const pct = (n: number, d: number): string => `${d ? Math.round((100 * n) / d) : 0}%`;
const pad = (s: string | number, w: number): string => String(s).padStart(w);

function main(): void {
  const senders = buildSenderGraph(buildMetas(CASES), OWNER).senders;
  const byEmail = new Map<string, SenderProfile>();
  for (const s of senders) { byEmail.set(s.email.toLowerCase(), s); for (const e of s.emails) byEmail.set(e.toLowerCase(), s); }

  let kc = 0, bc = 0, sc = 0, rc = 0, scored = 0;
  const conf = { pp: 0, po: 0, op: 0, oo: 0 }; // truth→pred: person→person, person→org, org→person, org→org
  const kindMiss: string[] = [], bucketMiss: string[] = [], sensMiss: string[] = [], roleMiss: string[] = [];

  for (const c of CASES) {
    const s = byEmail.get(c.from.toLowerCase());
    if (!s) { kindMiss.push(`  ⚠ not produced: ${c.from} — keep-filter dropped it`); continue; }
    scored++;
    const pk = kindOf(s.role);
    if (pk === c.label.kind) kc++; else kindMiss.push(`  ✗ ${c.name} <${c.from}>  ${c.label.kind} → ${pk}${c.note ? `  [${c.note}]` : ''}`);
    if (c.label.kind === 'person') (pk === 'person' ? conf.pp++ : conf.po++);
    else (pk === 'person' ? conf.op++ : conf.oo++);
    if (s.bucket === c.label.bucket) bc++; else bucketMiss.push(`  ✗ ${c.name}  ${c.label.bucket} → ${s.bucket}`);
    if (s.sensitivity === c.label.sensitivity) sc++; else sensMiss.push(`  ✗ ${c.name}  ${c.label.sensitivity} → ${s.sensitivity}${c.note ? `  [${c.note}]` : ''}`);
    if (s.relationRole === c.label.role) rc++; else roleMiss.push(`  ✗ ${c.name}  ${c.label.role} → ${s.relationRole}${c.note ? `  [${c.note}]` : ''}`);
  }

  const prec = conf.pp / (conf.pp + conf.op || 1);
  const rec = conf.pp / (conf.pp + conf.po || 1);
  const f1 = (2 * prec * rec) / (prec + rec || 1);
  const acc = { kind: kc / (scored || 1), bucket: bc / (scored || 1), sensitivity: sc / (scored || 1), role: rc / (scored || 1) };

  const out: string[] = [];
  out.push('');
  out.push(`GENESIS CLASSIFIER SCORECARD  ·  ${scored} cases  ·  real classifySender()`);
  out.push('─'.repeat(64));
  out.push(`person-vs-org   accuracy ${pad(kc, 2)}/${scored}  ${pad(pct(kc, scored), 4)}`);
  out.push(`                person   precision ${prec.toFixed(2)}  recall ${rec.toFixed(2)}  f1 ${f1.toFixed(2)}`);
  out.push(`                confusion  person→person ${conf.pp}  person→org ${conf.po}  org→org ${conf.oo}  org→person ${conf.op}`);
  if (kindMiss.length) { out.push('  misses:'); out.push(...kindMiss); }
  out.push('');
  out.push(`bucket          accuracy ${pad(bc, 2)}/${scored}  ${pad(pct(bc, scored), 4)}`);
  if (bucketMiss.length) out.push(...bucketMiss);
  out.push('');
  out.push(`sensitivity     accuracy ${pad(sc, 2)}/${scored}  ${pad(pct(sc, scored), 4)}`);
  if (sensMiss.length) out.push(...sensMiss);
  out.push('');
  out.push(`relation role   accuracy ${pad(rc, 2)}/${scored}  ${pad(pct(rc, scored), 4)}   (personal · vendor · contact · bulk)`);
  if (roleMiss.length) out.push(...roleMiss);
  out.push('─'.repeat(64));
  if (conf.po) out.push(`→ ${conf.po} of ${conf.pp + conf.po} real people are mislabelled as orgs — the custom-domain-person gap (fix: P2).`);
  out.push('');
  console.log(out.join('\n'));

  if (process.argv.includes('--gate')) {
    const fails: string[] = [];
    for (const k of ['kind', 'bucket', 'sensitivity', 'role'] as const)
      if (acc[k] < BASELINE[k]) fails.push(`${k} accuracy ${(acc[k] * 100).toFixed(0)}% < baseline ${(BASELINE[k] * 100).toFixed(0)}%`);
    if (fails.length) { console.error(`✗ GATE FAILED — ${fails.join('; ')}`); process.exit(1); }
    console.log(`✓ gate: kind ${(acc.kind * 100).toFixed(0)}% · bucket ${(acc.bucket * 100).toFixed(0)}% · sensitivity ${(acc.sensitivity * 100).toFixed(0)}% · role ${(acc.role * 100).toFixed(0)}% (all ≥ baseline)`);
  }
}

main();
