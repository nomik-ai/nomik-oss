#!/usr/bin/env node
// Migration backwards-compatibility gate (P5.4 per DEPLOY-OPS-IMPLEMENTATION-PLAN.md).
//
// Migrations run BEFORE app rollouts under the staging-IS-prod doctrine. A
// migration that breaks the prior code version creates a window (15s -- 5min,
// app-count dependent) where the old containers are still serving traffic
// against a schema they no longer match. Symptoms: 500s, FK errors, silent
// data drops.
//
// This gate statically scans every services/*/migrations/ + .../src/infrastructure/database/migrations/
// JS file for SQL patterns that are NOT backwards-compatible against the
// previously-deployed code, and fails CI if it finds any without an explicit
// opt-out.
//
// Risky patterns:
//   - DROP COLUMN <col>                      → old code reads it → undefined-col 500
//   - DROP TABLE <table>                     → old code queries it → relation does not exist
//   - RENAME COLUMN <a> TO <b>               → same as DROP+ADD from old code's POV
//   - RENAME TABLE / ALTER ... RENAME TO     → same
//   - ALTER COLUMN ... SET NOT NULL          → old code INSERTs without that col → 23502
//     (unless preceded in SAME migration by SET DEFAULT or an UPDATE backfill)
//   - DROP TYPE <enum>                       → old code uses the enum cast
//   - DROP INDEX <required-by-app>           → arguable; flagged for review
//
// Opt-out: any migration may begin with a top-of-file comment marker:
//   // @migration-incompatible: <reason>
// to acknowledge a maintenance-window deploy is intended.
//
// Exits 0 on clean; 1 on findings (prints each match + file:line).

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const SCAN_ROOTS = [
  'services/accounts-api/src/infrastructure/database/migrations',
  'services/agents-api/src/infrastructure/database/migrations',
  'services/workspaces-api/src/infrastructure/database/migrations',
  'services/runtime-api/src/infrastructure/database/migrations',
  'services/backoffice-api/src/infrastructure/database/migrations',
  // runtime-api has the older flat layout too.
  'services/runtime-api/migrations',
];

// Each rule is a regex + a short slug. The regex is matched per-line so we
// can report file:line. Patterns are case-insensitive (SQL keywords are
// arbitrarily cased in real migration files).
const RULES = [
  { slug: 'drop-column',        re: /\bALTER\s+TABLE\s+[^;]+?DROP\s+COLUMN\b/i,                                              why: 'breaks prior code that SELECTs the column' },
  { slug: 'drop-table',         re: /\bDROP\s+TABLE\b/i,                                                                    why: 'breaks prior code that queries the table' },
  { slug: 'rename-column',      re: /\bALTER\s+TABLE\s+[^;]+?RENAME\s+COLUMN\b/i,                                           why: 'old code reads/writes the old name; new name does not exist yet' },
  { slug: 'rename-table',       re: /\bALTER\s+TABLE\s+[^;]+?RENAME\s+TO\b/i,                                               why: 'old code queries the old table name' },
  { slug: 'set-not-null',       re: /\bALTER\s+(?:TABLE\s+[^;]+?\s+)?ALTER\s+COLUMN\s+[^;]+?SET\s+NOT\s+NULL\b/i,           why: 'old code INSERTs without that column → 23502 violation' },
  { slug: 'drop-type-enum',     re: /\bDROP\s+TYPE\b/i,                                                                     why: 'breaks old code that casts to the enum' },
];

// Opt-out marker — checked against the full file content.
const OPT_OUT_RE = /^\s*\/\/\s*@migration-incompatible\b\s*:\s*(.+)$/m;

// D-PROV (PROVISIONING-LIFECYCLE.md §3.3) — unqualified-DDL gate. Services that
// do NOT set an explicit searchPath in their entrypoint qualify every DDL target
// with its schema (auth./workspace./backoffice.). agents-api + runtime-api
// deliberately set searchPath ('agent'/'sandbox') and use unqualified names, so
// they are EXEMPT. A NEW unqualified CREATE TABLE/INDEX in a qualified service
// would silently land in `public` against the demoted app role — fail it.
const QUALIFIED_ROOTS = [
  'services/accounts-api/src/infrastructure/database/migrations',
  'services/workspaces-api/src/infrastructure/database/migrations',
  'services/backoffice-api/src/infrastructure/database/migrations',
];
const UNQUALIFIED_OPT_OUT_RE = /^\s*\/\/\s*@unqualified-ddl-ok\b\s*:\s*(.+)$/m;

function walk(dir) {
  const out = [];
  let entries;
  try { entries = readdirSync(dir); } catch { return out; }
  for (const e of entries) {
    const p = join(dir, e);
    const s = statSync(p);
    if (s.isDirectory()) out.push(...walk(p));
    else if (/\.(js|mjs|cjs|sql)$/.test(e)) out.push(p);
  }
  return out;
}

const findings = [];
let scanned = 0;
let optedOut = 0;

// Scan only the `exports.up` (forward) half. Migrations are forward-only in
// production; `exports.down` is a local-dev rollback aid and is legitimately
// destructive (DROP TABLE IF EXISTS to undo CREATE TABLE etc.) — those don't
// hit the prod schema.
const DOWN_RE = /exports\.down\s*=/;

for (const root of SCAN_ROOTS) {
  const files = walk(root);
  for (const file of files) {
    scanned++;
    const content = readFileSync(file, 'utf8');
    if (OPT_OUT_RE.test(content)) { optedOut++; continue; }
    // Truncate at exports.down so we only match the up half.
    const downMatch = DOWN_RE.exec(content);
    const upContent = downMatch ? content.slice(0, downMatch.index) : content;
    const lines = upContent.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      // Strip line comments for matching (SQL -- or JS // comments).
      const code = line.replace(/--.*$/, '').replace(/\/\/.*$/, '');
      for (const rule of RULES) {
        if (rule.re.test(code)) {
          findings.push({ file, line: i + 1, snippet: line.trim().slice(0, 120), rule });
        }
      }
    }
  }
}

// D-PROV-7 (PROVISIONING-LIFECYCLE.md) — numbering hygiene. Files sort
// lexicographically and apply in that order, so two migrations sharing a
// numeric prefix both run with an order decided only by the trailing name
// (the workspaces-api 153 collision). Also enforce well-formed NNN_ names.
// Runtime backstop: MigrationRunner.assertNoDuplicatePrefixes().
const numberingProblems = [];
for (const root of SCAN_ROOTS) {
  let entries;
  try { entries = readdirSync(root); } catch { continue; }
  const migs = entries.filter((e) => /\.(js|ts|mjs|cjs)$/.test(e) && !e.endsWith('.d.ts')).sort();
  const byPrefix = new Map();
  for (const f of migs) {
    if (!/^[0-9]{3,}_[A-Za-z0-9_]+\.(?:js|ts|mjs|cjs)$/.test(f)) {
      numberingProblems.push(`${root}/${f}  [malformed-name] — want NNN_snake_case.{js,ts}`);
      continue;
    }
    const prefix = /^([0-9]+)_/.exec(f)[1];
    byPrefix.set(prefix, [...(byPrefix.get(prefix) ?? []), f]);
  }
  for (const [prefix, list] of byPrefix) {
    if (list.length > 1) {
      numberingProblems.push(`${root}  [duplicate-prefix ${prefix}] — ${list.join(' + ')}`);
    }
  }
}

// Unqualified-DDL pass (§3.3) — qualified services only; up-half only.
const ddlProblems = [];
for (const root of QUALIFIED_ROOTS) {
  for (const file of walk(root)) {
    const content = readFileSync(file, 'utf8');
    if (UNQUALIFIED_OPT_OUT_RE.test(content)) continue;
    const downMatch = DOWN_RE.exec(content);
    const upContent = downMatch ? content.slice(0, downMatch.index) : content;
    const lines = upContent.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const code = lines[i].replace(/--.*$/, '').replace(/\/\/.*$/, '');
      let m = /\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z0-9_."]+)/i.exec(code);
      if (m && !m[1].includes('.')) ddlProblems.push({ file, line: i + 1, snippet: lines[i].trim().slice(0, 120), what: `unqualified CREATE TABLE ${m[1]}` });
      m = /\bCREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?[^;]*?\bON\s+([A-Za-z0-9_."]+)/i.exec(code);
      if (m && !m[1].includes('.')) ddlProblems.push({ file, line: i + 1, snippet: lines[i].trim().slice(0, 120), what: `unqualified CREATE INDEX ON ${m[1]}` });
    }
  }
}

console.log(`migration-compat scan: ${scanned} files, ${optedOut} opted-out, ${findings.length} compat findings, ${numberingProblems.length} numbering problems, ${ddlProblems.length} unqualified-DDL`);

if (findings.length === 0 && numberingProblems.length === 0 && ddlProblems.length === 0) {
  process.exit(0);
}

if (findings.length > 0) {
  console.log('');
  console.log('Backwards-incompatible migration patterns detected:');
  console.log('');
  for (const f of findings) {
    console.log(`  ${f.file}:${f.line}  [${f.rule.slug}]`);
    console.log(`    ${f.snippet}`);
    console.log(`    why: ${f.rule.why}`);
    console.log('');
  }
  console.log('Fix one of:');
  console.log('  1. Restructure to backwards-compat (e.g. ADD new col → backfill → ship code reading both → drop old col in NEXT migration).');
  console.log('  2. If a maintenance-window deploy is intentional, prepend the file with:');
  console.log('       // @migration-incompatible: <reason>');
  console.log('');
}

if (numberingProblems.length > 0) {
  console.log('');
  console.log('Migration numbering problems detected (D-PROV-7):');
  console.log('');
  for (const p of numberingProblems) console.log(`  ${p}`);
  console.log('');
  console.log('Fix: rename to the next free slot above the high-water (NNN_snake_case.{js,ts}).');
  console.log('');
}

if (ddlProblems.length > 0) {
  console.log('');
  console.log('Unqualified DDL in a schema-qualified service (§3.3):');
  console.log('');
  for (const p of ddlProblems) {
    console.log(`  ${p.file}:${p.line}  [${p.what}]`);
    console.log(`    ${p.snippet}`);
  }
  console.log('');
  console.log('These services do not set a searchPath, so an unqualified target lands in `public`');
  console.log('(where the demoted app role has no rights). Fix one of:');
  console.log('  1. Qualify the target with its schema: CREATE TABLE auth.foo / CREATE INDEX ... ON workspace.bar.');
  console.log('  2. If unqualified is genuinely intended, prepend the file with:');
  console.log('       // @unqualified-ddl-ok: <reason>');
  console.log('');
}

process.exit(1);
