// EU-360 completeness + cleanliness audit. Run: pnpm exec tsx scripts/marketplace/audit-eu.ts
/* eslint-disable no-console */
import { readFileSync } from 'fs';
import path from 'path';
import { MARKETPLACE_DESCRIPTORS } from '../../src/modules/connectors/marketplace/descriptors';
import { CONNECTOR_KINDS } from '../../src/modules/connectors/types';

const REPO = path.resolve(__dirname, '../../../..');
const ROOT = path.resolve(__dirname, '../..');
const built = new Set(MARKETPLACE_DESCRIPTORS.map((d) => d.kind));

// Parse EU-360 Appendix A rows: | Connector | `kind` | equiv | countries | <API verdict> | auth | note |
const eu = readFileSync(path.join(REPO, 'docs/specs/EU-360-RECIPE-AND-CONNECTOR-GAP-2026-06-04.md'), 'utf8');
const appendix = eu.slice(eu.indexOf('# Appendix A'));
const rows = new Map<string, { buildable: boolean; skip: boolean }>();
for (const line of appendix.split('\n')) {
  const m = line.match(/^\|\s*[^|]+\|\s*`([a-z0-9_]+)`\s*\|(.*)$/);
  if (!m) continue;
  const kind = m[1];
  const cols = m[2].split('|'); // [equiv, countries, API, auth, note]
  const api = cols[2] ?? '';
  const buildable = /✅|🔶/.test(api);
  const skip = /❌|❓/.test(api);
  const prev = rows.get(kind) ?? { buildable: false, skip: false };
  rows.set(kind, { buildable: prev.buildable || buildable, skip: prev.skip || skip });
}

const euSlugs = [...rows.keys()];
const buildable = euSlugs.filter((k) => rows.get(k)!.buildable);
const skipOnly = euSlugs.filter((k) => rows.get(k)!.skip && !rows.get(k)!.buildable);
const forgotten = buildable.filter((k) => !built.has(k)); // ✅/🔶 but NOT built and NOT covered by an earlier-tier dup

console.log(`EU-360 Appendix A unique kinds: ${euSlugs.length}  ·  buildable (✅/🔶): ${buildable.length}  ·  skip-only (❌/❓): ${skipOnly.length}`);
console.log(`\nFORGOTTEN (✅/🔶 in spec but NOT built/covered) (${forgotten.length}):`, forgotten.join(', ') || 'NONE');
console.log(`SKIPPED (❌/❓, expected) (${skipOnly.length}):`, skipOnly.join(', '));

// Cleanliness across the WHOLE marketplace (US + EU).
const VALID = new Set(['money', 'outbound', 'destructive', 'access', 'org', 'release', 'data']);
const bad: string[] = [];
for (const d of MARKETPLACE_DESCRIPTORS) {
  if (!d.baseURL || !d.baseURL.trim()) bad.push(`${d.kind}: empty baseURL`);
  if (!VALID.has(d.risk as string)) bad.push(`${d.kind}: bad risk '${d.risk}'`);
  if (d.auth === 'oauth' && (!d.oauth?.authorizeUrl || !d.oauth?.tokenUrl)) bad.push(`${d.kind}: oauth missing endpoints`);
  if (d.scope === 'either' && d.tokenIdentity !== 'user') bad.push(`${d.kind}: either without tokenIdentity:user`);
}
const ks = MARKETPLACE_DESCRIPTORS.map((d) => d.kind);
const dups = [...new Set(ks.filter((k, i) => ks.indexOf(k) !== i))];

// Migration parity: every CONNECTOR_KIND admitted by migration 187.
const mig = readFileSync(path.join(ROOT, 'src/infrastructure/database/migrations/187_connector_kinds_marketplace.js'), 'utf8');
const migSlugs = new Set([...mig.matchAll(/'([a-z0-9_]+)'/g)].map((m) => m[1]));
const notInMig = CONNECTOR_KINDS.filter((k) => !migSlugs.has(k));

console.log(`\nMALFORMED (${bad.length}):`, bad.join(' | ') || 'NONE');
console.log(`DUP kinds in marketplace (${dups.length}):`, dups.join(', ') || 'NONE');
console.log(`CONNECTOR_KINDS not in migration (${notInMig.length}):`, notInMig.join(', ') || 'NONE');
console.log(`\ntotals: CONNECTOR_KINDS ${CONNECTOR_KINDS.length} · marketplace ${MARKETPLACE_DESCRIPTORS.length}`);
const clean = forgotten.length === 0 && bad.length === 0 && dups.length === 0 && notInMig.length === 0;
console.log(`\n=== ${clean ? 'EU AUDIT CLEAN ✅' : 'EU AUDIT — REVIEW ABOVE ❌'} ===`);
