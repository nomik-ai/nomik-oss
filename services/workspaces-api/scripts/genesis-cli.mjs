// Context Genesis — headless CLI. Runs the EXACT same pipeline as the web server (runSweep),
// but prints a readable report + an explicit GAPS section to the terminal, so the quality can be
// iterated without the browser. Reuses every module — no duplicate logic.
//
//   cd services/workspaces-api
//   node --experimental-sqlite --env-file=.env --env-file=../runtime-api/.env scripts/genesis-cli.mjs
//   flags:  --max 2000  --window 1y|90d|all  --workspace <id>  --bodies 60  --json  --quiet
//   GENESIS_LLM_LOCAL=1 forces the small local model for the cheap passes.

import { runSweep } from './genesis-engine.mjs';
import { DEPTH } from '../../../poc/context-genesis/depth.mjs';

const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : (process.argv.includes('--' + k) ? true : d); };
const WS = arg('workspace', process.env.GENESIS_WS || '41ffd4c0-abba-4f70-8fad-467cc8059449');
const MAX = Number(arg('max', DEPTH.maxMessages));
const WINDOW = arg('window', DEPTH.window);
const BODIES = Number(arg('bodies', DEPTH.bodies));
const JSON_OUT = !!arg('json', false);
const QUIET = !!arg('quiet', false);

const C = { dim: (s) => `\x1b[2m${s}\x1b[0m`, b: (s) => `\x1b[1m${s}\x1b[0m`, g: (s) => `\x1b[32m${s}\x1b[0m`, y: (s) => `\x1b[33m${s}\x1b[0m`, c: (s) => `\x1b[36m${s}\x1b[0m`, r: (s) => `\x1b[31m${s}\x1b[0m` };
const h = (t) => `\n${C.b(C.c('── ' + t + ' ───────────────────────────────'))}`;
const last = {};                       // last payload of each event type
const phaseLog = [];

async function main() {
  const t0 = Date.now();
  if (!QUIET) process.stderr.write(C.dim(`sweeping ${WS}  max=${MAX} window=${WINDOW} bodies=${BODIES}\n`));
  await runSweep({
    workspace: WS, max: MAX, window: WINDOW, bodyBudget: BODIES,
    onEvent: (e) => {
      last[e.type] = e;
      // live progress to stderr (so --json stdout stays clean)
      if (!QUIET) {
        const tag = { shape: 'shape', listing: 'list', snapshot: 'classify', done: 'headers', reading_bodies: 'bodies…', bodies: 'bodies', refining: 'embeddings…', refined: 'topics', persisted: 'persist', identity: 'identity', deepening: 'relationships…', relationships: 'relationships', scanning_docs: 'documents…', documents: 'documents', investigating: 'investigate…', investigation: 'investigation', synthesis: 'synthesis', complete: 'complete' }[e.type];
        if (tag && ['shape', 'done', 'bodies', 'refined', 'persisted', 'identity', 'relationships', 'documents', 'investigation', 'synthesis', 'complete'].includes(e.type)) { phaseLog.push(`${String((e.ms / 1000).toFixed(1)).padStart(6)}s  ${tag}`); process.stderr.write(C.dim(`  ${(e.ms / 1000).toFixed(1)}s ${tag}\n`)); }
        if (e.type === 'relationships_skipped' || e.type === 'investigation_skipped' || e.type === 'synthesis_skipped') process.stderr.write(C.r(`  ! ${e.type}: ${e.message}\n`));
      }
    },
  });

  if (JSON_OUT) { process.stdout.write(JSON.stringify({ profile: last.profile?.profile, companies: last.companies?.companies, groups: last.groups?.groups, investigation: { findings: last.investigation?.findings, facts: last.investigation?.facts }, relationships: last.relationships, documents: last.documents, identity: last.identity?.identity, ms: Date.now() - t0 }, null, 2) + '\n'); return; }

  const profile = last.profile?.profile;
  const co = last.companies || {};
  const grp = last.groups || {};
  const inv = last.investigation || {};
  const rel = last.relationships || {};
  const docs = last.documents || {};
  const id = last.identity?.identity || {};
  const snap = last.done || last.refined || {};

  // ── PROFILE — projected from the resolved graph + narrated (no reconcile layer) ──
  console.log(h('PROFILE  (read from the resolved graph · no reconcile)'));
  if (profile) {
    console.log(`  ${C.b(profile.headline || '—')}`);
    console.log(`  character:  ${C.y(profile.character || '—')}   ${C.dim(`(${profile.counts?.entities} entities · ${profile.counts?.edges} edges · ${profile.counts?.openEdges} current)`)}`);
    console.log(`  companies:  ${profile.ownCompanies?.length ? C.g(profile.ownCompanies.join(' · ')) : C.r('— none —')}`);
    console.log(`  banks:      ${[...(profile.banks?.personal || []).map((b) => b + ' (personal)'), ...(profile.banks?.business || []).map((b) => b + ' (business)')].join(' · ') || '—'}`);
    console.log(`  home:       ${[profile.home?.current, profile.home?.moving && 'moving ' + profile.home.moving, profile.home?.selling && 'selling ' + profile.home.selling].filter(Boolean).join(' · ') || '—'}`);
    if (profile.lifeEvents?.length) console.log(`  right now:  ${profile.lifeEvents.join(' · ')}`);
    if (profile.keyPeople?.length) console.log(`  people:     ${profile.keyPeople.map((p) => `${p.name} (${p.role})`).join(' · ')}`);
  } else console.log(C.r('  — no profile —'));

  // ── NEEDS ATTENTION — open loops (the thread-intent payoff: waiting-on-you / issues / blocked) ──
  if (profile?.openLoops?.length) {
    console.log(h(`NEEDS ATTENTION  (${profile.openLoops.length} open loops · ranked)`));
    for (const o of profile.openLoops) console.log(`  ${C.r('●')} ${C.b((o.with || '?').slice(0, 22).padEnd(22))} ${C.y((o.act || '—').padEnd(11))} ${o.waitingOn === 'you' ? C.c('waiting on YOU') : C.dim('on them')} ${C.dim('· ' + (o.state || '') + ' · ' + o.days + 'd  ' + (o.subject || '').slice(0, 38))}`);
  }

  // ── COMPANIES (the owner's ventures — should be MORE THAN ONE) ──
  console.log(h(`COMPANIES  (${(co.companies || []).length} ventures detected)`));
  if (co.ownDomains?.length) console.log(C.dim(`  sends mail as: ${co.ownDomains.join(', ')}`));
  for (const c of (co.companies || [])) console.log(`  ${C.g(C.b(c.name.padEnd(22)))} ${C.dim((c.kind || '') + (c.status && c.status !== 'unknown' ? ' · ' + c.status : ''))}  ${c.note || ''}`);
  if (!(co.companies || []).length) console.log(C.r('  — none detected —'));

  // ── GROUPS (emergent — co-participation graph clustered + typed) ──
  console.log(h(`GROUPS  (${(grp.groups || []).length} emergent · ${grp.threads || 0} threads · ${grp.edges || 0} edges)`));
  for (const g of (grp.groups || [])) console.log(`  ${C.g(C.b((g.name || '—').slice(0, 26).padEnd(26)))} ${C.y(('[' + g.type + ']').padEnd(16))} ${(g.bucket === 'personal' ? C.c('per') : 'biz')}  ${C.dim('w' + g.weight + '  ' + g.members.slice(0, 5).join(', ') + (g.members.length > 5 ? '…' : ''))}`);
  if (!(grp.groups || []).length) console.log(C.r('  — no groups —'));

  // ── RELATIONSHIPS (threads → free-form role + who's in the loop) ──
  console.log(h('RELATIONSHIPS  (threads · free-form role · loop)'));
  console.log(`  own companies (deep): ${rel.ownCompanies?.length ? C.g(rel.ownCompanies.join(', ')) : C.r('none')}`);
  for (const e of (rel.enriched || []).slice(0, 24)) {
    const loop = (e.coParticipants || []).map((p) => p.name || p.email).filter(Boolean).slice(0, 3).join(', ');
    console.log(`  ${C.b((e.name || '').slice(0, 26).padEnd(26))} ${C.y((e.role || '—').slice(0, 30).padEnd(30))} ${e.org ? C.dim(e.org) : ''}${loop ? C.dim('  ⟂ ' + loop) : ''}`);
  }

  // ── INVESTIGATION ──
  console.log(h('INVESTIGATION  (probes + chaining)'));
  for (const f of (inv.findings || [])) console.log(`  ${f.label.padEnd(22)} ${/^(no evidence|none found)/i.test(f.answer) ? C.r(f.answer) : f.answer}`);

  // ── FACTS (snowball, deduped) ──
  console.log(h(`FACTS  (${(inv.facts || []).length} · deduped · persisted)`));
  for (const f of (inv.facts || []).slice(0, 24)) console.log(`  ${C.c(f.key.padEnd(24))} ${String(f.value).slice(0, 90)}`);

  // ── DOCUMENTS ──
  console.log(h(`DOCUMENTS  (${docs.scanned || 0} PDFs parsed)`));
  const addrs = [...new Set((docs.identityDocs || []).map((d) => d.address).filter(Boolean))];
  if (addrs.length) console.log(`  addresses:  ${addrs.join('  |  ')}`);
  if (docs.amounts?.length) console.log(`  amounts:    ${docs.amounts.map((a) => `${a.amount}${a.party ? ` (${a.party})` : ''}`).join(' · ')}`);

  // ── GAPS (what to fix next) ──
  console.log(h('GAPS  (what still needs work)'));
  const gaps = [];
  if ((co.companies || []).length < 2) gaps.push(`only ${(co.companies || []).length} company detected — the owner has MORE THAN ONE (INKA SAS · Nomik · Datlas expected)`);
  if ((inv.findings || []).find((f) => f.key === 'companies' && /^(no evidence|none found)/i.test(f.answer))) gaps.push("companies probe returned nothing (statuts/kbis search misses)");
  if ((inv.findings || []).find((f) => f.key === 'home' && /^(no evidence|none found)/i.test(f.answer))) gaps.push("home probe empty though document addresses exist");
  if (!profile?.home?.current && (docs.identityDocs || []).length) gaps.push('home.current empty although a document address was extracted');
  for (const g of gaps) console.log(`  ${C.r('•')} ${g}`);
  if (!gaps.length) console.log(C.g('  • none flagged'));

  console.log(C.dim(`\n  total ${((Date.now() - t0) / 1000).toFixed(1)}s\n`));
}

main().catch((e) => { console.error(C.r('FATAL: ' + (e?.stack || e))); process.exit(1); });
