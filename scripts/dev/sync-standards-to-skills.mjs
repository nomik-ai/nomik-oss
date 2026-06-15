#!/usr/bin/env node
/**
 * Render the repo's standards/ into the fleet knowledge canon as progressively-disclosed skills,
 * deploy the canon to the host fleet/ tree, and fan it out to every per-workspace dir.
 *
 * D-SFI-1+D-SFI-2 (docs/specs/SHARED-FOLDER-TENANT-ISOLATION.md): the host layout is now
 *   - <repo>/standards/<area>/<name>.md                      (git source of truth)
 *   - <repo>/shared/knowledge/standards/<name>/SKILL.md      (git rendered canon)
 *   - $SHARED_WORKSPACE_PATH/fleet/knowledge/                (host fleet canon — NEVER mounted)
 *   - $SHARED_WORKSPACE_PATH/<wsId>/knowledge/               (per-workspace, RW, seeded from fleet)
 *
 * The repo canon is version-controlled. The deploy step is an ADDITIVE copy to fleet/ (overwrites
 * regenerated files but never deletes host-only entries). The per-workspace fan-out re-seeds each
 * workspace's knowledge dir from the updated fleet canon so agents pick up the latest standards.
 * Per D-SFI-2 the per-ws mounts are rw — agent-authored skills can co-exist with operator canon;
 * the operator fan-out overwrites canon subdirs in workspaces but doesn't delete other entries.
 *
 * Re-runnable / idempotent. Each skill's `description` is HAND-CURATED below per standard.
 */
import { readFileSync, writeFileSync, mkdirSync, readdirSync, statSync, cpSync, existsSync } from 'node:fs';
import { dirname, join, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const STANDARDS_DIR = join(REPO, 'standards');
const KNOWLEDGE = join(REPO, 'shared', 'knowledge'); // git-backed source of truth
const OUT = join(KNOWLEDGE, 'standards');
const SHARED = process.env.SHARED_WORKSPACE_PATH || `${process.env.HOME}/agent-workspace-shared`;
const FLEET_KNOWLEDGE = join(SHARED, 'fleet', 'knowledge'); // host fleet canon (NEVER mounted)
const MAX_BODY_LINES = 500; // longer bodies move to references/ and SKILL.md keeps a cheap summary + pointer

// Hand-curated trigger per standard slug. Sharp "use when…" so the model loads it at the right moment.
const DESCRIPTIONS = {
  'universal-service-architecture':
    'Use when creating or restructuring a backend service — the mandatory 4-layer architecture (domain/application/infrastructure/presentation), directory layout, and naming conventions.',
  'compliance-rules':
    'Use when reviewing a service for architecture compliance — the concrete pass/fail rules (4-layer DDD, naming, dependency injection, health checks, error handling) every service must satisfy.',
  'session-enforcement-checklist':
    'Use at the start of a work session and before marking a task done — the standards-enforcement checklist (what to read, what to verify, the zero-tolerance gates).',
  'anti-overengineering-rules':
    'Use when writing or reviewing frontend/React code — rules that forbid premature abstraction and over-engineering; keep components lean, conventional, and minimal.',
  'battle-tested-stack':
    'Use BEFORE adding any library or dependency — the approved, battle-tested stack; prefer these proven libraries over custom implementations.',
};

const slugify = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const firstHeading = (md) => (md.match(/^#\s+(.+)$/m)?.[1] || '').trim();
const yamlString = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

// Discover standards/<area>/<file>.md (one level of area dir → skips the root README/STANDARDS-INDEX).
const entries = [];
for (const area of readdirSync(STANDARDS_DIR)) {
  const areaPath = join(STANDARDS_DIR, area);
  if (!statSync(areaPath).isDirectory()) continue;
  for (const f of readdirSync(areaPath)) {
    if (f.endsWith('.md')) entries.push({ area, file: f, full: join(areaPath, f) });
  }
}
entries.sort((a, b) => a.file.localeCompare(b.file));

const index = [
  '# Fleet Knowledge — canon index',
  '',
  'One line per entry (always cheap to load). Bodies load on demand via the skill loader / kb_open.',
  '',
  '## Standards',
  '',
];

for (const e of entries) {
  const slug = slugify(basename(e.file, '.md'));
  const md = readFileSync(e.full, 'utf8');
  const description = DESCRIPTIONS[slug] || `Standard: ${firstHeading(md) || slug}. Consult when working in the ${e.area} area.`;
  const dir = join(OUT, slug);
  mkdirSync(dir, { recursive: true });

  const lines = md.split('\n');
  const provenance = `> Source of truth: \`standards/${e.area}/${e.file}\` — regenerate with \`scripts/sync-standards-to-skills.mjs\`.`;
  let body;
  if (lines.length > MAX_BODY_LINES) {
    mkdirSync(join(dir, 'references'), { recursive: true });
    writeFileSync(join(dir, 'references', 'standard.md'), md.endsWith('\n') ? md : md + '\n');
    const intro = lines.slice(0, 40).join('\n').trim();
    body = `${provenance}\n\n${intro}\n\n> **Full standard (${lines.length} lines) → \`references/standard.md\`.** This summary loads cheaply; open the reference for the complete rules.\n`;
  } else {
    body = `${provenance}\n\n${md.trim()}\n`;
  }

  const frontmatter = `---\nname: ${slug}\ndescription: ${yamlString(description)}\n---\n\n`;
  writeFileSync(join(dir, 'SKILL.md'), frontmatter + body);
  index.push(`- [standard] ${slug} — ${description} (standards/${slug}/SKILL.md)`);
}

mkdirSync(KNOWLEDGE, { recursive: true });
writeFileSync(join(KNOWLEDGE, 'INDEX.md'), index.join('\n') + '\n');
console.log(`Rendered ${entries.length} standard(s) → ${OUT}`);
for (const e of entries) console.log(`  - ${slugify(basename(e.file, '.md'))}  (from ${e.area}/${e.file})`);
console.log(`INDEX → ${join(KNOWLEDGE, 'INDEX.md')}`);

// Step 1: deploy the git-backed canon to the host fleet/ tree (NEVER mounted into a sandbox —
// purely the operator's source-of-truth on disk, copied out to per-workspace dirs by the
// provisioner and this script's fan-out below).
mkdirSync(FLEET_KNOWLEDGE, { recursive: true });
cpSync(KNOWLEDGE, FLEET_KNOWLEDGE, { recursive: true, force: true });
console.log(`Deployed fleet canon → ${FLEET_KNOWLEDGE}`);

// Step 2: fan out the updated fleet canon to every existing per-workspace knowledge/ dir
// (D-SFI-2 / D-SFI-5). Workspaces are top-level dirs under SHARED — UUID-shaped, plus a few
// known infra siblings (fleet/ system/ legacy 'shared/') that we skip. Lazy provisioning
// would seed new workspaces on first sandbox boot; this script keeps EXISTING workspaces in
// sync after operator canon edits.
const SKIP_TOP = new Set(['fleet', 'system', 'shared', 'agents']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
let fannedOut = 0;
try {
  for (const entry of readdirSync(SHARED, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (SKIP_TOP.has(entry.name)) continue;
    if (entry.name.startsWith('.') || entry.name.startsWith('_')) continue;
    if (!UUID_RE.test(entry.name)) continue;
    const wsKnowledge = join(SHARED, entry.name, 'knowledge');
    if (!existsSync(wsKnowledge)) continue; // workspace not yet provisioned — skip; provisioner seeds on first boot
    cpSync(FLEET_KNOWLEDGE, wsKnowledge, { recursive: true, force: true });
    fannedOut++;
  }
  console.log(`Fanned out canon to ${fannedOut} workspace(s).`);
} catch (err) {
  if (err && err.code === 'ENOENT') {
    console.log('No workspaces dir yet — fleet canon deployed; per-workspace fan-out runs on first sandbox boot.');
  } else {
    throw err;
  }
}
