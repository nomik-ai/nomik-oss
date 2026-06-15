// Codegen: emit the derived blocks (CONNECTOR_KINDS slugs · connectorRisk lines ·
// migration kind list) from the descriptor table, so the 4 sync points never drift.
// Run: pnpm exec tsx scripts/marketplace/codegen.ts
/* eslint-disable no-console */
import { MARKETPLACE_DESCRIPTORS } from '../../src/modules/connectors/marketplace/descriptors';

const kinds = MARKETPLACE_DESCRIPTORS.map((d) => d.kind);
const chunk = (a: string[], n: number) => a.reduce<string[][]>((r, x, i) => { (r[Math.floor(i / n)] ??= []).push(x); return r; }, []);

console.log(`\n// ${kinds.length} marketplace kinds\n`);
console.log('=== CONNECTOR_KINDS block (types.ts) ===');
console.log(chunk(kinds, 8).map((row) => '  ' + row.map((k) => `'${k}'`).join(', ') + ',').join('\n'));

console.log('\n=== connectorRisk block (BOTH files, identical) ===');
console.log(MARKETPLACE_DESCRIPTORS.map((d) => `  ${d.kind}: '${d.risk}',`).join('\n'));

console.log('\n=== migration MARKETPLACE list ===');
console.log(chunk([...kinds], 6).map((row) => '        ' + row.map((k) => `'${k}'`).join(',')).join(',\n'));
