// 🔴 Invoice Composer (INVOICING-ENGINE-SPEC P1) — the WRITE surface for managed invoices. A line-item
// matrix with live totals (mirroring the server's money math) → the engine API: "Save draft" creates a
// numberless draft; "Create & finalize" creates then reserves the gapless number. The read-only list
// (RecordsSurface) refreshes on success via the finalize/create hooks' invalidation.

import { useState } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { Plus, Trash2, Receipt, CheckCircle2, Download, Send } from 'lucide-react'
import { Button, Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle, Icon, Input, Label, Textarea, SimpleSelect } from '@nomik/ui'
import { extractApiErrorMessage } from '@/shared/api/extractError'
import { useFormatters, useLocalePrefs } from '@/shared/intl'
import { useCreateDraftInvoice, useFinalizeInvoice, useSendInvoice, useCreateEstimate, useConvertEstimate } from '../hooks/useInvoicing'
import { downloadInvoicePdf, type CreateInvoiceInput, type Invoice, type Estimate } from '../api/invoicingApi'
import { toMinor, lineAmountMinor, taxAmountMinor } from '../lib/invoiceMoney'

interface LineRow { id: string; description: string; qty: string; unitPrice: string; taxRate: string; date: string }

// The full ISO-4217 set (modern runtimes), narrowing to the three legacy codes only if Intl can't enumerate.
const CURRENCY_CODES = (Intl as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.('currency') ?? ['EUR', 'USD', 'GBP']
const CURRENCIES = CURRENCY_CODES.map((c) => ({ value: c, label: c }))

const newLine = (): LineRow => ({ id: crypto.randomUUID(), description: '', qty: '1', unitPrice: '', taxRate: '20', date: '' })
const numOr = (s: string, fallback = 0): number => { const n = parseFloat(s); return Number.isFinite(n) ? n : fallback }

export function InvoiceComposer({ wsId, open, onClose, onFinalized, mode = 'invoice' }: {
  wsId: string
  open: boolean
  onClose: () => void
  onFinalized?: (invoice: Invoice) => void
  mode?: 'invoice' | 'estimate'
}) {
  const isEstimate = mode === 'estimate'
  const fmt = useFormatters()
  const workingCurrency = useLocalePrefs().currency
  const [customerName, setCustomerName] = useState('')
  const [customerAddress, setCustomerAddress] = useState('')
  const [currency, setCurrency] = useState(workingCurrency)
  const [lines, setLines] = useState<LineRow[]>([newLine()])
  const [discount, setDiscount] = useState('')
  const [terms, setTerms] = useState('Net 30')
  const [dueInDays, setDueInDays] = useState('30')
  const [notes, setNotes] = useState('')

  const [finalized, setFinalized] = useState<Invoice | null>(null)
  const [estimateResult, setEstimateResult] = useState<Estimate | null>(null)
  const [downloading, setDownloading] = useState(false)
  const [recipient, setRecipient] = useState('')

  const navigate = useNavigate()
  const create = useCreateDraftInvoice(wsId)
  const finalize = useFinalizeInvoice(wsId)
  const sendMut = useSendInvoice(wsId)
  const createEstimateMut = useCreateEstimate(wsId)
  const convertMut = useConvertEstimate(wsId)
  const busy = create.isPending || finalize.isPending || createEstimateMut.isPending

  // live preview totals (minor units) — the server is authoritative; this just mirrors its math
  const computed = lines.map((l) => {
    const unitPriceMinor = toMinor(numOr(l.unitPrice))
    const amountMinor = lineAmountMinor(unitPriceMinor, numOr(l.qty))
    const taxMinor = taxAmountMinor(amountMinor, numOr(l.taxRate))
    return { amountMinor, taxMinor }
  })
  const subtotalMinor = computed.reduce((s, c) => s + c.amountMinor, 0)
  const taxTotalMinor = computed.reduce((s, c) => s + c.taxMinor, 0)
  const discountMinor = toMinor(numOr(discount))
  const totalMinor = subtotalMinor + taxTotalMinor - discountMinor

  const setLine = (id: string, patch: Partial<LineRow>) =>
    setLines((prev) => prev.map((l) => (l.id === id ? { ...l, ...patch } : l)))
  const addLine = () => setLines((prev) => [...prev, newLine()])
  const removeLine = (id: string) => setLines((prev) => (prev.length > 1 ? prev.filter((l) => l.id !== id) : prev))

  const reset = () => {
    setCustomerName(''); setCustomerAddress(''); setCurrency(workingCurrency); setLines([newLine()]); setDiscount(''); setTerms('Net 30'); setDueInDays('30'); setNotes(''); setFinalized(null); setEstimateResult(null); setRecipient('')
  }
  const close = () => { reset(); onClose() }

  const handleDownload = async () => {
    if (!finalized) return
    setDownloading(true)
    try { await downloadInvoicePdf(wsId, finalized.id, finalized.number ? `${finalized.number}.pdf` : 'invoice.pdf') }
    catch (err) { toast.error('Couldn’t download the PDF', { description: extractApiErrorMessage(err) }) }
    finally { setDownloading(false) }
  }

  const handleSend = async () => {
    if (!finalized) return
    if (!recipient.trim()) { toast.error('Enter a recipient email'); return }
    try { await sendMut.mutateAsync({ invoiceId: finalized.id, to: recipient.trim() }); toast.success(`Invoice sent to ${recipient.trim()}`); close() }
    catch (err) { toast.error('Couldn’t send the invoice', { description: extractApiErrorMessage(err) }) }
  }

  /** Validate + assemble the engine input, or null (with a toast) when invalid. */
  const buildInput = (): CreateInvoiceInput | null => {
    if (!customerName.trim()) { toast.error('Customer is required'); return null }
    const valid = lines.filter((l) => l.description.trim() && numOr(l.qty) > 0)
    if (valid.length === 0) { toast.error('Add at least one line with a description and quantity'); return null }
    return {
      currency,
      customerName: customerName.trim(),
      customerAddress: customerAddress.trim() || undefined,
      lines: valid.map((l) => ({
        description: l.description.trim(),
        quantity: numOr(l.qty),
        unitPriceMinor: toMinor(numOr(l.unitPrice)),
        taxRatePercent: l.taxRate.trim() ? numOr(l.taxRate) : undefined,
        date: l.date.trim() || undefined,
      })),
      discountMinor: discountMinor > 0 ? discountMinor : undefined,
      terms: terms.trim() || undefined,
      notes: notes.trim() || undefined,
      dueInDays: Math.max(0, Math.round(numOr(dueInDays, 30))),
    }
  }

  const saveDraft = async () => {
    const input = buildInput(); if (!input) return
    try { await create.mutateAsync(input); toast.success('Draft saved'); close() }
    catch (err) { toast.error('Couldn’t save draft', { description: extractApiErrorMessage(err) }) }
  }

  const createAndFinalize = async () => {
    const input = buildInput(); if (!input) return
    try {
      const draft = await create.mutateAsync(input)
      const final = await finalize.mutateAsync(draft.id)
      toast.success(`Invoice ${final.number} created`)
      onFinalized?.(final)
      setFinalized(final) // success state with a Download PDF action (don't close yet)
    } catch (err) {
      toast.error('Couldn’t create the invoice', { description: extractApiErrorMessage(err) })
    }
  }

  const saveEstimate = async () => {
    const input = buildInput(); if (!input) return
    try {
      const est = await createEstimateMut.mutateAsync(input)
      toast.success(`Estimate ${est.number} created`)
      setEstimateResult(est) // success state with a Convert action
    } catch (err) {
      toast.error('Couldn’t save the estimate', { description: extractApiErrorMessage(err) })
    }
  }

  const convertToInvoice = async () => {
    if (!estimateResult) return
    try {
      const { invoice } = await convertMut.mutateAsync(estimateResult.id)
      toast.success(`Invoice ${invoice.number} created from ${estimateResult.number}`)
      const id = invoice.id; close(); navigate(`/workspaces/${wsId}/finance/invoices/${id}`)
    } catch (err) {
      toast.error('Couldn’t convert the estimate', { description: extractApiErrorMessage(err) })
    }
  }

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) close() }}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><Icon icon={(finalized || estimateResult) ? CheckCircle2 : Receipt} size="sm" /> {estimateResult ? `Estimate ${estimateResult.number} created` : finalized ? `Invoice ${finalized.number} created` : (isEstimate ? 'New estimate' : 'New invoice')}</DialogTitle>
        </DialogHeader>

        {estimateResult ? (
          <div className="space-y-5 py-6 text-center">
            <p className="text-3xl font-semibold tabular-nums">{fmt.currencyMinor(estimateResult.totalMinor, estimateResult.currency)}</p>
            <p className="text-sm text-muted-foreground">{estimateResult.customerName}</p>
            <div className="flex justify-center gap-2">
              <Button onClick={convertToInvoice} disabled={convertMut.isPending}>{convertMut.isPending ? 'Converting…' : 'Convert to invoice'}</Button>
              <Button variant="outline" onClick={close}>Done</Button>
            </div>
          </div>
        ) : finalized ? (
          <div className="space-y-5 py-6 text-center">
            <p className="text-3xl font-semibold tabular-nums">{fmt.currencyMinor(finalized.totalMinor, finalized.currency)}</p>
            <p className="text-sm text-muted-foreground">{finalized.customerName} · due {finalized.dueDate ?? '—'}</p>
            <div className="flex justify-center gap-2">
              <Button onClick={handleDownload} disabled={downloading}><Icon icon={Download} size="xs" className="mr-1" /> {downloading ? 'Preparing…' : 'Download PDF'}</Button>
              <Button variant="outline" onClick={() => { const id = finalized.id; close(); navigate(`/workspaces/${wsId}/finance/invoices/${id}`) }}>View invoice</Button>
              <Button variant="outline" onClick={close}>Done</Button>
            </div>
            <div className="mx-auto flex max-w-sm items-center gap-2">
              <Input type="email" value={recipient} onChange={(e) => setRecipient(e.target.value)} placeholder="client@email.com" aria-label="Recipient email" />
              <Button variant="outline" onClick={handleSend} disabled={sendMut.isPending}><Icon icon={Send} size="xs" className="mr-1" /> {sendMut.isPending ? 'Sending…' : 'Email'}</Button>
            </div>
          </div>
        ) : (
        <>
        <div className="max-h-[60vh] space-y-4 overflow-y-auto pr-1">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="sm:col-span-2">
              <Label htmlFor="inv-customer">Customer</Label>
              <Input id="inv-customer" value={customerName} onChange={(e) => setCustomerName(e.target.value)} placeholder="Acme SARL" />
            </div>
            <div>
              <Label htmlFor="inv-currency">Currency</Label>
              <SimpleSelect id="inv-currency" value={currency} onValueChange={setCurrency} options={CURRENCIES} />
            </div>
            <div className="sm:col-span-3">
              <Label htmlFor="inv-customer-address">Customer address</Label>
              <Textarea id="inv-customer-address" value={customerAddress} onChange={(e) => setCustomerAddress(e.target.value)} rows={2} placeholder={'30 boulevard de Sebastopol\n75004 Paris, France'} />
            </div>
          </div>

          {/* line-item matrix */}
          <div className="space-y-2">
            <div className="hidden grid-cols-[1fr_7rem_3.5rem_5.5rem_3.5rem_5rem_1.5rem] gap-2 text-label-xs font-medium text-muted-foreground sm:grid">
              <span>Description</span><span>Date</span><span>Qty</span><span>Unit price</span><span>Tax %</span><span className="text-right">Amount</span><span />
            </div>
            {lines.map((l, i) => (
              <div key={l.id} className="grid grid-cols-[1fr_7rem_3.5rem_5.5rem_3.5rem_5rem_1.5rem] items-center gap-2">
                <Input value={l.description} onChange={(e) => setLine(l.id, { description: e.target.value })} placeholder="Consulting" aria-label={`Line ${i + 1} description`} />
                <Input type="date" value={l.date} onChange={(e) => setLine(l.id, { date: e.target.value })} aria-label={`Line ${i + 1} date`} />
                <Input value={l.qty} onChange={(e) => setLine(l.id, { qty: e.target.value })} inputMode="decimal" aria-label={`Line ${i + 1} quantity`} />
                <Input value={l.unitPrice} onChange={(e) => setLine(l.id, { unitPrice: e.target.value })} inputMode="decimal" placeholder="0.00" aria-label={`Line ${i + 1} unit price`} />
                <Input value={l.taxRate} onChange={(e) => setLine(l.id, { taxRate: e.target.value })} inputMode="decimal" aria-label={`Line ${i + 1} tax rate`} />
                <span className="text-right text-sm tabular-nums">{fmt.currencyMinor(computed[i].amountMinor, currency)}</span>
                <button type="button" onClick={() => removeLine(l.id)} className="text-muted-foreground hover:text-destructive disabled:opacity-30" disabled={lines.length <= 1} aria-label={`Remove line ${i + 1}`}>
                  <Icon icon={Trash2} size="xs" />
                </button>
              </div>
            ))}
            <Button type="button" variant="outline" size="sm" onClick={addLine}><Icon icon={Plus} size="xs" className="mr-1" /> Add line</Button>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div>
              <Label htmlFor="inv-discount">Discount</Label>
              <Input id="inv-discount" value={discount} onChange={(e) => setDiscount(e.target.value)} inputMode="decimal" placeholder="0.00" />
            </div>
            <div>
              <Label htmlFor="inv-terms">Terms</Label>
              <Input id="inv-terms" value={terms} onChange={(e) => setTerms(e.target.value)} placeholder="Net 30" />
            </div>
            <div>
              <Label htmlFor="inv-due">Net terms (days)</Label>
              <Input id="inv-due" value={dueInDays} onChange={(e) => setDueInDays(e.target.value)} inputMode="numeric" />
            </div>
          </div>

          <div>
            <Label htmlFor="inv-notes">Notes</Label>
            <Textarea id="inv-notes" value={notes} onChange={(e) => setNotes(e.target.value)} rows={2} placeholder="Shown on the invoice" />
          </div>

          {/* totals */}
          <div className="ml-auto w-full max-w-xs space-y-1 text-sm sm:w-64">
            <div className="flex justify-between text-muted-foreground"><span>Subtotal</span><span className="tabular-nums">{fmt.currencyMinor(subtotalMinor, currency)}</span></div>
            <div className="flex justify-between text-muted-foreground"><span>Tax</span><span className="tabular-nums">{fmt.currencyMinor(taxTotalMinor, currency)}</span></div>
            {discountMinor > 0 && <div className="flex justify-between text-muted-foreground"><span>Discount</span><span className="tabular-nums">−{fmt.currencyMinor(discountMinor, currency)}</span></div>}
            <div className="flex justify-between border-t border-border pt-1 font-semibold"><span>Total</span><span className="tabular-nums">{fmt.currencyMinor(totalMinor, currency)}</span></div>
          </div>
        </div>

        <DialogFooter>
          {isEstimate ? (
            <Button onClick={saveEstimate} disabled={busy}>{busy ? 'Working…' : 'Save estimate'}</Button>
          ) : (
            <>
              <Button variant="outline" onClick={saveDraft} disabled={busy}>Save draft</Button>
              <Button onClick={createAndFinalize} disabled={busy}>{busy ? 'Working…' : 'Create & finalize'}</Button>
            </>
          )}
        </DialogFooter>
        </>
        )}
      </DialogContent>
    </Dialog>
  )
}
