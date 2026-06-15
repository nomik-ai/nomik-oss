// next-UX records-plane B2 · U4 (UX-SPEC §8, revised 2026-06-12) — the record detail, Notion-style:
//   • RecordDetailDrawer — the SIDE PEEK: a non-modal panel docked to the right edge of the viewport.
//     The list stays visible AND interactive behind it (clicking another row switches the peek);
//     Esc or ✕ closes; an expand affordance (when the host passes onExpand) goes full page.
//   • RecordFullView — the FULL PAGE: rendered in place of the surface (same route, `?rv=full`),
//     a single centered scroll column — title · every field · links · activity.
// Two sections shared by both:
//   • Details  — EVERY field (full schema, incl. the non-promoted ones the list/table can't reach),
//                click-to-edit via the U1 CellEditor + read-merge-write.
//   • Activity — the §2.4 record_event timeline (created/updated/comment) with actor names resolved
//                server-side (never a UUID), plus a comment composer. This is also U3's provenance
//                + timeline surface.
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { toast } from 'sonner'
import { Button, cn, Separator, Skeleton, StateBanner, Switch, Textarea, TooltipHint } from '@nomik/ui'
import { ArrowLeft, Bot, Link2, Maximize2, MessageSquare, Paperclip, PanelRight, PencilLine, Plus, Undo2, User, X } from 'lucide-react'
import { extractApiErrorMessage } from '@/shared/api/extractError'
import { renderFieldCell } from '../lib/fieldCell'
import { CellEditor } from '../lib/fieldEditor'
import { RelationEditor, type RelationLink } from './RelationEditor'
import { formatJsonForEdit, parseJsonInput } from '../lib/fieldEdit'
import { formatDateTime, formatFieldValue, rowCurrency } from '@/shared/records-view/fieldFormat'
import { MarkdownPreview } from '@/features/workspace/components/MarkdownPreview'
import { fsApi } from '@/features/workspace/api/fs-api'
import { pickTitleField } from '@/shared/records-view/recordViews'
import { useRecord, useRecordEvents, useAddComment, useUpdateRecord, useRevokeRecordEvent } from '../hooks/useRecords'
import { RecordLinksSection } from './RecordLinksSection'
import type { FieldDef, ObjectType, RecordEvent } from '../api/types'

// ── The side peek ─────────────────────────────────────────────────────────────
export function RecordDetailDrawer({ wsId, type, recordId, onClose, onExpand }: {
  wsId: string; type: ObjectType; recordId: string; onClose: () => void
  /** When given, the peek offers "Open as full page" (the host owns the mode switch). */
  onExpand?: () => void
}) {
  const { data: rec, isLoading, isError } = useRecord(wsId, type.key, recordId)
  // Pass `fields` (no active filters) — a peek edit keeps narrowed list caches behind it clean
  // (#9 eviction), but stays toast-silent: the next focus refetch confirms.
  const { mutate: mutateRecord } = useUpdateRecord(wsId, type.key, { fields: type.fields })
  const onCommit = (field: string, value: unknown) =>
    mutateRecord({ id: recordId, field, value }, { onError: (err) => toast.error('Couldn’t save', { description: extractApiErrorMessage(err) }) })

  const titleField = pickTitleField(type.fields)
  const title = rec && titleField ? String(rec.fields[titleField.key] ?? '') : ''

  // Non-modal: no focus trap, no backdrop — the grid behind stays live (that's the point of a peek).
  // Esc closes, except (a) while typing in an editor (its own Escape wins) and (b) when the key is
  // aimed at ANOTHER layer — a modal dialog or popover stacked above the peek consumes Esc alone.
  const panelRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => { panelRef.current?.focus() }, [recordId])
  // Restore focus to the invoker on close — standard dialog a11y even for a non-modal panel; a
  // detached invoker (virtualized row scrolled away) makes focus() a harmless no-op.
  useEffect(() => {
    const invoker = document.activeElement instanceof HTMLElement ? document.activeElement : null
    return () => invoker?.focus()
  }, [])
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      const t = e.target as HTMLElement | null
      if (t?.closest('input, textarea, select, [contenteditable="true"]')) return
      const layer = t?.closest('[role="dialog"], [role="alertdialog"]')
      if (layer && layer !== panelRef.current) return
      onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  return createPortal(
    <div
      ref={panelRef}
      role="dialog"
      aria-modal="false"
      aria-label={title || type.label}
      tabIndex={-1}
      // top-[58px] = the shell's h-12 topbar + the main panel's 10px chrome margin — the peek docks
      // WITHIN the app panel's vertical bounds (Notion-style), never over the topbar controls.
      className="fixed bottom-[10px] right-[10px] top-[58px] z-modal-backdrop flex w-[min(480px,calc(100vw-20px))] flex-col rounded-[9px] border border-border bg-popover text-foreground shadow-xl outline-none animate-in fade-in-0 slide-in-from-right-4 duration-200"
    >
      <div className="flex shrink-0 items-start gap-2 px-4 pb-2 pt-3.5">
        <h2 className="min-w-0 flex-1 truncate text-base font-semibold leading-7">{title || type.label}</h2>
        {onExpand && (
          <TooltipHint label="Open as full page">
            <button type="button" onClick={onExpand} aria-label="Open as full page"
              className="rounded p-1.5 text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground">
              <Maximize2 className="size-4" />
            </button>
          </TooltipHint>
        )}
        <TooltipHint label="Close">
          <button type="button" onClick={onClose} aria-label="Close"
            className="rounded p-1.5 text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground">
            <X className="size-4" />
          </button>
        </TooltipHint>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-4">
        {isLoading ? (
          <div className="space-y-2" aria-busy="true">{[0, 1, 2, 3].map((i) => <Skeleton key={i} variant="block" className="h-8 w-full" />)}</div>
        ) : isError || !rec ? (
          <StateBanner tone="error" title="Couldn’t load this record" body="Something went wrong reaching it." />
        ) : (
          <RecordTabsBody wsId={wsId} type={type} recordId={recordId} values={rec.fields} computed={rec.computed} onCommit={onCommit} readOnly={type.managed} />
        )}
      </div>
    </div>,
    document.body,
  )
}

// The peek's tabbed body (Details / Links / Activity) — the compact-width arrangement.
function RecordTabsBody({ wsId, type, recordId, values, computed, onCommit, readOnly }: {
  wsId: string; type: ObjectType; recordId: string
  values: Record<string, unknown>; computed?: Record<string, unknown>; onCommit: (field: string, value: unknown) => void
  /** §7.1 managed type — fields render as plain values (writes 403 server-side anyway). */
  readOnly?: boolean
}) {
  const [tab, setTab] = useState<'details' | 'activity' | 'links'>('details')
  const tabBtn = (key: 'details' | 'activity' | 'links', label: string) => (
    <button type="button" role="tab" aria-selected={tab === key} onClick={() => setTab(key)}
      className={`rounded-md px-3 py-1 text-sm transition-colors ${tab === key ? 'bg-secondary text-secondary-foreground' : 'text-muted-foreground hover:text-foreground'}`}>
      {label}
    </button>
  )
  return (
    <div className="space-y-3">
      <div role="tablist" aria-label="Record sections" className="flex gap-1">
        {tabBtn('details', 'Details')}
        {tabBtn('links', 'Links')}
        {tabBtn('activity', 'Activity')}
      </div>
      <Separator />
      {tab === 'details' ? (
        <DetailsSection wsId={wsId} typeKey={type.key} recordId={recordId} fields={type.fields} values={values} computed={computed} onCommit={onCommit} readOnly={readOnly} />
      ) : tab === 'links' ? (
        <RecordLinksSection wsId={wsId} type={type} recordId={recordId} />
      ) : (
        <ActivitySection wsId={wsId} type={type} recordId={recordId} />
      )}
    </div>
  )
}

// ── The full page ─────────────────────────────────────────────────────────────
// Rendered by the surface in place of the table (`?r=<id>&rv=full`) — Notion's "open as full page":
// one centered scroll column, every section stacked (no tabs at this width).
export function RecordFullView({ wsId, type, recordId, onBack, onCollapse }: {
  wsId: string; type: ObjectType; recordId: string
  /** Back to the list (clears the open record). */
  onBack: () => void
  /** Collapse back to the side peek (keeps the record open). */
  onCollapse: () => void
}) {
  const { data: rec, isLoading, isError } = useRecord(wsId, type.key, recordId)
  const { mutate: mutateRecord } = useUpdateRecord(wsId, type.key, { fields: type.fields })
  const onCommit = (field: string, value: unknown) =>
    mutateRecord({ id: recordId, field, value }, { onError: (err) => toast.error('Couldn’t save', { description: extractApiErrorMessage(err) }) })

  const titleField = pickTitleField(type.fields)
  const title = rec && titleField ? String(rec.fields[titleField.key] ?? '') : ''

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        <button type="button" onClick={onBack}
          className="inline-flex h-8 items-center gap-1.5 rounded-md px-2 text-sm text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground">
          <ArrowLeft className="size-4" aria-hidden /> {type.label}
        </button>
        <span className="text-sm text-muted-foreground" aria-hidden>/</span>
        <span className="min-w-0 truncate text-sm font-medium">{title || 'Untitled'}</span>
        <TooltipHint label="Open as side peek">
          <button type="button" onClick={onCollapse} aria-label="Open as side peek"
            className="ml-auto rounded p-1.5 text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground">
            <PanelRight className="size-4" />
          </button>
        </TooltipHint>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-3xl space-y-6 px-1 py-6">
          {isLoading ? (
            <div className="space-y-2" aria-busy="true">{[0, 1, 2, 3].map((i) => <Skeleton key={i} variant="block" className="h-8 w-full" />)}</div>
          ) : isError || !rec ? (
            <StateBanner tone="error" title="Couldn’t load this record" body="Something went wrong reaching it." />
          ) : (
            <>
              <h1 className="text-2xl font-semibold leading-tight tracking-tight">{title || type.label}</h1>
              <DetailsSection wsId={wsId} typeKey={type.key} recordId={recordId} fields={type.fields} values={rec.fields} computed={rec.computed} onCommit={onCommit} readOnly={type.managed} />
              <section className="space-y-3">
                <h2 className="text-sm font-semibold">Links</h2>
                <RecordLinksSection wsId={wsId} type={type} recordId={recordId} />
              </section>
              <section className="space-y-3">
                <h2 className="text-sm font-semibold">Activity</h2>
                <ActivitySection wsId={wsId} type={type} recordId={recordId} />
              </section>
            </>
          )}
        </div>
      </div>
    </div>
  )
}

function DetailsSection({ wsId, typeKey, recordId, fields, values, computed, onCommit, readOnly }: {
  wsId: string; typeKey: string; recordId: string
  fields: FieldDef[]; values: Record<string, unknown>; computed?: Record<string, unknown>; onCommit: (field: string, value: unknown) => void
  /** §7.1 managed type — render plain values, no edit affordances (writes 403 server-side anyway). */
  readOnly?: boolean
}) {
  const isComputed = (t: FieldDef['type']) => t === 'relation' || t === 'rollup' || t === 'formula' // value lives in `computed`, not `fields`
  return (
    <dl className="space-y-1">
      {fields.map((f) => {
        const value = isComputed(f.type) ? computed?.[f.key] : values[f.key]
        return (
          <div key={f.key} className="grid grid-cols-[10rem_1fr] items-center gap-3 rounded-md px-1 py-1.5 hover:bg-muted/30">
            <dt className="truncate text-sm text-muted-foreground">{f.label ?? f.key}{f.required && <span className="ml-0.5 text-destructive" aria-hidden>*</span>}</dt>
            <dd className="min-w-0">
              {readOnly && !isComputed(f.type) ? (
                f.type === 'rich_text' && value ? (
                  <MarkdownPreview source={String(value)} className="text-sm" />
                ) : value == null || value === '' ? (
                  <span className="text-sm text-muted-foreground">—</span>
                ) : (
                  <span className="text-sm text-foreground">{formatFieldValue(value, f.type, { currency: rowCurrency(values) })}</span>
                )
              ) : (
                <DetailValue wsId={wsId} typeKey={typeKey} recordId={recordId} field={f} value={value} currency={rowCurrency(values)} onCommit={onCommit} readOnly={readOnly} />
              )}
            </dd>
          </div>
        )
      })}
    </dl>
  )
}

// §3.5 attachment cell — uploads the picked file to the workspace file store (fsApi → /fs/upload) and stores
// a pointer { filename, path, size, mime } in the record field. Bytes never touch the records DB.
function FileCell({ value, onCommit }: { value: unknown; onCommit: (v: unknown) => void }) {
  const [busy, setBusy] = useState(false)
  const f = value && typeof value === 'object' ? value as { filename?: string; path?: string } : null
  const onPick = async (e: { target: HTMLInputElement }) => {
    const file = e.target.files?.[0]
    e.target.value = '' // allow re-picking the same file
    if (!file) return
    setBusy(true)
    try {
      const res = await fsApi.upload(file)
      onCommit({ filename: file.name, path: res.path, size: res.size, mime: file.type || undefined })
    } catch (err) {
      toast.error('Upload failed', { description: extractApiErrorMessage(err) })
    } finally { setBusy(false) }
  }
  return (
    <div className="flex items-center gap-2 text-sm">
      {f?.filename
        ? <span className="inline-flex max-w-[14rem] items-center gap-1 truncate rounded bg-secondary px-2 py-0.5 text-xs text-secondary-foreground" title={f.filename}>
            <Paperclip className="size-3 shrink-0 opacity-60" aria-hidden /><span className="truncate">{f.filename}</span>
          </span>
        : <span className="text-muted-foreground">—</span>}
      <label className="cursor-pointer rounded px-1.5 py-0.5 text-xs text-muted-foreground hover:bg-muted/50 hover:text-foreground">
        {busy ? 'Uploading…' : f?.filename ? 'Replace' : 'Upload'}
        {/* eslint-disable-next-line no-restricted-syntax -- type="file" is the rule's sanctioned exception (no @nomik/ui file input) */}
        <input type="file" className="sr-only" onChange={onPick} disabled={busy} />
      </label>
    </div>
  )
}

// §3.9 json cell — a structured value. The generic text editor would store the typed string and silently
// corrupt the structure; this edits the pretty-printed JSON in a textarea and commits the PARSED value,
// keeping the editor open with an error on invalid JSON (Cmd/Ctrl+Enter or blur commits, Esc cancels).
function JsonCell({ value, onCommit }: { value: unknown; onCommit: (v: unknown) => void }) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const [invalid, setInvalid] = useState(false)
  const start = () => { setDraft(formatJsonForEdit(value)); setInvalid(false); setEditing(true) }
  const commit = () => {
    const parsed = parseJsonInput(draft)
    if (!parsed.ok) { setInvalid(true); return } // keep open on invalid JSON
    setEditing(false)
    onCommit(parsed.value)
  }
  if (editing) {
    return (
      <div className="space-y-1">
        <Textarea
          autoFocus value={draft} rows={6} aria-label="Edit JSON" aria-invalid={invalid || undefined}
          className={cn('font-mono text-code-xs', invalid && 'ring-1 ring-destructive')}
          onChange={(e) => { setDraft(e.target.value); if (invalid) setInvalid(false) }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') { e.preventDefault(); setEditing(false) }
            else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); commit() }
          }}
          onBlur={commit}
        />
        {invalid && <p className="text-code-xs text-destructive">Invalid JSON — fix it, or press Esc to cancel.</p>}
      </div>
    )
  }
  let text: string | null = null
  if (!(value == null || value === '')) { try { text = JSON.stringify(value) } catch { text = String(value) } }
  return (
    <TooltipHint label="Edit JSON">
      <button type="button" onClick={start} aria-label="Edit JSON"
        className="group flex w-full items-center gap-1.5 rounded px-1 py-0.5 text-left hover:bg-muted/40">
        <span className="min-w-0 flex-1 truncate font-mono text-code-xs">
          {text ?? <span className="font-sans text-sm text-muted-foreground">—</span>}
        </span>
        <PencilLine className="ml-auto size-3 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100" aria-hidden />
      </button>
    </TooltipHint>
  )
}

function DetailValue({ wsId, typeKey, recordId, field, value, currency, onCommit, readOnly }: {
  wsId: string; typeKey: string; recordId: string
  field: FieldDef; value: unknown; currency?: string; onCommit: (field: string, value: unknown) => void; readOnly?: boolean
}) {
  const [editing, setEditing] = useState(false)

  // §3.2 relation — an OUTGOING edge on an unmanaged type is an inline record picker (U2); an incoming
  // edge ('in') is owned by the other record, and a managed type is read-only → render read-only chips.
  if (field.type === 'relation') {
    const links: RelationLink[] = Array.isArray(value) ? (value as RelationLink[]) : []
    if (!readOnly && field.relation?.direction !== 'in') {
      return <RelationEditor mode="field" wsId={wsId} typeKey={typeKey} recordId={recordId} field={field} links={links} />
    }
    if (links.length === 0) return <span className="text-sm text-muted-foreground">—</span>
    return (
      <div className="flex flex-wrap gap-1">
        {links.map((l) => (
          <span key={l.id} title={l.title ?? l.id}
            className="inline-flex max-w-[12rem] items-center gap-1 rounded-full bg-secondary px-2 py-0.5 text-xs text-secondary-foreground">
            <Link2 className="size-3 shrink-0 opacity-60" aria-hidden />
            <span className="truncate">{l.title || l.id.slice(0, 8)}</span>
          </span>
        ))}
      </div>
    )
  }
  if (field.type === 'rollup' || field.type === 'formula') {
    // A `display` hint (e.g. 'currency' on a money rollup/forecast formula) formats the computed value
    // through the same formatter as a stored field of that type — so a cents rollup reads "$48,000.00",
    // not "4800000". Without a hint: numbers get thousands separators, strings/objects render as-is.
    const display = value == null ? '—'
      : field.display ? formatFieldValue(value, field.display, { currency })
      : typeof value === 'object' ? JSON.stringify(value)
      : typeof value === 'number' ? formatFieldValue(value, 'number')
      : String(value)
    return <span className="text-sm tabular-nums text-foreground">{display}</span>
  }
  if (field.type === 'rich_text') { // §3.6 — markdown read view, textarea edit
    if (editing) {
      return <Textarea autoFocus defaultValue={String(value ?? '')} rows={6} className="text-sm"
        aria-label={field.label ?? field.key} onBlur={(e) => { setEditing(false); onCommit(field.key, e.target.value) }} />
    }
    return (
      <button type="button" onClick={() => setEditing(true)} title={`Edit ${field.label ?? field.key}`}
        className="group w-full rounded px-1 py-0.5 text-left hover:bg-muted/30">
        {value ? <MarkdownPreview source={String(value)} className="text-sm" /> : <span className="text-sm text-muted-foreground">—</span>}
      </button>
    )
  }
  if (field.type === 'file') { // §3.5 — attachment: upload to the workspace file store, store the pointer in `fields`
    return <FileCell value={value} onCommit={(v) => onCommit(field.key, v)} />
  }
  if (field.type === 'json') { // arbitrary structure — a JSON-aware editor (the generic text editor would store a raw string)
    return <JsonCell value={value} onCommit={(v) => onCommit(field.key, v)} />
  }

  if (field.type === 'checkbox') {
    return <Switch checked={value === true} onCheckedChange={(c) => onCommit(field.key, Boolean(c))} aria-label={field.label ?? field.key} />
  }
  // multi_select (U2) falls through to the generic click-to-edit path — CellEditor renders the chip popover.
  if (editing) {
    return <CellEditor field={field} value={value}
      onCommit={(v) => { setEditing(false); onCommit(field.key, v) }} onCancel={() => setEditing(false)} />
  }
  return (
    <button type="button" onClick={() => setEditing(true)}
      className="group flex w-full items-center gap-1.5 rounded px-1 py-0.5 text-left text-sm hover:bg-muted/50"
      title={`Edit ${field.label ?? field.key}`}>
      <span className="min-w-0 truncate">{renderFieldCell(value, field.type, { currency })}</span>
      <PencilLine className="ml-auto size-3 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100" aria-hidden />
    </button>
  )
}

function ActivitySection({ wsId, type, recordId }: { wsId: string; type: ObjectType; recordId: string }) {
  const events = useRecordEvents(wsId, type.key, recordId)
  const addComment = useAddComment(wsId, type.key, recordId)
  const [body, setBody] = useState('')
  const items = (events.data?.pages ?? []).flatMap((p) => p.items)
  const labelOf = (key: string) => type.fields.find((f) => f.key === key)?.label ?? key
  const fieldType = (key: string): FieldDef['type'] => type.fields.find((f) => f.key === key)?.type ?? 'text'
  const revoke = useRevokeRecordEvent(wsId, type.key, recordId)
  const onRevoke = (eventId: string) =>
    revoke.mutate(eventId, {
      onSuccess: (r) => {
        if (r.revoked) {
          const skipped = r.skipped.length ? ` · ${r.skipped.length} changed since, left as-is` : ''
          toast.success(`Reverted ${r.reverted.length} field${r.reverted.length === 1 ? '' : 's'}${skipped}`)
        } else {
          toast.error('Couldn’t revoke', { description: r.reason })
        }
      },
      onError: (err) => toast.error('Couldn’t revoke', { description: extractApiErrorMessage(err) }),
    })

  const post = () => {
    const text = body.trim()
    if (!text) return
    addComment.mutate(text, {
      onSuccess: () => setBody(''),
      onError: (err) => toast.error('Couldn’t post the comment', { description: extractApiErrorMessage(err) }),
    })
  }

  return (
    <div className="space-y-3">
      <div className="space-y-2">
        <Textarea rows={2} value={body} onChange={(e) => setBody(e.target.value)} placeholder="Add a comment…" aria-label="Add a comment" />
        <div className="flex justify-end">
          <Button size="sm" onClick={post} disabled={!body.trim() || addComment.isPending}>
            <Plus className="mr-1 size-4" /> Comment
          </Button>
        </div>
      </div>
      <Separator />
      {events.isLoading ? (
        <div className="space-y-2" aria-busy="true">{[0, 1, 2].map((i) => <Skeleton key={i} variant="block" className="h-10 w-full" />)}</div>
      ) : items.length === 0 ? (
        <p className="py-4 text-center text-sm text-muted-foreground">No activity yet.</p>
      ) : (
        <ol className="space-y-3" aria-label="Activity timeline">
          {items.map((e) => <EventRow key={e.id} event={e} labelOf={labelOf} fieldType={fieldType} onRevoke={type.managed ? undefined : onRevoke} revoking={revoke.isPending} />)}
        </ol>
      )}
      {events.hasNextPage && (
        <div className="flex justify-center">
          <Button size="sm" variant="ghost" onClick={() => events.fetchNextPage()} disabled={events.isFetchingNextPage}>
            {events.isFetchingNextPage ? 'Loading…' : 'Load earlier'}
          </Button>
        </div>
      )}
    </div>
  )
}

function EventRow({ event, labelOf, fieldType, onRevoke, revoking }: {
  event: RecordEvent; labelOf: (key: string) => string; fieldType: (key: string) => FieldDef['type']
  onRevoke?: (eventId: string) => void; revoking?: boolean
}) {
  // The actor is resolved SERVER-SIDE (event.actor) — never via the FE directory, which can't map an
  // agent's principal id and would mislabel agent writes as human.
  const actor = event.actor ?? { label: 'System', kind: 'human' as const }
  const isAgent = actor.kind === 'agent'
  const isComment = event.kind === 'comment'

  let summary: string
  if (event.kind === 'created') summary = 'created this record'
  else if (event.kind === 'updated') {
    const changed = Array.isArray(event.payload.changed) ? (event.payload.changed as string[]) : []
    summary = changed.length ? `updated ${changed.map(labelOf).join(', ')}` : 'updated this record'
  } else if (isComment) summary = 'commented'
  else summary = event.kind.replace(/_/g, ' ')

  // The before→after diff for an edit (RECORDS-GOVERNANCE-SPEC.md §2.1 prior-value capture). Older
  // events (pre-capture) have no `delta` → no diff rows, just the summary line.
  const rawDelta = event.kind === 'updated' ? event.payload.delta : undefined
  const deltaEntries = rawDelta && typeof rawDelta === 'object' && !Array.isArray(rawDelta)
    ? Object.entries(rawDelta as Record<string, { from: unknown; to: unknown }>)
    : []

  return (
    <li className="flex gap-2.5">
      <span aria-hidden className={`mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full ${isAgent ? 'bg-signature/15 text-signature' : 'bg-muted text-muted-foreground'}`}>
        {isAgent ? <Bot className="size-3.5" /> : <User className="size-3.5" />}
      </span>
      <div className="min-w-0 flex-1">
        <p className="text-sm">
          <span className="font-medium text-foreground">{actor.label}</span>{' '}
          <span className="text-muted-foreground">{summary}</span>
          <span className="ml-1.5 text-code-xs text-muted-foreground">{formatDateTime(event.at)}</span>
        </p>
        {isComment && typeof event.payload.body === 'string' && (
          <p className="mt-1 flex items-start gap-1.5 rounded-md bg-muted/40 px-2 py-1.5 text-sm text-foreground">
            <MessageSquare className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            <span className="min-w-0 whitespace-pre-wrap break-words">{event.payload.body}</span>
          </p>
        )}
        {deltaEntries.length > 0 && (
          <ul className="mt-1 space-y-0.5">
            {deltaEntries.map(([k, d]) => (
              <li key={k} className="flex flex-wrap items-baseline gap-1 text-code-xs">
                <span className="text-muted-foreground">{labelOf(k)}</span>
                <span className="text-muted-foreground line-through opacity-70">{formatFieldValue(d.from, fieldType(k))}</span>
                <span aria-hidden className="text-muted-foreground">→</span>
                <span className="text-foreground">{formatFieldValue(d.to, fieldType(k))}</span>
              </li>
            ))}
          </ul>
        )}
        {onRevoke && deltaEntries.length > 0 && (
          <button
            type="button"
            onClick={() => onRevoke(event.id)}
            disabled={revoking}
            className="mt-1 inline-flex items-center gap-1 text-code-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline disabled:opacity-50"
          >
            <Undo2 className="size-3" aria-hidden /> Revoke
          </button>
        )}
      </div>
    </li>
  )
}
