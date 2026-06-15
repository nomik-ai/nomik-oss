// Wire client for the INVOICING ENGINE (INVOICING-ENGINE-SPEC P1). Invoices are MANAGED records — the
// generic records API can't mutate them, so writes go through this engine surface
// (/v1/workspaces/:id/invoices). Same workspaceApiClient (baseURL + cookie auth) + envelope unwrap as
// features/records. The invoice LIST is read via the generic records surface (object_type='invoice',
// read-only); this client owns the WRITE door + the computed-aggregate read.

import { workspaceApiClient, WORKSPACES_API_URL } from '@/shared/api/client'

const unwrap = (res: { data?: unknown }): any => (res.data as any)?.data ?? res.data
const base = (wsId: string) => `/v1/workspaces/${encodeURIComponent(wsId)}/invoices`

export type InvoiceStatus = 'draft' | 'finalized' | 'sent' | 'viewed' | 'partial' | 'paid' | 'overdue' | 'void'

export interface DraftLineInput {
  description: string
  quantity: number
  unitPriceMinor: number
  taxRatePercent?: number
  /** Optional service/delivery date (ISO YYYY-MM-DD) shown in the line's Date column. */
  date?: string
}

export interface CreateInvoiceInput {
  currency: string
  customerName: string
  /** Optional multi-line billing address shown under the customer name on the PDF. */
  customerAddress?: string
  customerId?: string | null
  lines: DraftLineInput[]
  discountMinor?: number
  terms?: string
  notes?: string
  taxMode?: 'exclusive' | 'inclusive'
  dueInDays?: number
}

export interface InvoiceLine {
  id: string
  description: string
  quantity: number
  unitPriceMinor: number
  amountMinor: number
  taxRatePercent: number
  taxAmountMinor: number
  position: number
  date?: string | null
}

export interface InvoicePayment {
  id: string
  amountMinor: number
  paidAt: string | null
  method: string | null
  reference: string | null
  status: string | null
}

export interface Invoice {
  id: string
  number: string | null
  status: InvoiceStatus
  currency: string
  customerName: string
  customerAddress?: string | null
  customerId: string | null
  issueDate: string | null
  dueDate: string | null
  discountMinor: number
  subtotalMinor: number
  taxTotalMinor: number
  totalMinor: number
  amountPaidMinor: number
  balanceDueMinor: number
  lines: InvoiceLine[]
  payments: InvoicePayment[]
  createdAt: string
  updatedAt: string
}

export const invoicingApi = {
  // Create a numberless draft (invoice + line_item records + links) — provisions the managed types on
  // first call (server-side ensureTypes).
  createDraft: async (wsId: string, input: CreateInvoiceInput): Promise<Invoice> =>
    unwrap(await workspaceApiClient.post(base(wsId), input)).invoice,

  // Reserve the next gapless number + stamp issue/due dates; draft → finalized (irreversible).
  finalize: async (wsId: string, invoiceId: string): Promise<Invoice> =>
    unwrap(await workspaceApiClient.post(`${base(wsId)}/${encodeURIComponent(invoiceId)}/finalize`, {})).invoice,

  // The invoice aggregate (leaves + engine-computed totals).
  getInvoice: async (wsId: string, invoiceId: string): Promise<Invoice> =>
    unwrap(await workspaceApiClient.get(`${base(wsId)}/${encodeURIComponent(invoiceId)}`)).invoice,

  // Record a payment against a finalized invoice (manual money desk) → recomputed paid/partial status.
  recordPayment: async (wsId: string, invoiceId: string, input: { amountMinor: number; method?: string; reference?: string; paidAt?: string }): Promise<Invoice> =>
    unwrap(await workspaceApiClient.post(`${base(wsId)}/${encodeURIComponent(invoiceId)}/payments`, input)).invoice,

  // Send the branded PDF to a recipient (default log transport server-side until Resend is wired) → status 'sent'.
  send: async (wsId: string, invoiceId: string, to: string): Promise<Invoice> =>
    unwrap(await workspaceApiClient.post(`${base(wsId)}/${encodeURIComponent(invoiceId)}/send`, { to })).invoice,

  // Issue a credit note (gapless CN- series) against the invoice; a full credit voids it.
  issueCreditNote: async (wsId: string, invoiceId: string, input: { amountMinor: number; reason?: string }): Promise<{ creditNote: { number: string | null; amountMinor: number }; invoice: Invoice }> =>
    unwrap(await workspaceApiClient.post(`${base(wsId)}/${encodeURIComponent(invoiceId)}/credit-notes`, input)),

  // Void an invoice (no cleared payments) → status 'void'.
  voidInvoice: async (wsId: string, invoiceId: string): Promise<Invoice> =>
    unwrap(await workspaceApiClient.post(`${base(wsId)}/${encodeURIComponent(invoiceId)}/void`, {})).invoice,

  // AR-aging summary (per-currency buckets over open invoices), computed server-side.
  aging: async (wsId: string): Promise<AgingSummary[]> =>
    unwrap(await workspaceApiClient.get(`${base(wsId)}/summary`)).aging ?? [],

  // Estimates / quotes (own gapless EST- series).
  createEstimate: async (wsId: string, input: CreateInvoiceInput & { validUntil?: string }): Promise<Estimate> =>
    unwrap(await workspaceApiClient.post(`/v1/workspaces/${encodeURIComponent(wsId)}/estimates`, input)).estimate,
  convertEstimate: async (wsId: string, estimateId: string): Promise<{ estimate: Estimate; invoice: Invoice }> =>
    unwrap(await workspaceApiClient.post(`/v1/workspaces/${encodeURIComponent(wsId)}/estimates/${encodeURIComponent(estimateId)}/convert`, {})),
}

export interface Estimate {
  id: string
  number: string | null
  status: 'draft' | 'sent' | 'accepted' | 'declined' | 'converted'
  currency: string
  customerName: string
  totalMinor: number
  convertedInvoiceId: string | null
}

// ── company profile (seller identity + branding) — the "from" of the invoice ──
export interface CompanyProfile {
  legalName: string | null
  address: string | null
  countryCode: string | null
  vatId: string | null
  registrationNumber: string | null
  email: string | null
  phone: string | null
  website: string | null
  accountHolder: string | null
  bankName: string | null
  iban: string | null
  swiftBic: string | null
  description: string | null
  hasLogo: boolean
  logoMime: string | null
}
export type CompanyProfilePatch = Partial<Omit<CompanyProfile, 'hasLogo' | 'logoMime'>>

const invoicingBase = (wsId: string) => `/v1/workspaces/${encodeURIComponent(wsId)}/invoicing`

export const companyProfileApi = {
  get: async (wsId: string): Promise<CompanyProfile> =>
    unwrap(await workspaceApiClient.get(`${invoicingBase(wsId)}/company-profile`)).profile,

  update: async (wsId: string, patch: CompanyProfilePatch): Promise<CompanyProfile> =>
    unwrap(await workspaceApiClient.put(`${invoicingBase(wsId)}/company-profile`, patch)).profile,

  // Raw image bytes — goes through `.request` (NOT `.put`, which JSON-serializes the body).
  uploadLogo: async (wsId: string, file: File): Promise<void> => {
    await workspaceApiClient.request(`${invoicingBase(wsId)}/company-profile/logo`, {
      method: 'PUT', body: file, headers: { 'Content-Type': file.type },
    })
  },

  deleteLogo: async (wsId: string): Promise<void> => {
    await workspaceApiClient.delete(`${invoicingBase(wsId)}/company-profile/logo`)
  },
}

/** Fetch the stored logo as an object URL for preview (authed via the global fetch shim), or null (404). */
export async function fetchCompanyLogoObjectUrl(wsId: string): Promise<string | null> {
  const url = `${WORKSPACES_API_URL}${invoicingBase(wsId)}/company-profile/logo`
  const res = await fetch(url, { credentials: 'include', headers: { Accept: 'image/*' } })
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`Logo request failed (${res.status})`)
  return URL.createObjectURL(await res.blob())
}

export interface AgingSummary {
  currency: string
  current: number
  d1_30: number
  d31_60: number
  d61_90: number
  d90_plus: number
  outstanding: number
  overdue: number
  openCount: number
}

/** Fetch a server-rendered PDF document and trigger a browser download. The shaped client reads responses
 *  as text/JSON, so the binary PDF goes through the global authed `fetch` (our-origin cookie + refresh).
 *  `variant` selects the plain PDF or the Factur-X (PDF + embedded CII XML). */
export async function downloadInvoicePdf(wsId: string, invoiceId: string, filename: string, variant: 'pdf' | 'facturx' = 'pdf'): Promise<void> {
  const url = `${WORKSPACES_API_URL}/v1/workspaces/${encodeURIComponent(wsId)}/invoices/${encodeURIComponent(invoiceId)}/${variant}`
  const res = await fetch(url, { credentials: 'include', headers: { Accept: 'application/pdf' } })
  if (!res.ok) throw new Error(`PDF request failed (${res.status})`)
  const blob = await res.blob()
  const objectUrl = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = objectUrl
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  URL.revokeObjectURL(objectUrl)
}
