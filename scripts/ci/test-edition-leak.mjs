#!/usr/bin/env node
// Edition-leak gate (docs/specs/CONSOLE-WORKSPACE-UNIFICATION.md §5).
//
// An open-source build (VITE_EDITION=oss) must ship NONE of the commercial ee/
// (cloud-only) surface — billing in particular. The frontend gates ee/ behind a
// RAW `import.meta.env.VITE_EDITION !== 'oss'` comparison so Vite tree-shakes the
// ee/billing chunk out. This gate proves it stays true: build for OSS, then scan
// the emitted bundle for billing signals.
//
// NOTE: we do NOT grep for the word "stripe" — it's a legitimate CORE connector
// kind in the catalog. We key on unambiguous billing surfaces only.
import { execSync } from 'node:child_process'
import { readdirSync, readFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const distAssets = join(repoRoot, 'apps/workspace-web/dist/assets')

console.log('[edition-leak] building apps/workspace-web with VITE_EDITION=oss …')
execSync('pnpm --filter ./apps/workspace-web run build', {
  cwd: repoRoot,
  stdio: 'inherit',
  env: { ...process.env, VITE_EDITION: 'oss' },
})

if (!existsSync(distAssets)) {
  console.error('[edition-leak] ✗ no dist/assets after build')
  process.exit(1)
}

// Unambiguous ee/billing signals — none of these exist in core code.
const FILENAME = /billing/i
const CONTENT = /BillingPage|billing\/(checkout|portal|subscription)|ee\/billing/

const jsFiles = readdirSync(distAssets).filter((f) => f.endsWith('.js'))
const leaks = []
for (const f of jsFiles) {
  if (FILENAME.test(f)) { leaks.push(`billing chunk emitted: ${f}`); continue }
  if (CONTENT.test(readFileSync(join(distAssets, f), 'utf8'))) leaks.push(`billing symbol inlined in: ${f}`)
}

if (leaks.length) {
  console.error('[edition-leak] ✗ ee/ (commercial) code leaked into the OSS bundle:')
  for (const l of leaks) console.error('  - ' + l)
  console.error('\nThe ee/ import must be gated by a static `import.meta.env.VITE_EDITION !== "oss"`')
  console.error('comparison (NOT the isCloud() helper — a function call does not tree-shake).')
  process.exit(1)
}
console.log(`[edition-leak] ✓ OSS bundle clean — no billing/ee chunks (${jsFiles.length} JS chunks scanned)`)
