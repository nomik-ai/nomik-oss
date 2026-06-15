// 🔴 Invoice detail (INVOICING-ENGINE-SPEC P1/P2/P3) — the surface that acts on an EXISTING invoice:
// download PDF / Factur-X, record a payment, issue a credit note, void, send. Wires every engine endpoint
// into the UI. Reached at /finance/invoices/:invoiceId.

import { useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import { toast } from 'sonner'
import { ArrowLeft, Download, FileText, Send, Ban, Receipt } from 'lucide-react'
import { Button, Card, CardContent, Icon, Input, Label, PageHeader } from '@nomik/ui'
import { WorkspaceShell } from '@/features/workspaces/components/WorkspaceShell'
import { extractApiErrorMessage } from '@/shared/api/extractError'
import { useFormatters } from '@/shared/intl'
import { useInvoice, useRecordPaymentMut, useIssueCreditNote, useVoidInvoiceMut, useSendInvoice } from '../hooks/useInvoicing'
import { downloadInvoicePdf } from '../api/invoicingApi'
import { toMinor } from '../lib/invoiceMoney'

const numOr = (s: string, f = 0) => { const n = parseFloat(s); return Number.isFinite(n) ? n : f }
const STATUS_TONE: Record<string, string> = {
  draft: 'bg-muted text-muted-foreground', finalized: 'bg-primary/15 text-primary', sent: 'bg-primary/15 text-primary',
  viewed: 'bg-primary/15 text-primary', partial: 'bg-signature/20 text-signature', paid: 'bg-success-tint text-success',
  overdue: 'bg-destructive-tint text-destructive', void: 'bg-muted text-muted-foreground line-through',
}

export function InvoiceDetailPage() {
  const { wsId = '', invoiceId = '' } = useParams()
  const navigate = useNavigate()
  const fmt = useFormatters()
  const { data: invoice, isLoading, isError } = useInvoice(wsId, invoiceId)

  const payMut = useRecordPaymentMut(wsId)
  const creditMut = useIssueCreditNote(wsId)
  const voidMut = useVoidInvoiceMut(wsId)
  const sendMut = useSendInvoice(wsId)

  const [payAmount, setPayAmount] = useState('')
  const [creditAmount, setCreditAmount] = useState('')
  const [creditReason, setCreditReason] = useState('')
  const [recipient, setRecipient] = useState('')

  const cur = invoice?.currency ?? 'EUR'
  const download = async (variant: 'pdf' | 'facturx') => {
    try { await downloadInvoicePdf(wsId, invoiceId, `${invoice?.number ?? 'invoice'}${variant === 'facturx' ? '.facturx' : ''}.pdf`, variant) }
    catch (err) { toast.error('Download failed', { description: extractApiErrorMessage(err) }) }
  }
  const recordPayment = () => {
    const amt = toMinor(numOr(payAmount)); if (amt <= 0) { toast.error('Enter a payment amount'); return }
    payMut.mutate({ invoiceId, amountMinor: amt, method: 'bank_transfer' }, {
      onSuccess: () => { setPayAmount(''); toast.success('Payment recorded') },
      onError: (err) => toast.error('Couldn’t record payment', { description: extractApiErrorMessage(err) }),
    })
  }
  const issueCredit = () => {
    const amt = toMinor(numOr(creditAmount)); if (amt <= 0) { toast.error('Enter a credit amount'); return }
    creditMut.mutate({ invoiceId, amountMinor: amt, reason: creditReason.trim() || undefined }, {
      onSuccess: (r) => { setCreditAmount(''); setCreditReason(''); toast.success(`Credit note ${r.creditNote.number} issued`) },
      onError: (err) => toast.error('Couldn’t issue credit note', { description: extractApiErrorMessage(err) }),
    })
  }
  const voidInvoice = () => {
    voidMut.mutate(invoiceId, {
      onSuccess: () => toast.success('Invoice voided'),
      onError: (err) => toast.error('Couldn’t void', { description: extractApiErrorMessage(err) }),
    })
  }
  const send = () => {
    if (!recipient.trim()) { toast.error('Enter a recipient email'); return }
    sendMut.mutate({ invoiceId, to: recipient.trim() }, {
      onSuccess: () => { setRecipient(''); toast.success('Invoice sent') },
      onError: (err) => toast.error('Couldn’t send', { description: extractApiErrorMessage(err) }),
    })
  }

  return (
    <WorkspaceShell subpath="finance">
      <div className="overflow-y-auto">
        <div className="mx-auto w-full max-w-3xl px-4 py-8 sm:px-6">
          <button onClick={() => navigate(`/workspaces/${wsId}/finance`)} className="mb-3 flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
            <Icon icon={ArrowLeft} size="xs" /> Finance
          </button>

          {isLoading && <p className="text-sm text-muted-foreground">Loading…</p>}
          {isError && <p className="text-sm text-destructive">Couldn’t load this invoice.</p>}

          {invoice && (
            <>
              <PageHeader icon={Receipt} title={invoice.number ?? 'Draft invoice'} description={`${invoice.customerName} · issued ${invoice.issueDate ?? '—'} · due ${invoice.dueDate ?? '—'}`} />
              <div className="mb-4">
                <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-label-xs font-semibold capitalize ${STATUS_TONE[invoice.status] ?? 'bg-muted text-muted-foreground'}`}>{invoice.status}</span>
              </div>

              {/* line items + totals */}
              <Card>
                <CardContent className="p-4">
                  <table className="w-full text-sm">
                    <thead><tr className="text-label-xs text-muted-foreground"><th className="text-left font-medium">Description</th><th className="text-right font-medium">Qty</th><th className="text-right font-medium">Unit</th><th className="text-right font-medium">Amount</th></tr></thead>
                    <tbody>
                      {invoice.lines.map((l) => (
                        <tr key={l.id} className="border-t border-border"><td className="py-1.5">{l.description}</td><td className="text-right tabular-nums">{l.quantity}</td><td className="text-right tabular-nums">{fmt.currencyMinor(l.unitPriceMinor, cur)}</td><td className="text-right tabular-nums">{fmt.currencyMinor(l.amountMinor, cur)}</td></tr>
                      ))}
                    </tbody>
                  </table>
                  <div className="ml-auto mt-3 w-full max-w-[16rem] space-y-1 text-sm">
                    <div className="flex justify-between text-muted-foreground"><span>Subtotal</span><span className="tabular-nums">{fmt.currencyMinor(invoice.subtotalMinor, cur)}</span></div>
                    <div className="flex justify-between text-muted-foreground"><span>Tax</span><span className="tabular-nums">{fmt.currencyMinor(invoice.taxTotalMinor, cur)}</span></div>
                    {invoice.discountMinor > 0 && <div className="flex justify-between text-muted-foreground"><span>Discount</span><span className="tabular-nums">−{fmt.currencyMinor(invoice.discountMinor, cur)}</span></div>}
                    <div className="flex justify-between border-t border-border pt-1 font-semibold"><span>Total</span><span className="tabular-nums">{fmt.currencyMinor(invoice.totalMinor, cur)}</span></div>
                    {invoice.amountPaidMinor > 0 && <div className="flex justify-between text-muted-foreground"><span>Paid</span><span className="tabular-nums">−{fmt.currencyMinor(invoice.amountPaidMinor, cur)}</span></div>}
                    <div className="flex justify-between font-semibold"><span>Balance due</span><span className="tabular-nums">{fmt.currencyMinor(invoice.balanceDueMinor, cur)}</span></div>
                  </div>
                </CardContent>
              </Card>

              {/* payments */}
              {invoice.payments.length > 0 && (
                <Card className="mt-4"><CardContent className="p-4">
                  <p className="mb-2 text-sm font-semibold">Payments</p>
                  {invoice.payments.map((p) => (
                    <div key={p.id} className="flex justify-between border-t border-border py-1.5 text-sm first:border-0"><span className="text-muted-foreground">{p.paidAt ?? '—'} · {p.method ?? 'payment'}{p.status && p.status !== 'cleared' ? ` (${p.status})` : ''}</span><span className="tabular-nums">{fmt.currencyMinor(p.amountMinor, cur)}</span></div>
                  ))}
                </CardContent></Card>
              )}

              {/* documents */}
              <Card className="mt-4"><CardContent className="flex flex-wrap gap-2 p-4">
                <Button variant="outline" size="sm" onClick={() => download('pdf')}><Icon icon={Download} size="xs" className="mr-1" /> PDF</Button>
                <Button variant="outline" size="sm" onClick={() => download('facturx')}><Icon icon={FileText} size="xs" className="mr-1" /> Factur-X</Button>
              </CardContent></Card>

              {/* actions — hidden on void */}
              {invoice.status !== 'void' && (
                <Card className="mt-4"><CardContent className="space-y-4 p-4">
                  <div>
                    <Label htmlFor="d-pay">Record a payment ({cur})</Label>
                    <div className="mt-1 flex gap-2"><Input id="d-pay" value={payAmount} onChange={(e) => setPayAmount(e.target.value)} inputMode="decimal" placeholder="0.00" className="max-w-[10rem]" /><Button size="sm" onClick={recordPayment} disabled={payMut.isPending}>Record</Button></div>
                  </div>
                  <div>
                    <Label htmlFor="d-send">Email the invoice</Label>
                    <div className="mt-1 flex gap-2"><Input id="d-send" type="email" value={recipient} onChange={(e) => setRecipient(e.target.value)} placeholder="client@email.com" className="max-w-[16rem]" /><Button size="sm" variant="outline" onClick={send} disabled={sendMut.isPending}><Icon icon={Send} size="xs" className="mr-1" /> Send</Button></div>
                  </div>
                  <div>
                    <Label htmlFor="d-credit">Issue a credit note ({cur})</Label>
                    <div className="mt-1 flex flex-wrap gap-2"><Input id="d-credit" value={creditAmount} onChange={(e) => setCreditAmount(e.target.value)} inputMode="decimal" placeholder="0.00" className="max-w-[10rem]" /><Input value={creditReason} onChange={(e) => setCreditReason(e.target.value)} placeholder="Reason (optional)" className="max-w-[16rem]" /><Button size="sm" variant="outline" onClick={issueCredit} disabled={creditMut.isPending}>Credit</Button></div>
                  </div>
                  {invoice.amountPaidMinor === 0 && (
                    <div><Button size="sm" variant="outline" className="text-destructive" onClick={voidInvoice} disabled={voidMut.isPending}><Icon icon={Ban} size="xs" className="mr-1" /> Void invoice</Button></div>
                  )}
                </CardContent></Card>
              )}
            </>
          )}
        </div>
      </div>
    </WorkspaceShell>
  )
}
