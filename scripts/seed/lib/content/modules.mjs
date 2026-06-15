// 🌱 Content pack: suite modules (CRM · Finance · Support · Analytics).
//
// Activates the SMB suite modules on a workspace via the live suite API so the
// module surfaces aren't dormant on a fresh demo floor. Modules gate on
// FLAG ∧ ENTITLEMENT ∧ EDITION (SMB-SUITE-SPEC §5): CRM is free; the other three
// need the suite entitlement, which on the demo floor comes from the org-level
// enterprise plan FLOOR the seeder sets BEFORE this runs. So with the floor in
// place all four install; without it CRM installs and the rest report 'locked'
// (skipped, not a failure). Installing CRM also provisions the records-plane
// object_types (contact + deal) the records pack then fills.
//
// Idempotent: an installed module is skipped; install is a no-op upsert.

import { unwrap, wsHeader } from '../seedClient.mjs'

const MODULES = ['crm', 'finance', 'support', 'analytics'] // CRM first — free + provisions the deal pipeline

export async function seedModules({ client, wsId, ws, log = console.log }) {
  const h = wsHeader(wsId)
  const avail = await client.get(`${ws}/v1/modules/available`, h)
  if (avail.status !== 200) throw new Error(`GET /v1/modules/available → ${avail.status} ${JSON.stringify(avail.body).slice(0, 200)}`)
  const catalog = new Map((unwrap(avail.body)?.modules || []).map((m) => [m.id, m]))

  let installed = 0, locked = 0, failures = 0
  for (const id of MODULES) {
    const m = catalog.get(id)
    if (!m) { log(`  ❌ ${id} — not in the suite catalog (edition/registry mismatch)`); failures++; continue }
    if (m.installed) { log(`  ↷ installed: ${m.name}`); installed++; continue }
    if (m.state === 'locked') { log(`  ⏸ locked:    ${m.name} — needs the suite plan; skipped`); locked++; continue }
    if (m.state !== 'on') { log(`  ↷ ${m.state}: ${m.name} — not installable yet; skipped`); continue }
    const r = await client.post(`${ws}/v1/modules/${id}/install`, {}, h)
    if (r.status === 200) { log(`  ✅ installed: ${m.name}`); installed++ }
    else { log(`  ❌ ${m.name} — install failed (${r.status}): ${JSON.stringify(r.body?.detail ?? r.body).slice(0, 200)}`); failures++ }
  }
  log(`  modules: ${installed} installed${locked ? `, ${locked} locked` : ''}${failures ? `, ${failures} failed` : ''}`)
  if (failures > 0) throw new Error(`${failures} module install(s) failed`)
  return { installed, locked }
}
