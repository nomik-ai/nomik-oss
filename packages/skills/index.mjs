// @nomik/skills — the canonical baseline skill catalog.
//
// Single source of truth: catalog/*.md. Each file is a SKILL.md (frontmatter `title` + `tags`,
// body containing the `RULES (follow exactly):` block the agent-worker inline-pushes). This module
// reads them at import (cached) and exposes them as structured rows. Consumers:
//   • services/workspaces-api — SkillSeeder seeds BASELINE_SKILLS into every new workspace's
//     knowledge base (type:'skill', scope:'workspace') on create, so every workspace's agents
//     (and every training probe, since a probe IS a workspace create) discover them on-demand.
//   • qa/agents-training — the harness authors/proves these (this dir is the canonical repo).
//
// No build step (source-mode, like @nomik/ui). The catalog dir is resolved relative to this file,
// so it works under pnpm's workspace symlink in dev and wherever the package files ship.

import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const PKG_DIR = dirname(fileURLToPath(import.meta.url));
const CATALOG_DIR = join(PKG_DIR, 'catalog');

/** Extract the compact `RULES …:` block (the bullets the runtime inline-pushes verbatim). This is
 *  the LOAD-BEARING part of a skill — we hash it so an edit that changes it bumps the version /
 *  triggers re-certification, while a prose-only edit is cosmetic. Mirrors skills-context.ts. */
function extractRules(body) {
  const lines = body.split('\n');
  const start = lines.findIndex((l) => /^RULES\b/i.test(l.trim()));
  if (start >= 0) {
    const out = [];
    for (let i = start + 1; i < lines.length; i++) {
      const t = lines[i].trim();
      if (!t) break;
      if (t.startsWith('- ') || t.startsWith('* ')) out.push(t);
      else if (out.length) break;
    }
    if (out.length) return out.join('\n');
  }
  return body.slice(0, 700).trim();
}

const sha256 = (s) => `sha256:${createHash('sha256').update(s, 'utf8').digest('hex').slice(0, 32)}`;

/** Parse `---\ntitle: …\nversion: N\ncategory: …\ntags: a, b\n---\n<body>` → structured fields.
 *  Mirrors the training-harness parser so the same .md files behave identically here and in
 *  qa/agents-training. `version` defaults to 1, `category` to null (Step 0 — categorize later). */
function parseSkill(raw, name) {
  const m = raw.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  if (!m) return { title: name, version: 1, category: null, tags: [], body: raw.trim(), baseline: false, probe: null };
  const fm = {};
  for (const line of m[1].split('\n')) {
    const i = line.indexOf(':');
    if (i > 0) fm[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  const version = Number.parseInt(fm.version, 10);
  return {
    title: fm.title || name,
    version: Number.isFinite(version) && version > 0 ? version : 1,
    category: fm.category || null,
    tags: fm.tags ? fm.tags.split(',').map((t) => t.trim()).filter(Boolean) : [],
    body: m[2].trim(),
    // baseline:true ⇒ seeded into every workspace. DEFAULT FALSE: a skill must be explicitly
    // marked proven/baseline (SKILL-FACTORY score-gated promotion sets it) — an experimental skill
    // can live in the catalog + be trained WITHOUT auto-seeding the whole fleet.
    baseline: String(fm.baseline).toLowerCase() === 'true',
    // probe: the canonical user-ask this skill answers, in a user's words (NOT the skill's own
    // title). The query-margin audit (scripts/probe-margin.mjs) embeds it and asserts THIS skill
    // wins it with margin against the whole catalog — the author-time selection contract.
    probe: fm.probe || null,
  };
}

function load() {
  // Skip the generated companion (catalog/INDEX.md) — only real SKILL.md files are skills.
  const files = readdirSync(CATALOG_DIR).filter((f) => f.endsWith('.md') && f !== 'INDEX.md').sort();
  return files.map((f) => {
    const name = f.replace(/\.md$/, '');
    const { title, version, category, tags, body, baseline, probe } = parseSkill(readFileSync(join(CATALOG_DIR, f), 'utf8'), name);
    return { name, title, version, category, tags, body, baseline, probe, rulesHash: sha256(extractRules(body)) };
  });
}

/** The FULL catalog — every catalog/*.md (proven + experimental). Stable order (filename sort). */
export const CATALOG_SKILLS = Object.freeze(load());

/** The SEED set — only `baseline:true` skills are seeded into every workspace (SkillSeeder).
 *  Experimental (baseline:false) skills stay in the catalog + train, but don't auto-seed the fleet. */
export const BASELINE_SKILLS = Object.freeze(CATALOG_SKILLS.filter((s) => s.baseline));

/** Accessor for the full catalog. */
export function getCatalogSkills() {
  return CATALOG_SKILLS;
}

/** Accessor for the seed set (baseline:true). */
export function getBaselineSkills() {
  return BASELINE_SKILLS;
}

/** Generate the two derived, never-hand-edited companions (same discipline as 05-index.mjs):
 *  - catalog.lock.json — the queryable manifest (current version + rules_hash per skill; the
 *    `reliability` block is filled in by the K-sample certify step, SKILL-FACTORY §3).
 *  - catalog/INDEX.md  — the organized, by-category human view. */
export function buildCatalog() {
  const lock = {
    generated_note: 'GENERATED by @nomik/skills (node index.mjs --build) — do not edit by hand.',
    count: CATALOG_SKILLS.length,
    baseline_count: BASELINE_SKILLS.length,
    skills: CATALOG_SKILLS.map((s) => ({
      name: s.name,
      version: s.version,
      rules_hash: s.rulesHash,
      category: s.category,
      baseline: s.baseline,
      title: s.title,
      tags: s.tags,
      // reliability: written per-engine by the certify step (ksample → catalog), keyed by rules_hash.
      reliability: {},
    })),
  };
  writeFileSync(join(PKG_DIR, 'catalog.lock.json'), JSON.stringify(lock, null, 2) + '\n');

  const byCat = new Map();
  for (const s of CATALOG_SKILLS) {
    const cat = s.category || '(uncategorized)';
    if (!byCat.has(cat)) byCat.set(cat, []);
    byCat.get(cat).push(s);
  }
  const L = ['<!-- GENERATED by @nomik/skills (node index.mjs --build) — do not edit by hand. -->', '',
    '# Skill catalog', '',
    `**${CATALOG_SKILLS.length} skills** (${BASELINE_SKILLS.length} baseline — seeded into every workspace on create; the rest are experimental until promoted).`, ''];
  for (const cat of [...byCat.keys()].sort()) {
    L.push(`## ${cat}`, '');
    for (const s of byCat.get(cat).sort((a, b) => a.name.localeCompare(b.name))) {
      L.push(`- **${s.name}** \`v${s.version}\`${s.baseline ? ' · baseline' : ' · _experimental_'} — ${s.title}  ·  \`${s.rulesHash}\``);
    }
    L.push('');
  }
  writeFileSync(join(CATALOG_DIR, 'INDEX.md'), L.join('\n'));
  return { lock: 'catalog.lock.json', index: 'catalog/INDEX.md', count: CATALOG_SKILLS.length, baseline: BASELINE_SKILLS.length };
}

// `node index.mjs --build` — regenerate catalog.lock.json + catalog/INDEX.md.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes('--build')) {
  const r = buildCatalog();
  console.log(`✓ wrote ${r.lock} + ${r.index} (${r.count} skills, ${r.baseline} baseline)`);
  process.exit(0);
}

// Self-test: `node index.mjs --selftest` — every skill parses with a title, body, and a RULES block.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes('--selftest')) {
  let bad = 0;
  let noRules = 0;
  for (const s of CATALOG_SKILLS) {
    const hasRules = /^\s*RULES\b/im.test(s.body);
    // HARD requirement: a title + a non-trivial body (so a malformed file can't seed an empty skill).
    const ok = !!s.title && s.body.length > 50;
    if (!ok) { bad++; console.error(`✗ ${s.name}: MALFORMED (title=${!!s.title} bodyLen=${s.body.length})`); continue; }
    // SOFT signal: a `RULES (follow exactly):` block is what the runtime inline-pushes verbatim — the
    // sharpest reliability lever (proven by the agents-training K-sample). Skills without one still
    // seed + skill_load (the worker falls back to the first ~700 chars), but they're lower-leverage.
    if (!hasRules) { noRules++; console.warn(`⚠ ${s.name} — no RULES block (inline-push falls back to body head); consider adding one`); }
    else console.log(`✓ ${s.name} — ${s.title.slice(0, 60)} ${s.baseline ? '[baseline]' : '[experimental]'} (${s.tags.length} tags)`);
  }
  console.log(`\n${CATALOG_SKILLS.length} skills (${BASELINE_SKILLS.length} baseline) · ${bad} malformed · ${noRules} without a RULES block`);
  process.exit(bad ? 1 : 0);
}
