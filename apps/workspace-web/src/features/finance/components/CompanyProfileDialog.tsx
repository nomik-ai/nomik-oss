// 🔴 Company profile (INVOICING-ENGINE-SPEC §16) — the seller-identity + branding surface. Sets the
// "from" half of every invoice: logo, legal name, tagline, address, tax/registration ids, contact and
// bank details. The renderer reads this profile to brand the PDF + Factur-X; agents inherit it on send.
// The logo is uploaded as raw bytes (stored server-side); the text fields PATCH the profile row.

import { useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { Building2, Upload, Trash2, ImageOff } from 'lucide-react'
import { Button, Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle, Icon, Input, Label, Textarea } from '@nomik/ui'
import { extractApiErrorMessage } from '@/shared/api/extractError'
import { useCompanyProfile, useUpdateCompanyProfile, useUploadCompanyLogo, useDeleteCompanyLogo } from '../hooks/useInvoicing'
import { fetchCompanyLogoObjectUrl, type CompanyProfile, type CompanyProfilePatch } from '../api/invoicingApi'

const MAX_LOGO_BYTES = 3 * 1024 * 1024
const LOGO_TYPES = ['image/png', 'image/jpeg']

type Form = Record<keyof CompanyProfilePatch, string>
const EMPTY: Form = {
  legalName: '', description: '', address: '', countryCode: '', vatId: '', registrationNumber: '',
  email: '', phone: '', website: '', accountHolder: '', bankName: '', iban: '', swiftBic: '',
}
const fromProfile = (p?: CompanyProfile): Form => {
  const f = { ...EMPTY }
  if (p) for (const k of Object.keys(EMPTY) as (keyof Form)[]) f[k] = (p[k] as string | null) ?? ''
  return f
}

export function CompanyProfileDialog({ wsId, open, onClose }: { wsId: string; open: boolean; onClose: () => void }) {
  const { data: profile } = useCompanyProfile(wsId)
  const updateMut = useUpdateCompanyProfile(wsId)
  const uploadMut = useUploadCompanyLogo(wsId)
  const deleteLogoMut = useDeleteCompanyLogo(wsId)

  const [form, setForm] = useState<Form>(EMPTY)
  const [stagedFile, setStagedFile] = useState<File | null>(null)
  const [removeLogo, setRemoveLogo] = useState(false)
  const [existingLogoUrl, setExistingLogoUrl] = useState<string | null>(null)

  // Seed the form from the stored profile each time the dialog opens.
  useEffect(() => {
    if (open) { setForm(fromProfile(profile)); setStagedFile(null); setRemoveLogo(false) }
  }, [open, profile])

  // Load the existing logo (authed blob → object URL) for preview while open.
  useEffect(() => {
    if (!open || !profile?.hasLogo) { setExistingLogoUrl(null); return }
    let url: string | null = null
    let alive = true
    fetchCompanyLogoObjectUrl(wsId).then((u) => { if (alive) { url = u; setExistingLogoUrl(u) } }).catch(() => undefined)
    return () => { alive = false; if (url) URL.revokeObjectURL(url) }
  }, [open, wsId, profile?.hasLogo, profile?.logoMime])

  const stagedUrl = useMemo(() => (stagedFile ? URL.createObjectURL(stagedFile) : null), [stagedFile])
  useEffect(() => () => { if (stagedUrl) URL.revokeObjectURL(stagedUrl) }, [stagedUrl])
  const previewUrl = stagedUrl ?? (removeLogo ? null : existingLogoUrl)

  const set = (k: keyof Form, v: string) => setForm((prev) => ({ ...prev, [k]: v }))

  const onPickFile = (file: File | undefined) => {
    if (!file) return
    if (!LOGO_TYPES.includes(file.type)) { toast.error('Logo must be a PNG or JPEG'); return }
    if (file.size > MAX_LOGO_BYTES) { toast.error('Logo must be 3 MB or smaller'); return }
    setStagedFile(file); setRemoveLogo(false)
  }

  const busy = updateMut.isPending || uploadMut.isPending || deleteLogoMut.isPending

  const save = async () => {
    try {
      if (stagedFile) await uploadMut.mutateAsync(stagedFile)
      else if (removeLogo && profile?.hasLogo) await deleteLogoMut.mutateAsync()
      // Send every field (empty string → null clears it) so the form is the source of truth.
      const patch: CompanyProfilePatch = {}
      for (const k of Object.keys(EMPTY) as (keyof Form)[]) patch[k] = form[k].trim() === '' ? null : form[k].trim()
      await updateMut.mutateAsync(patch)
      toast.success('Company profile saved')
      onClose()
    } catch (err) {
      toast.error('Couldn’t save the company profile', { description: extractApiErrorMessage(err) })
    }
  }

  const field = (k: keyof Form, label: string, placeholder?: string) => (
    <div>
      <Label htmlFor={`cp-${k}`}>{label}</Label>
      <Input id={`cp-${k}`} value={form[k]} onChange={(e) => set(k, e.target.value)} placeholder={placeholder} />
    </div>
  )

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><Icon icon={Building2} size="sm" /> Company profile</DialogTitle>
        </DialogHeader>

        <div className="max-h-[64vh] space-y-5 overflow-y-auto pr-1">
          {/* logo */}
          <div className="flex items-center gap-4">
            <div className="flex h-20 w-32 shrink-0 items-center justify-center overflow-hidden rounded-md border border-border bg-muted/40">
              {previewUrl
                ? <img src={previewUrl} alt="Company logo" className="max-h-full max-w-full object-contain" />
                : <Icon icon={ImageOff} size="sm" className="text-muted-foreground" />}
            </div>
            <div className="space-y-2">
              <p className="text-label-xs text-muted-foreground">Logo — PNG or JPEG, up to 3 MB. Shown top-left on the invoice.</p>
              <div className="flex gap-2">
                <label className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-border px-2.5 py-1.5 text-sm hover:bg-muted">
                  <Icon icon={Upload} size="xs" /> {previewUrl ? 'Replace' : 'Upload'}
                  {/* eslint-disable-next-line no-restricted-syntax -- native file picker; <Input> can't render type="file" */}
                  <input type="file" accept="image/png,image/jpeg" className="hidden" onChange={(e) => onPickFile(e.target.files?.[0])} />
                </label>
                {previewUrl && (
                  <Button type="button" variant="outline" size="sm" onClick={() => { setStagedFile(null); setRemoveLogo(true) }}>
                    <Icon icon={Trash2} size="xs" className="mr-1" /> Remove
                  </Button>
                )}
              </div>
            </div>
          </div>

          {/* identity */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {field('legalName', 'Company name', 'Mako Innovations Ltd')}
            {field('description', 'Tagline', 'Boutique consulting')}
          </div>
          <div>
            <Label htmlFor="cp-address">Address</Label>
            <Textarea id="cp-address" value={form.address} onChange={(e) => set('address', e.target.value)} rows={3} placeholder={'Cactus Lane, Sottise\nGrand Baie\nMauritius'} />
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            {field('countryCode', 'Country code', 'MU')}
            {field('vatId', 'VAT ID')}
            {field('registrationNumber', 'Company number', 'BRN C25226246')}
          </div>

          {/* contact */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            {field('email', 'Email')}
            {field('phone', 'Phone')}
            {field('website', 'Website')}
          </div>

          {/* bank */}
          <div>
            <p className="mb-2 text-label-xs font-medium text-muted-foreground">Bank details — shown on the invoice for wire payment.</p>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {field('accountHolder', 'Account holder')}
              {field('bankName', 'Bank name')}
              {field('iban', 'IBAN')}
              {field('swiftBic', 'SWIFT / BIC')}
            </div>
          </div>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button onClick={save} disabled={busy}>{busy ? 'Saving…' : 'Save profile'}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
