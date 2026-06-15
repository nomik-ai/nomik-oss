import { useState } from 'react'
import { useMutation } from '@tanstack/react-query'
import { AlertTriangle, Download, Trash2 } from 'lucide-react'
import {
  Alert, AlertDescription,
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger,
  Button,
  Card, CardContent, CardDescription, CardHeader, CardTitle,
  Icon, Input, Spinner,
} from '@nomik/ui'
import { meApi } from '../api/meApi'
import { extractApiErrorMessage } from '@/shared/api/extractError'

// Personal-scope right-to-export + right-to-erasure (D16 floor).
// Workspaces have their own export/erase under that workspace's danger zone;
// these are YOUR data only (profile, sessions, personal default).
export function GdprControlsCard() {
  return (
    <Card className="border-destructive/40">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-destructive">
          <Icon icon={AlertTriangle} aria-hidden="true" /> GDPR controls
        </CardTitle>
        <CardDescription>
          Personal-scope right-to-export and right-to-erasure. Workspaces you own have their own
          export/erase under that workspace's danger zone — these are <em>your</em> data only
          (profile, sessions, personal default).
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <ExportButton />
        <EraseButton />
      </CardContent>
    </Card>
  )
}

function ExportButton() {
  const [error, setError] = useState<string | null>(null)
  const mutation = useMutation({
    mutationFn: () => meApi.exportPersonal(),
    onSuccess: (data) => {
      setError(null)
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `nomik-personal-export-${new Date().toISOString()}.json`
      a.click()
      URL.revokeObjectURL(url)
    },
    meta: { silentError: true },
    onError: (err) => setError(extractApiErrorMessage(err)),
  })
  return (
    <div className="flex items-start justify-between gap-4 border-b border-border/40 pb-3">
      <div className="text-sm">
        <div className="font-medium">Export my personal data</div>
        <div className="text-muted-foreground">Downloads a JSON snapshot of your profile + personal default.</div>
        {error && <Alert variant="destructive" className="mt-2"><AlertDescription>{error}</AlertDescription></Alert>}
      </div>
      <Button variant="outline" onClick={() => mutation.mutate()} disabled={mutation.isPending}>
        {mutation.isPending && <Spinner size="sm" className="mr-2" />}
        <Icon icon={Download} className="mr-2" aria-hidden="true" /> Export
      </Button>
    </div>
  )
}

function EraseButton() {
  const [open, setOpen] = useState(false)
  const [confirm, setConfirm] = useState('')
  const [error, setError] = useState<string | null>(null)
  const mutation = useMutation({
    mutationFn: () => meApi.erasePersonal(),
    onSuccess: () => {
      // After erase the session is gone too; bounce to login.
      window.location.assign('/login')
    },
    meta: { silentError: true },
    onError: (err) => setError(extractApiErrorMessage(err)),
  })
  const phraseMatches = confirm.trim().toUpperCase() === 'DELETE MY ACCOUNT'
  return (
    <div className="flex items-start justify-between gap-4">
      <div className="text-sm">
        <div className="font-medium text-destructive">Erase my account</div>
        <div className="text-muted-foreground">
          Drops your profile, sessions, and personal default. Workspaces you co-own are not deleted —
          you're removed from membership; D7 last-owner floor applies (an owner who is the last owner
          must hand off first).
        </div>
      </div>
      <AlertDialog open={open} onOpenChange={(next) => { if (mutation.isPending) return; setOpen(next); if (!next) { setConfirm(''); setError(null) } }}>
        <AlertDialogTrigger asChild>
          <Button variant="destructive">
            <Icon icon={Trash2} size="sm" className="mr-2" /> Erase account…
          </Button>
        </AlertDialogTrigger>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle className="flex items-center gap-2 text-destructive">
              <Icon icon={AlertTriangle} size="md" aria-hidden="true" /> Erase your account?
            </AlertDialogTitle>
            <AlertDialogDescription>
              Per GDPR right-to-erasure. This action is irreversible. Type{' '}
              <span className="font-mono">DELETE MY ACCOUNT</span> to confirm.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
          <Input
            id="erase-account-confirm"
            aria-label="Type the confirmation phrase to erase"
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
            placeholder="DELETE MY ACCOUNT"
            autoComplete="off"
            disabled={mutation.isPending}
          />
          <AlertDialogFooter>
            <AlertDialogCancel disabled={mutation.isPending}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => { e.preventDefault(); if (phraseMatches && !mutation.isPending) mutation.mutate() }}
              disabled={!phraseMatches || mutation.isPending}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {mutation.isPending && <Spinner size="sm" className="mr-2" />}
              Erase forever
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
