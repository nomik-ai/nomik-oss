// Golden-set loader + lightweight validator for the retrieval eval.
// Kept dependency-free (no Zod) so the pure scorer test stays pure.

import { readdirSync, readFileSync, existsSync, statSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import type { Scenario, SeedItem, Query, ScenarioKind } from './score';

const KINDS: ScenarioKind[] = ['recall', 'temporal', 'abstention', 'scope'];
const SCHEMAS = ['bitemporal'] as const; // requires_schema whitelist; anything else must fail loudly

/** Walk up from `start` until we find qa/eval/retrieval/golden; env override wins. */
export function findGoldenDir(start: string = __dirname): string {
  if (process.env.RETRIEVAL_GOLDEN_DIR) return process.env.RETRIEVAL_GOLDEN_DIR;
  let dir = start;
  for (let i = 0; i < 12; i++) {
    const candidate = join(dir, 'qa', 'eval', 'retrieval', 'golden');
    if (existsSync(candidate) && statSync(candidate).isDirectory()) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error('could not locate qa/eval/retrieval/golden (set RETRIEVAL_GOLDEN_DIR)');
}

function fail(file: string, msg: string): never {
  throw new Error(`golden scenario ${file}: ${msg}`);
}

function validateSeed(file: string, s: any, i: number): SeedItem {
  if (typeof s.key !== 'string') fail(file, `seed_items[${i}].key must be a string`);
  if (typeof s.body !== 'string' || s.body.length < 1) fail(file, `seed_items[${i}].body must be non-empty`);
  if (!['agent', 'workspace', 'fleet'].includes(s.scope)) fail(file, `seed_items[${i}].scope invalid`);
  if (s.agent_id != null && !['self', 'other'].includes(s.agent_id)) fail(file, `seed_items[${i}].agent_id must be self|other|null`);
  return {
    key: s.key,
    type: s.type ?? 'memory',
    scope: s.scope,
    agentId: s.agent_id ?? null,
    title: s.title ?? null,
    body: s.body,
    tags: Array.isArray(s.tags) ? s.tags : [],
    validFrom: s.valid_from ?? null,
    validTo: s.valid_to ?? null,
    supersedesKey: s.supersedes_key ?? null,
    sensitivity: s.sensitivity ?? 'normal',
  };
}

function validateQuery(file: string, q: any, i: number, keys: Set<string>, kind: ScenarioKind): Query {
  if (typeof q.q !== 'string') fail(file, `queries[${i}].q must be a string`);
  if (!['private', 'shared'].includes(q.search)) fail(file, `queries[${i}].search must be private|shared`);
  if (!Array.isArray(q.expected_item_keys)) fail(file, `queries[${i}].expected_item_keys must be an array`);
  for (const k of q.expected_item_keys) if (!keys.has(k)) fail(file, `queries[${i}] expects unknown key '${k}'`);
  for (const k of q.must_not_contain_keys ?? []) if (!keys.has(k)) fail(file, `queries[${i}] must_not '${k}' unknown`);
  if (q.expected_top_key && !keys.has(q.expected_top_key)) fail(file, `queries[${i}] expected_top_key unknown`);
  // a key cannot be both expected and forbidden — that golden file is self-contradictory and would always fail at score time
  const mustNot = new Set<string>(q.must_not_contain_keys ?? []);
  for (const k of q.expected_item_keys) if (mustNot.has(k)) fail(file, `queries[${i}] key '${k}' is both expected and must_not`);
  // a temporal query without a current-truth key silently weakens to recall-only (contradictionCorrect treats null as "no top constraint")
  if (kind === 'temporal' && !q.expected_top_key) fail(file, `queries[${i}] temporal query requires expected_top_key`);
  return {
    q: q.q,
    search: q.search,
    expectedItemKeys: q.expected_item_keys,
    mustNotContainKeys: q.must_not_contain_keys ?? [],
    expectedTopKey: q.expected_top_key ?? null,
  };
}

export function parseScenario(file: string, raw: string): Scenario {
  const j = JSON.parse(raw);
  if (typeof j.id !== 'string') fail(file, 'id required');
  if (!KINDS.includes(j.kind)) fail(file, `kind must be one of ${KINDS.join('|')}`);
  // a typo here (e.g. 'bi-temporal') would escape the runner's `requiresSchema !== 'bitemporal'` drop filter
  // and run a temporal scenario against the non-bitemporal schema → a false contradiction-floor breach in the gate.
  if (j.requires_schema != null && !SCHEMAS.includes(j.requires_schema)) fail(file, `requires_schema must be one of ${SCHEMAS.join('|')} or null`);
  if (!Array.isArray(j.seed_items) || j.seed_items.length === 0) fail(file, 'seed_items required');
  const seedItems = j.seed_items.map((s: any, i: number) => validateSeed(file, s, i));
  const keys = new Set<string>(seedItems.map((s: SeedItem) => s.key));
  if (keys.size !== seedItems.length) fail(file, 'duplicate seed key');
  const queries = (j.queries ?? []).map((q: any, i: number) => validateQuery(file, q, i, keys, j.kind));
  // self-consistency: an abstention query must not have any seeded item whose body trivially matches
  if (j.kind === 'abstention') {
    for (const q of queries) if (q.expectedItemKeys.length !== 0) fail(file, 'abstention queries must have empty expected_item_keys');
  }
  return {
    id: j.id,
    kind: j.kind,
    requiresSchema: j.requires_schema ?? null,
    requiresRealEmbed: j.requires_real_embed === true,
    personaNote: j.persona_note ?? '',
    seedItems,
    queries,
  };
}

export function loadGoldenSet(dir: string = findGoldenDir()): Scenario[] {
  const files = readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
  if (files.length === 0) throw new Error(`no golden scenarios in ${dir}`);
  return files.map((f) => parseScenario(f, readFileSync(resolve(dir, f), 'utf8')));
}
