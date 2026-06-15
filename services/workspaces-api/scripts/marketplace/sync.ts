// Marketplace SYNC — single source of truth → the 4 derived locations.
// Regenerates, between markers, from marketplace/descriptors.ts:
//   1. CONNECTOR_KINDS marketplace block (types.ts)
//   2. CONNECTOR_RISK marketplace block (packages/platform + agent-runtime/shared — identical)
//   3. migration 187 MARKETPLACE kind list
// So adding a tier = add a tierN.ts descriptor file + spread it + `pnpm exec tsx scripts/marketplace/sync.ts`.
// No hand-pasting; the gates verify correctness. Run from services/workspaces-api.
/* eslint-disable no-console */
import { readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { MARKETPLACE_DESCRIPTORS } from '../../src/modules/connectors/marketplace/descriptors';

const ROOT = path.resolve(__dirname, '../..');           // services/workspaces-api
const REPO = path.resolve(ROOT, '../..');                // monorepo root
const ks = MARKETPLACE_DESCRIPTORS.map((d) => d.kind);
const chunk = <T>(a: T[], n: number): T[][] => a.reduce<T[][]>((r, x, i) => { (r[Math.floor(i / n)] ??= []).push(x); return r; }, []);

const kindsBlock = chunk(ks, 8).map((row) => '  ' + row.map((k) => `'${k}'`).join(', ') + ',').join('\n');
// Quote every key — some slugs (1password, 7shifts) start with a digit and are
// invalid as bare object-literal keys.
const riskBlock = MARKETPLACE_DESCRIPTORS.map((d) => `  '${d.kind}': '${d.risk}',`).join('\n');
const migList = chunk([...ks], 6).map((row) => '        ' + row.map((k) => `'${k}'`).join(',')).join(',\n');

/** Replace the text strictly BETWEEN `start` and `end` marker lines (markers kept). */
function between(file: string, start: string, end: string, body: string): void {
  const t = readFileSync(file, 'utf8');
  const s = t.indexOf(start);
  const e = t.indexOf(end);
  if (s < 0 || e < 0 || e < s) throw new Error(`markers not found in ${file} (${start} / ${end})`);
  const out = t.slice(0, s + start.length) + '\n' + body + '\n' + t.slice(e).replace(/^[ \t]*/, '  ');
  writeFileSync(file, out);
}

// 1. CONNECTOR_KINDS
between(path.join(ROOT, 'src/modules/connectors/types.ts'), '// @MP-KINDS-START', '// @MP-KINDS-END', kindsBlock);
// 2. CONNECTOR_RISK (both mirrors — identical)
between(path.join(REPO, 'packages/platform/src/gate/connectorRisk.ts'), '// @MP-RISK-START', '// @MP-RISK-END', riskBlock);
between(path.join(REPO, 'agent-runtime/shared/connectorRisk.ts'), '// @MP-RISK-START', '// @MP-RISK-END', riskBlock);
// 3. migration 187 MARKETPLACE list (replace the whole template-literal const value)
const migFile = path.join(ROOT, 'src/infrastructure/database/migrations/187_connector_kinds_marketplace.js');
const mig = readFileSync(migFile, 'utf8').replace(/const MARKETPLACE = `[\s\S]*?`;/, 'const MARKETPLACE = `\n' + migList + '\n`;');
writeFileSync(migFile, mig);

console.log(`synced ${ks.length} marketplace kinds → types.ts · connectorRisk×2 · migration 187`);
