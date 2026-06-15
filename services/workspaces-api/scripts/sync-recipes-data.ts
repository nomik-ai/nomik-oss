/**
 * 🟡 BUILD STEP — sync the recipe catalog from the CSV into recipes-data.json.
 *
 * docs/business/nomik-1000-use-cases.csv is the human-editable catalog (raw
 * research prose). src/modules/recipes/recipes-data.json is the CURATED product
 * artifact that `pnpm seed:recipes` loads: its prose was polished to product
 * voice and it carries two fields the CSV does NOT — `proof` and `whatYoullSee`.
 *
 * Because the JSON prose is curated (not a mechanical copy of the CSV), this
 * script does NOT regenerate existing rows. It:
 *   - PRESERVES every row already in recipes-data.json, matched by `ordinal`
 *     (== the CSV `#` column), byte-for-byte; and
 *   - APPENDS any CSV row whose ordinal is new — mapping the columns, deriving
 *     the slug (kebab(name)-ordinal), and normalizing setup/autonomy. New rows
 *     get empty proof/whatYoullSee until authored (the AI enrichment step bakes
 *     those into the JSON, after which this script preserves them like any other
 *     existing row).
 *
 * Idempotent: re-running with the same inputs reproduces the same file.
 * To re-polish an existing row, edit recipes-data.json directly (it's the source
 * of truth for curated prose).
 *
 *   cd services/workspaces-api && pnpm recipes:sync
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { RecipeSeedSchema, type RecipeSeed } from '../src/modules/recipes/types';

const ROOT = resolve(__dirname, '../../..'); // repo root
const CSV_PATH = resolve(ROOT, 'docs/business/nomik-1000-use-cases.csv');
const OUT_PATH = resolve(__dirname, '../src/modules/recipes/recipes-data.json');

const SETUP: Record<string, RecipeSeed['setup']> = { Easy: 'easy', Medium: 'medium', Hard: 'hard' };
const AUTONOMY: Record<string, RecipeSeed['autonomy']> = {
  'Ask me first': 'suggest',
  'Auto with a limit': 'one-click',
  'Fully automatic': 'auto',
};

/** Minimal RFC4180 parser — handles quoted fields, doubled quotes, and commas /
 *  newlines inside quotes. Dependency-free on purpose (papaparse is not a direct
 *  dep of this service). */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else { inQuotes = false; }
      } else field += c;
      continue;
    }
    if (c === '"') inQuotes = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\r') { /* skip */ }
    else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else field += c;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  return rows;
}

function kebab(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}
function slugFor(name: string, ordinal: number): string {
  const suffix = `-${ordinal}`;
  return `${kebab(name).slice(0, 96 - suffix.length).replace(/-+$/, '')}${suffix}`;
}

/** Serialize matching recipes-data.json's exact format: newline-delimited,
 *  zero-indent, objects joined by ",\n", no trailing newline. Preserved rows are
 *  re-emitted from their own key order → byte-identical. */
function serialize(arr: Record<string, unknown>[]): string {
  const objs = arr.map(
    (o) => `{\n${Object.keys(o).map((k) => `${JSON.stringify(k)}: ${JSON.stringify(o[k])}`).join(',\n')}\n}`,
  );
  return `[\n${objs.join(',\n')}\n]`;
}

// --- load curated JSON, index by ordinal ---
const existing: RecipeSeed[] = JSON.parse(readFileSync(OUT_PATH, 'utf8'));
const byOrdinal = new Map<number, RecipeSeed>(existing.map((o) => [o.ordinal, o]));

// --- parse CSV ---
const table = parseCsv(readFileSync(CSV_PATH, 'utf8'));
const header = table[0];
const col = (name: string): number => {
  const k = header.indexOf(name);
  if (k < 0) throw new Error(`CSV missing column: ${name}`);
  return k;
};
const C = {
  num: col('#'), name: col('Name'), category: col('Category'), hook: col('Paid hook (1-5)'),
  flow: col('Recipe (the flow)'), who: col("Who it's for"), pain: col('Pain'),
  agents: col('What the agents do'), value: col('Value'), tools: col('Tools needed'),
  setup: col('Setup'), autonomy: col('Autonomy'),
};

const out: RecipeSeed[] = [];
let preserved = 0;
let added = 0;
for (let r = 1; r < table.length; r++) {
  const row = table[r];
  if (!row || row.length < header.length || row[C.num].trim() === '') continue;
  const ordinal = parseInt(row[C.num], 10);
  const prev = byOrdinal.get(ordinal);
  if (prev) { out.push(prev); preserved++; continue; }

  const name = row[C.name].trim();
  const setup = SETUP[row[C.setup].trim()];
  const autonomy = AUTONOMY[row[C.autonomy].trim()];
  if (!setup) throw new Error(`row #${ordinal}: bad Setup ${JSON.stringify(row[C.setup])}`);
  if (!autonomy) throw new Error(`row #${ordinal}: bad Autonomy ${JSON.stringify(row[C.autonomy])}`);

  const seed: RecipeSeed = RecipeSeedSchema.parse({
    ordinal,
    slug: slugFor(name, ordinal),
    name,
    category: row[C.category].trim(),
    paidHook: parseInt(row[C.hook], 10),
    flow: row[C.flow],
    whoFor: row[C.who],
    pain: row[C.pain],
    agentsDo: row[C.agents],
    value: row[C.value],
    proof: '',
    whatYoullSee: '',
    toolsRaw: row[C.tools],
    setup,
    autonomy,
  });
  out.push(seed);
  added++;
}

out.sort((a, b) => a.ordinal - b.ordinal);

// validate the whole set + slug uniqueness
RecipeSeedSchema.array().parse(out);
const slugs = new Set<string>();
for (const o of out) {
  if (slugs.has(o.slug)) throw new Error(`duplicate slug: ${o.slug}`);
  slugs.add(o.slug);
}

writeFileSync(OUT_PATH, serialize(out as unknown as Record<string, unknown>[]));
// eslint-disable-next-line no-console
console.log(`recipes:sync — preserved ${preserved}, added ${added}, total ${out.length} -> ${OUT_PATH}`);
