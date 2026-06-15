// skill_load tolerant-resolution lock — TL-skill_load-rejects-display-name.
//
// Agents routinely reference a skill by its human TITLE (the SKILL.md `name:`, surfaced by
// knowledge_search) rather than its directory slug. Pre-fix `skill_load` did an exact `.get(slug)`
// and returned "unknown skill" on the title — a wasted skill_list round trip on a reasonable ref.
// resolveSkill() now matches: exact slug (fast path) → normalized slug/title → closest-suggestion.
//
// Run: tsx --test test/mcp-inmemory-skills-resolve-test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveSkill } from '../src/mcp/inMemorySkills';

// Build a temp skills tree: <root>/<slug>/SKILL.md, return the `found` Map discover() would produce.
function seedSkills(skills: { slug: string; title: string }[]): Map<string, { dir: string; file: string }> {
  const root = mkdtempSync(join(tmpdir(), 'skills-'));
  const found = new Map<string, { dir: string; file: string }>();
  for (const { slug, title } of skills) {
    const dir = join(root, slug);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'SKILL.md');
    writeFileSync(file, `---\nname: ${title}\ndescription: a test skill\n---\n# ${title}\n\nbody\n`);
    found.set(slug, { dir, file });
  }
  return found;
}

const found = seedSkills([
  { slug: 'cold-open-onboarding-nomik-runs-the-perfect-first-session', title: 'Cold-Open onboarding — Nomik runs the perfect first session' },
  { slug: 'reconcile-and-aggregate-across-multiple-connectors', title: 'Reconcile & aggregate across multiple connectors' },
]);

test('exact slug resolves (fast path)', () => {
  const r = resolveSkill('cold-open-onboarding-nomik-runs-the-perfect-first-session', found);
  assert.ok('hit' in r && r.slug === 'cold-open-onboarding-nomik-runs-the-perfect-first-session');
});

test('human TITLE (as knowledge_search surfaces it) resolves to the slug', () => {
  const r = resolveSkill('Cold-Open onboarding — Nomik runs the perfect first session', found);
  assert.ok('hit' in r, 'title must resolve, not error');
  assert.equal((r as { slug: string }).slug, 'cold-open-onboarding-nomik-runs-the-perfect-first-session');
});

test('case/punctuation variant of the slug resolves', () => {
  const r = resolveSkill('Reconcile and Aggregate Across Multiple Connectors', found);
  assert.ok('hit' in r, 'normalized title match must resolve');
});

test('unknown name errors AND suggests the closest slug', () => {
  const r = resolveSkill('cold open', found);
  assert.ok('error' in r);
  assert.match((r as { error: string }).error, /Closest: cold-open-onboarding/);
  assert.match((r as { error: string }).error, /skill_list/);
});

test('empty name is a clean argument error', () => {
  const r = resolveSkill('   ', found);
  assert.ok('error' in r);
  assert.match((r as { error: string }).error, /name is required/);
});
