import { useState } from 'react'
import { Link, useNavigate } from 'react-router'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { ArrowLeft, AlertTriangle } from 'lucide-react'
import { workspaceApi } from '../api/workspaceApi'
import { extractApiErrorMessage } from '@/shared/api/extractError'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { useWorkspaceId } from '../hooks/useWorkspacePath'
import { Button, Card, CardContent, CardDescription, CardHeader, CardTitle, Field, Icon, Input, Label, LoadingState, Spinner, StateBanner } from '@nomik/ui'
import { Alert, AlertDescription } from '@nomik/ui'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger,
} from '@nomik/ui'
import type { Workspace } from '@/shared/types/workspace'
import { useFormatters } from '@/shared/intl'

// Workspace-management surface: rename + danger zone (archive + GDPR erase).
// D49 — workspace deletion is two distinct primitives:
//   1. Archive (soft, REVERSIBLE) — sets is_archived=true.
//   2. Destroy permanently (GDPR right-to-erasure, DESTRUCTIVE) — drops all 3
//      planes (PG + NATS + files), D16 human-only floor (typed-confirm).
export function WorkspaceManagePage() {
  const id = useWorkspaceId()
  const { data: workspace, isLoading, isError } = useQuery({
    queryKey: ['workspace', id],
    queryFn: () => workspaceApi.getWorkspaceById(id),
    enabled: !!id,
  })

  return (
    <div className="space-y-6">
      <Button variant="ghost" size="sm" asChild>
        <Link to="/workspaces">
          <Icon icon={ArrowLeft} className="mr-2" />
          All workspaces
        </Link>
      </Button>

      {isLoading && <LoadingState label="Loading workspace…" block />}
      {isError && <StateBanner tone="error" title="Workspace not found" body="This workspace may have been deleted or you may not have access." />}

      {workspace && (
        <>
          <RenameCard workspace={workspace} />

          <DangerZone workspace={workspace} />
        </>
      )}
    </div>
  )
}

// P1-19 — the rename form the page header always claimed ("rename + danger zone") but never rendered;
// the name was read-only. Inline mutation off the existing workspaceApi.updateWorkspace (PUT
// /v1/workspaces/:id). Invalidates the page query + the roster the nav/breadcrumb derive from.
function RenameCard({ workspace }: { workspace: Workspace }) {
  const fmt = useFormatters()
  const queryClient = useQueryClient()
  const [name, setName] = useState(workspace.name)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)

  const rename = useMutation({
    mutationFn: (newName: string) => workspaceApi.updateWorkspace(workspace.id, { name: newName }),
    onSuccess: () => {
      setError(null)
      setSaved(true)
      void queryClient.invalidateQueries({ queryKey: ['workspace', workspace.id] })
      void queryClient.invalidateQueries({ queryKey: ['my-workspaces'] }) // nav/breadcrumb roster
    },
    onError: (err: unknown) => { setSaved(false); setError(extractApiErrorMessage(err)) },
  })

  const trimmed = name.trim()
  const dirty = trimmed.length > 0 && trimmed !== workspace.name

  return (
    <Card>
      <CardHeader>
        <CardTitle>Workspace</CardTitle>
        <CardDescription>Rename this workspace — the change is visible to everyone in it.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        <Field>
          <Label htmlFor="ws-name">Name</Label>
          <div className="flex items-center gap-2">
            <Input
              id="ws-name"
              value={name}
              maxLength={120}
              onChange={(e) => { setName(e.target.value); setSaved(false); setError(null) }}
              onKeyDown={(e) => { if (e.key === 'Enter' && dirty) rename.mutate(trimmed) }}
            />
            <Button onClick={() => rename.mutate(trimmed)} disabled={!dirty || rename.isPending}>
              {rename.isPending ? <Spinner size="sm" /> : 'Save'}
            </Button>
          </div>
        </Field>
        {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
        {saved && !dirty && <p className="text-muted-foreground">Saved.</p>}
        {workspace.description && <Row label="Description" value={workspace.description} />}
        <Row label="Type" value={workspace.type} />
        <Row label="Created" value={workspace.createdAt ? fmt.instant(workspace.createdAt) : '—'} />
      </CardContent>
    </Card>
  )
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex gap-3">
      <span className="text-muted-foreground w-28">{label}</span>
      <span className="font-medium">{value}</span>
    </div>
  )
}

function DangerZone({ workspace }: { workspace: Workspace }) {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  // workspace-web's store shim derives `currentWorkspace` from the active-id URL
  // param + roster; it does not expose console's `fetchWorkspaces` /
  // `setCurrentWorkspace` mutators. After a delete we refresh the roster by
  // invalidating its query (`['my-workspaces']`) and navigate back to the picker.
  const { currentWorkspace } = useWorkspaceStore()

  const [archiveOpen, setArchiveOpen] = useState(false)
  const [destroyOpen, setDestroyOpen] = useState(false)
  const [confirmName, setConfirmName] = useState('')
  const [archiveError, setArchiveError] = useState<string | null>(null)
  const [destroyError, setDestroyError] = useState<string | null>(null)

  const onSuccess = async () => {
    // The deleted workspace is the one we're on; whether or not it's also the
    // globally-active workspace, sending the user to the picker + invalidating
    // the roster drops it from the list.
    void currentWorkspace
    await queryClient.invalidateQueries({ queryKey: ['my-workspaces'] })
    setArchiveOpen(false)
    setDestroyOpen(false)
    setConfirmName('')
    setArchiveError(null)
    setDestroyError(null)
    navigate('/workspaces', { replace: true })
  }

  const archive = useMutation({
    mutationFn: () => workspaceApi.archiveWorkspace(workspace.id),
    onSuccess,
    meta: { silentError: true },
    onError: (err: unknown) => setArchiveError(extractApiErrorMessage(err)),
  })

  const destroy = useMutation({
    mutationFn: () => workspaceApi.eraseWorkspace(workspace.id),
    onSuccess,
    meta: { silentError: true },
    onError: (err: unknown) => setDestroyError(extractApiErrorMessage(err)),
  })

  const phraseMatches = confirmName.trim() === workspace.name

  return (
    <Card className="border-destructive/40">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-destructive">
          <Icon icon={AlertTriangle} aria-hidden="true" />
          Danger zone
        </CardTitle>
        <CardDescription>
          Two primitives, very different consequences. <span className="font-medium">Archive</span> hides this
          workspace and pauses agents — recoverable. <span className="font-medium">Destroy permanently</span>{' '}
          drops every PG row, NATS stream, and file scoped to{' '}
          <span className="font-medium">{workspace.name}</span> — no undo.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex items-start justify-between gap-4 border-b border-border/40 pb-4">
          <div className="text-sm">
            <div className="font-medium">Archive</div>
            <div className="text-muted-foreground">
              Hides the workspace from your list and pauses its agents. The data stays on disk and
              can be restored. Use this when you're done for now but might come back.
            </div>
          </div>
          <AlertDialog
            open={archiveOpen}
            onOpenChange={(next) => {
              if (archive.isPending) return
              setArchiveOpen(next)
              if (!next) setArchiveError(null)
            }}
          >
            <AlertDialogTrigger asChild>
              <Button variant="outline">Archive…</Button>
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>Archive {workspace.name}?</AlertDialogTitle>
                <AlertDialogDescription>
                  The workspace will be hidden and its agents paused. You can restore it from your
                  archived workspaces later. Data is preserved.
                </AlertDialogDescription>
              </AlertDialogHeader>
              {archiveError && (
                <Alert variant="destructive">
                  <AlertDescription>{archiveError}</AlertDescription>
                </Alert>
              )}
              <AlertDialogFooter>
                <AlertDialogCancel disabled={archive.isPending}>Cancel</AlertDialogCancel>
                <AlertDialogAction
                  onClick={(e) => { e.preventDefault(); if (!archive.isPending) archive.mutate() }}
                  disabled={archive.isPending}
                >
                  {archive.isPending && <Spinner size="sm" className="mr-2" />}
                  Archive workspace
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </div>

        <div className="flex items-start justify-between gap-4">
          <div className="text-sm">
            <div className="font-medium text-destructive">Destroy permanently (GDPR)</div>
            <div className="text-muted-foreground">
              Right-to-erasure per PRODUCT-TRUST-AND-GOVERNANCE §sovereignty. Drops all 3 planes —
              PG rows, NATS account/streams/KV, and the per-workspace file tree. Irreversible.
            </div>
          </div>
          <AlertDialog
            open={destroyOpen}
            onOpenChange={(next) => {
              if (destroy.isPending) return
              setDestroyOpen(next)
              if (!next) { setConfirmName(''); setDestroyError(null) }
            }}
          >
            <AlertDialogTrigger asChild>
              <Button variant="destructive">Destroy permanently…</Button>
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle className="flex items-center gap-2 text-destructive">
                  <Icon icon={AlertTriangle} size="md" aria-hidden="true" />
                  Destroy {workspace.name}?
                </AlertDialogTitle>
                <AlertDialogDescription>
                  Per GDPR right-to-erasure (PRODUCT-TRUST-AND-GOVERNANCE §sovereignty), this drops
                  every PG row, NATS stream, KV, and file scoped to{' '}
                  <span className="font-medium text-foreground">{workspace.name}</span>. No undo.
                </AlertDialogDescription>
              </AlertDialogHeader>
              {destroyError && (
                <Alert variant="destructive">
                  <AlertDescription>{destroyError}</AlertDescription>
                </Alert>
              )}
              <Field>
                <Label htmlFor="confirm-name">
                  Type <span className="font-mono">{workspace.name}</span> to confirm
                </Label>
                <Input
                  id="confirm-name"
                  value={confirmName}
                  onChange={(e) => setConfirmName(e.target.value)}
                  placeholder={workspace.name}
                  autoComplete="off"
                  disabled={destroy.isPending}
                />
              </Field>
              <AlertDialogFooter>
                <AlertDialogCancel disabled={destroy.isPending}>Cancel</AlertDialogCancel>
                <AlertDialogAction
                  onClick={(e) => {
                    e.preventDefault()
                    if (phraseMatches && !destroy.isPending) destroy.mutate()
                  }}
                  disabled={!phraseMatches || destroy.isPending}
                  className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
                >
                  {destroy.isPending && <Spinner size="sm" className="mr-2" />}
                  Destroy this workspace forever
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </div>
      </CardContent>
    </Card>
  )
}
