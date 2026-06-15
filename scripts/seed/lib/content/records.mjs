// 🌱 Content pack: CRM deal pipeline.
//
// Fills the CRM `deal` pipeline with sample deals (+ their linked contacts) via
// the live records API so the records browser + kanban pipeline render a real,
// multi-field surface. The `deal`/`contact` object_types are normally provisioned
// by the CRM module install (see modules.mjs); this pack DEFINES them only when
// absent (standalone fallback) so it never downgrades the system schema. It never
// promotes `name` on the deal type (the deal has `title`), keeping B's
// test:records-query "name is unpromoted" assertion green.
//
// Idempotent: records are seeded only when the type has fewer than the sample set.

import { unwrap, wsHeader } from '../seedClient.mjs'

const OBJECT_TYPE = 'deal'

// Fallback definitions — used only if CRM hasn't provisioned the types yet.
const TYPE_DEF = {
  key: OBJECT_TYPE,
  label: 'Deal',
  fields: [
    { key: 'title', type: 'text', label: 'Title', required: true, maxLength: 200, sortable: true },
    { key: 'stage', type: 'single_select', label: 'Stage', options: ['lead', 'qualified', 'proposal', 'negotiation', 'won', 'lost'], filterable: true },
    { key: 'amount', type: 'currency', label: 'Amount', sortable: true },
    { key: 'company', type: 'text', label: 'Company', maxLength: 200 },
    { key: 'tags', type: 'multi_select', label: 'Tags', options: ['enterprise', 'smb', 'inbound', 'outbound', 'renewal', 'expansion', 'at_risk', 'champion'], filterable: true },
    { key: 'contact', type: 'relation', label: 'Contact', relation: { kind: 'deal_contact', targetType: 'contact', direction: 'out' } },
    { key: 'close_date', type: 'date', label: 'Close date', sortable: true },
    { key: 'weighted_amount', type: 'formula', label: 'Weighted forecast', display: 'currency', formula: { expr: 'stage = "won" ? amount : stage = "lost" ? 0 : stage = "negotiation" ? amount * 0.6 : stage = "proposal" ? amount * 0.4 : stage = "qualified" ? amount * 0.2 : amount * 0.1' } },
    { key: 'notes', type: 'rich_text', label: 'Notes' },
  ],
}

const CONTACT_TYPE_DEF = {
  key: 'contact',
  label: 'Contact',
  fields: [
    { key: 'name', type: 'text', label: 'Name', required: true, maxLength: 200, sortable: true },
    { key: 'email', type: 'email', label: 'Email', filterable: true },
    { key: 'phone', type: 'phone', label: 'Phone' },
    { key: 'tier', type: 'single_select', label: 'Tier', options: ['free', 'pro', 'enterprise'], filterable: true },
    { key: 'lifetime_value', type: 'currency', label: 'Lifetime value', sortable: true },
    { key: 'deals', type: 'relation', label: 'Deals', relation: { kind: 'deal_contact', targetType: 'deal', direction: 'in' } },
    { key: 'pipeline_value', type: 'rollup', label: 'Pipeline value', rollup: { via: 'deals', field: 'amount', fn: 'sum', where: { field: 'stage', op: 'not_in', value: ['won', 'lost'] } }, display: 'currency' },
    { key: 'deal_count', type: 'rollup', label: 'Deals', rollup: { via: 'deals', field: 'amount', fn: 'count' }, display: 'number' },
  ],
}

// Sample pipeline — amounts in minor units (cents); stages span the full funnel.
const SAMPLE = [
  { title: 'Acme Corp renewal',     stage: 'qualified',   amount: 1_200_000, company: 'Acme Corp',          contact: 'Dana Reyes',    close_date: '2026-06-18', tags: ['enterprise', 'renewal'] },
  { title: 'Globex pilot',          stage: 'lead',        amount: 250_000,   company: 'Globex',             contact: 'Sam Okafor',    close_date: '2026-06-25', tags: ['smb', 'inbound'] },
  { title: 'Initech platform deal', stage: 'won',         amount: 4_800_000, company: 'Initech',            contact: 'Priya Nair',    close_date: '2026-06-09', tags: ['enterprise', 'champion', 'expansion'], notes: '## Closed-won\n\n- Multi-year platform deal; **Priya** is the exec champion.\n- Next: kickoff scheduled, hand off to onboarding.' },
  { title: 'Umbrella expansion',    stage: 'proposal',    amount: 900_000,   company: 'Umbrella Corp',      contact: 'Leo Marchetti', close_date: '2026-07-02', tags: ['enterprise', 'expansion'] },
  { title: 'Stark Industries POC',  stage: 'lead',        amount: 150_000,   company: 'Stark Industries',   contact: 'Nadia Khan',    close_date: '2026-07-10', tags: ['enterprise', 'outbound'] },
  { title: 'Wayne Enterprises',     stage: 'won',         amount: 6_500_000, company: 'Wayne Enterprises',   contact: 'Marcus Webb',   close_date: '2026-05-30', tags: ['enterprise', 'champion'] },
  { title: 'Soylent reorder',       stage: 'lost',        amount: 75_000,    company: 'Soylent',            contact: 'Tess Ardern',   close_date: '2026-06-14', tags: ['smb', 'at_risk'] },
  { title: 'Hooli migration',       stage: 'negotiation', amount: 2_100_000, company: 'Hooli',              contact: 'Ravi Chandra',  close_date: '2026-06-28', tags: ['enterprise', 'inbound'], notes: '### In negotiation\n\nPricing pushback on the migration SOW. **Next step:** revised proposal by Friday; legal reviewing the MSA.' },
  { title: 'Pied Piper storage',    stage: 'lead',        amount: 320_000,   company: 'Pied Piper',         contact: 'Jin Park',      close_date: '2026-07-05', tags: ['smb', 'inbound'] },
  { title: 'Cyberdyne support',     stage: 'qualified',   amount: 540_000,   company: 'Cyberdyne Systems',  contact: 'Mara Voss',     close_date: '2026-06-21', tags: ['enterprise', 'renewal', 'at_risk'] },
]

export async function seedRecords({ client, wsId, ws, log = console.log }) {
  const h = wsHeader(wsId)
  const base = `${ws}/v1/workspaces/${wsId}/records`

  // 1. Ensure the types exist — prefer CRM-provisioned, define fallback only when absent.
  const typesResp = unwrap((await client.get(`${base}/types`, h)).body)
  const typeKeys = new Set((typesResp?.types ?? typesResp ?? []).map((t) => t.key ?? t.objectType ?? t))
  const ensureType = async (def) => {
    if (typeKeys.has(def.key)) { log(`  ✅ object_type "${def.key}" already defined`); return }
    const r = await client.post(`${base}/types`, def, h)
    if (r.status !== 200) throw new Error(`define ${def.key} type → ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`)
    log(`  ✅ object_type "${def.key}" defined (fallback — CRM not installed)`)
  }
  await ensureType(TYPE_DEF)
  await ensureType(CONTACT_TYPE_DEF)

  // 2. Idempotency — skip when the sample set is already present.
  const existing = unwrap((await client.get(`${base}/${OBJECT_TYPE}?limit=200`, h)).body)
  if ((existing?.items?.length ?? 0) >= SAMPLE.length) {
    log(`  ↷ ${existing.items.length} deals already present (>= ${SAMPLE.length}); skipping records`)
    return { created: 0, skipped: true }
  }

  // 3a. One contact record per unique name (capture name → id for the relation).
  const contactIds = new Map()
  for (const name of [...new Set(SAMPLE.map((d) => d.contact))]) {
    const r = await client.post(`${base}/contact`, { fields: { name } }, h)
    if (r.status === 201) contactIds.set(name, unwrap(r.body)?.id)
    else log(`  ❌ contact "${name}" — ${r.status} ${JSON.stringify(r.body?.detail ?? r.body).slice(0, 160)}`)
  }
  log(`  ✅ created ${contactIds.size} contacts`)

  // 3b. Each deal WITHOUT the contact string, then LINK it (deal_contact edge).
  let created = 0, linked = 0
  for (const { contact, ...fields } of SAMPLE) {
    const r = await client.post(`${base}/${OBJECT_TYPE}`, { fields }, h)
    if (r.status !== 201) { log(`  ❌ deal "${fields.title}" — ${r.status} ${JSON.stringify(r.body?.detail ?? r.body).slice(0, 200)}`); continue }
    created++
    const dealId = unwrap(r.body)?.id
    const contactId = contactIds.get(contact)
    if (dealId && contactId) {
      const lr = await client.post(`${base}/${OBJECT_TYPE}/${dealId}/links`, { relation_kind: 'deal_contact', to_record_id: contactId }, h)
      if (lr.status === 201 || lr.status === 200) linked++
      else log(`  ❌ link "${fields.title}" → "${contact}" — ${lr.status} ${JSON.stringify(lr.body?.detail ?? lr.body).slice(0, 160)}`)
    }
  }
  log(`  ✅ created ${created}/${SAMPLE.length} deals, linked ${linked} to contacts`)
  return { created, linked }
}
