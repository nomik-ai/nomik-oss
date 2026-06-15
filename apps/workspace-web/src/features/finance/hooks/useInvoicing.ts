// react-query hooks for the invoicing engine (INVOICING-ENGINE-SPEC P1). Writes go through the engine
// (managed records). On finalize we invalidate the records-plane queries for the `invoice` type so the
// read-only RecordsSurface list (and its type-resolution) refreshes — the first finalize also provisions
// the managed type, flipping the surface from the "enable" empty state to the live list.

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { invoicingApi, companyProfileApi, type AgingSummary, type CreateInvoiceInput, type Invoice, type Estimate, type CompanyProfile, type CompanyProfilePatch } from '../api/invoicingApi'

function invalidateInvoiceViews(qc: ReturnType<typeof useQueryClient>, wsId: string): void {
  void qc.invalidateQueries({ queryKey: ['records-type', wsId, 'invoice'] })
  void qc.invalidateQueries({ queryKey: ['records-types', wsId] })
  void qc.invalidateQueries({ queryKey: ['records-list', wsId, 'invoice'] })
  void qc.invalidateQueries({ queryKey: ['invoice-aging', wsId] })
}

export const useCreateDraftInvoice = (wsId: string) => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (input: CreateInvoiceInput) => invoicingApi.createDraft(wsId, input),
    onSuccess: () => invalidateInvoiceViews(qc, wsId),
  })
}

export const useFinalizeInvoice = (wsId: string) => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (invoiceId: string) => invoicingApi.finalize(wsId, invoiceId),
    onSuccess: () => invalidateInvoiceViews(qc, wsId),
  })
}

export const useSendInvoice = (wsId: string) => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ invoiceId, to }: { invoiceId: string; to: string }) => invoicingApi.send(wsId, invoiceId, to),
    onSuccess: () => invalidateInvoiceViews(qc, wsId),
  })
}

const invalidateInvoice = (qc: ReturnType<typeof useQueryClient>, wsId: string, invoiceId: string) => {
  invalidateInvoiceViews(qc, wsId)
  void qc.invalidateQueries({ queryKey: ['invoice', wsId, invoiceId] })
}

export const useRecordPaymentMut = (wsId: string) => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (v: { invoiceId: string; amountMinor: number; method?: string; reference?: string; paidAt?: string }) =>
      invoicingApi.recordPayment(wsId, v.invoiceId, { amountMinor: v.amountMinor, method: v.method, reference: v.reference, paidAt: v.paidAt }),
    onSuccess: (_r, v) => invalidateInvoice(qc, wsId, v.invoiceId),
  })
}

export const useIssueCreditNote = (wsId: string) => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (v: { invoiceId: string; amountMinor: number; reason?: string }) =>
      invoicingApi.issueCreditNote(wsId, v.invoiceId, { amountMinor: v.amountMinor, reason: v.reason }),
    onSuccess: (_r, v) => invalidateInvoice(qc, wsId, v.invoiceId),
  })
}

export const useVoidInvoiceMut = (wsId: string) => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (invoiceId: string) => invoicingApi.voidInvoice(wsId, invoiceId),
    onSuccess: (_r, invoiceId) => invalidateInvoice(qc, wsId, invoiceId),
  })
}

export const useInvoice = (wsId: string, invoiceId: string | null) =>
  useQuery<Invoice>({
    queryKey: ['invoice', wsId, invoiceId] as const,
    queryFn: () => invoicingApi.getInvoice(wsId, invoiceId as string),
    enabled: !!wsId && !!invoiceId,
  })

export const useCreateEstimate = (wsId: string) => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (input: CreateInvoiceInput & { validUntil?: string }) => invoicingApi.createEstimate(wsId, input),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['records-type', wsId, 'estimate'] })
      void qc.invalidateQueries({ queryKey: ['records-types', wsId] })
      void qc.invalidateQueries({ queryKey: ['records-list', wsId, 'estimate'] })
    },
  })
}

export const useConvertEstimate = (wsId: string) => {
  const qc = useQueryClient()
  return useMutation<{ estimate: Estimate; invoice: Invoice }, unknown, string>({
    mutationFn: (estimateId: string) => invoicingApi.convertEstimate(wsId, estimateId),
    onSuccess: () => {
      invalidateInvoiceViews(qc, wsId)
      void qc.invalidateQueries({ queryKey: ['records-list', wsId, 'estimate'] })
    },
  })
}

export const useInvoiceAging = (wsId: string) =>
  useQuery<AgingSummary[]>({
    queryKey: ['invoice-aging', wsId] as const,
    queryFn: () => invoicingApi.aging(wsId),
    enabled: !!wsId,
  })

// ── company profile (seller identity + branding) ──
export const useCompanyProfile = (wsId: string) =>
  useQuery<CompanyProfile>({
    queryKey: ['company-profile', wsId] as const,
    queryFn: () => companyProfileApi.get(wsId),
    enabled: !!wsId,
  })

export const useUpdateCompanyProfile = (wsId: string) => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (patch: CompanyProfilePatch) => companyProfileApi.update(wsId, patch),
    onSuccess: (profile) => qc.setQueryData(['company-profile', wsId], profile),
  })
}

export const useUploadCompanyLogo = (wsId: string) => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (file: File) => companyProfileApi.uploadLogo(wsId, file),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['company-profile', wsId] }),
  })
}

export const useDeleteCompanyLogo = (wsId: string) => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: () => companyProfileApi.deleteLogo(wsId),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['company-profile', wsId] }),
  })
}
