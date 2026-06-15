// CRM pipeline (deal) — the FE mirror of the backend DEAL object_type
// (services/workspaces-api/src/modules/records/domain/fieldSchema.ts). Used to lazily register the type
// on a workspace that predates the CRM install (POST /types) and to shape the add-deal form. The board
// itself is the generic records-plane BoardView grouped by the promoted `stage` single_select.
// The field shape is the POST /types wire body (the server derives + validates its own schema), so it
// carries the full DEAL definition incl. maxLength — independent of the narrower browser FieldDef.
interface DealFieldDef {
  key: string
  type: string
  label?: string
  required?: boolean
  options?: readonly string[]
  maxLength?: number
  sortable?: boolean
  filterable?: boolean
  // §3.2-3.4 power-field config — mirrors the backend DEAL (fieldSchema.ts). relation/rollup/formula
  // are compute-on-read (detail drawer), never promoted columns.
  relation?: { kind: string; targetType: string; direction?: 'out' | 'in' }
  formula?: { expr: string }
  display?: string
}

export const DEAL_STAGES = ['lead', 'qualified', 'proposal', 'negotiation', 'won', 'lost'] as const
export type DealStage = (typeof DEAL_STAGES)[number]

// MUST mirror the backend DEAL (fieldSchema.ts). `contact` is a RELATION to the contact record (an edge,
// not a name string); `weighted_amount` is a stage-weighted forecast FORMULA — both resolve on read.
export const DEAL_FIELDS: readonly DealFieldDef[] = [
  { key: 'title', type: 'text', label: 'Title', required: true, maxLength: 200, sortable: true }, // the deal's identity column
  { key: 'stage', type: 'single_select', label: 'Stage', options: [...DEAL_STAGES], filterable: true },
  { key: 'amount', type: 'currency', label: 'Amount', sortable: true },   // integer minor units
  { key: 'company', type: 'text', label: 'Company', maxLength: 200 },
  { key: 'tags', type: 'multi_select', label: 'Tags', options: ['enterprise', 'smb', 'inbound', 'outbound', 'renewal', 'expansion', 'at_risk', 'champion'], filterable: true }, // §3.8 GIN — has/has_any/has_all
  { key: 'contact', type: 'relation', label: 'Contact', relation: { kind: 'deal_contact', targetType: 'contact', direction: 'out' } },
  { key: 'close_date', type: 'date', label: 'Close date', sortable: true },
  { key: 'weighted_amount', type: 'formula', label: 'Weighted forecast', display: 'currency', formula: {
    expr: 'stage = "won" ? amount : stage = "lost" ? 0 : stage = "negotiation" ? amount * 0.6 : stage = "proposal" ? amount * 0.4 : stage = "qualified" ? amount * 0.2 : amount * 0.1',
  } },
  { key: 'notes', type: 'rich_text', label: 'Notes' }, // §3.6 markdown body
]

/** The POST /types body to register the deal type (idempotent server-side). */
export function dealTypeDefinition(): { key: string; label: string; fields: readonly DealFieldDef[] } {
  return { key: 'deal', label: 'Deal', fields: DEAL_FIELDS }
}

/** Sum of `amount` (integer minor units) across list rows → dollars (open + won — the whole pipeline). */
export function pipelineValueUsd(rows: ReadonlyArray<{ values: Record<string, unknown> }>): number {
  const minor = rows.reduce((sum, r) => sum + (typeof r.values.amount === 'number' ? r.values.amount : 0), 0)
  return minor / 100
}
