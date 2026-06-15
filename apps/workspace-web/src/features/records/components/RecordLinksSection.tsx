// next-UX records-plane §6 — the record relations surface: a record's links (record_link edges) grouped
// by relation kind, each resolved to the linked record's title, with unlink; plus a lean add-picker (pick
// a target type → a record → link). Pure consumer of the existing /links CRUD (recordsApi). Search over a
// large target set is task #4; here we offer the type's recent records. RECORDS-PLANE-SPEC §4 / wireframe R5.
import { useMemo, useState } from 'react'
import { toast } from 'sonner'
import { Link2, Plus, X } from 'lucide-react'
import { Button, EmptyState, Icon, Input, SimpleSelect, Skeleton } from '@nomik/ui'
import { extractApiErrorMessage } from '@/shared/api/extractError'
import { pickTitleField } from '@/shared/records-view/recordViews'
import { flattenPages } from '@/shared/lib/listTable'
import {
  useRecordLinks, useLinkRecord, useUnlinkRecord, useRecord, useObjectType, useObjectTypes, useRecordsList,
} from '../hooks/useRecords'
import type { ObjectType, RecordLink } from '../api/types'

const cap = (s: string): string => (s.length ? s.charAt(0).toUpperCase() + s.slice(1) : s)

export function RecordLinksSection({ wsId, type, recordId }: { wsId: string; type: ObjectType; recordId: string }) {
  const links = useRecordLinks(wsId, type.key, recordId)
  const unlink = useUnlinkRecord(wsId, type.key, recordId)
  const [adding, setAdding] = useState(false)

  // Group by relation kind so "Deals (2) · Payments (0)" reads as sections (R5).
  const groups = useMemo(() => {
    const m = new Map<string, RecordLink[]>()
    for (const l of links.data ?? []) { const a = m.get(l.relationKind); if (a) a.push(l); else m.set(l.relationKind, [l]) }
    return [...m.entries()]
  }, [links.data])

  const onUnlink = (l: RecordLink) =>
    unlink.mutate({ relationKind: l.relationKind, toRecordId: l.linkedRecordId }, {
      onError: (err) => toast.error('Couldn’t unlink', { description: extractApiErrorMessage(err) }),
    })

  return (
    <div className="space-y-3">
      {links.isLoading ? (
        <div className="space-y-2" aria-busy="true">{[0, 1].map((i) => <Skeleton key={i} variant="block" className="h-8 w-full" />)}</div>
      ) : groups.length === 0 ? (
        <EmptyState variant="bare" icon={Link2} title="No linked records" description="Link this record to a contact, deal, invoice — anything on the records plane." />
      ) : (
        <div className="space-y-3">
          {groups.map(([kind, ls]) => (
            <div key={kind}>
              <p className="mb-1 text-label-xs font-semibold uppercase tracking-wider text-muted-foreground">{cap(kind)} <span className="text-muted-foreground/60">· {ls.length}</span></p>
              <ul className="space-y-1">
                {ls.map((l) => <LinkRow key={l.id} wsId={wsId} link={l} onUnlink={onUnlink} unlinking={unlink.isPending} />)}
              </ul>
            </div>
          ))}
        </div>
      )}

      {adding ? (
        <LinkAdder wsId={wsId} currentType={type.key} currentRecordId={recordId} onCancel={() => setAdding(false)} onLinked={() => setAdding(false)} />
      ) : (
        <Button size="sm" variant="outline" onClick={() => setAdding(true)}>
          <Icon icon={Plus} size="xs" className="mr-1" /> Link a record
        </Button>
      )}
    </div>
  )
}

// One link: resolves the linked record's title (its type's title field) for a human label; unlink is only
// offered for OUTGOING edges (this record owns them) — an incoming link is managed from its own side.
function LinkRow({ wsId, link, onUnlink, unlinking }: { wsId: string; link: RecordLink; onUnlink: (l: RecordLink) => void; unlinking: boolean }) {
  const { data: rec } = useRecord(wsId, link.linkedObjectType, link.linkedRecordId)
  const { data: ot } = useObjectType(wsId, link.linkedObjectType)
  const titleKey = ot ? pickTitleField(ot.fields)?.key : undefined
  const title = rec && titleKey ? String(rec.fields[titleKey] ?? '') : ''
  const label = title || `${link.linkedObjectType} · ${link.linkedRecordId.slice(0, 8)}`
  return (
    <li className="flex items-center gap-2 rounded-md px-1 py-1 text-sm hover:bg-muted/30">
      <Icon icon={Link2} size="xs" className="shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1 truncate">
        {label}
        <span className="ml-1 text-code-xs text-muted-foreground">{link.linkedObjectType}{link.direction === 'in' ? ' · incoming' : ''}</span>
      </span>
      {link.direction === 'out' && (
        <button type="button" aria-label="Unlink" disabled={unlinking}
          className="shrink-0 rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-destructive disabled:opacity-50"
          onClick={() => onUnlink(link)}>
          <X className="size-3.5" />
        </button>
      )}
    </li>
  )
}

// Lean add-picker: choose a target type → one of its recent records → link (default relation "related",
// editable). No full search (that's task #4); the type's first page of records is enough at SMB scale.
function LinkAdder({ wsId, currentType, currentRecordId, onCancel, onLinked }: {
  wsId: string; currentType: string; currentRecordId: string; onCancel: () => void; onLinked: () => void
}) {
  const types = useObjectTypes(wsId)
  const [targetType, setTargetType] = useState('')
  const [toRecordId, setToRecordId] = useState('')
  const [relationKind, setRelationKind] = useState('related')
  const link = useLinkRecord(wsId, currentType, currentRecordId)

  const ot = useObjectType(wsId, targetType)
  const list = useRecordsList(wsId, targetType, !!targetType, null, [])
  const titleKey = ot.data ? pickTitleField(ot.data.fields)?.key : undefined
  const recordOptions = useMemo(() => {
    const rows = flattenPages(list.data?.pages)
    return rows
      .filter((r) => !(targetType === currentType && r.id === currentRecordId)) // never link a record to itself
      .map((r) => ({ value: r.id, label: (titleKey && String(r.values[titleKey] ?? '')) || r.id.slice(0, 8) }))
  }, [list.data, titleKey, targetType, currentType, currentRecordId])

  const submit = () => {
    const kind = relationKind.trim() || 'related'
    if (!toRecordId) return
    link.mutate({ relationKind: kind, toRecordId }, {
      onSuccess: () => { toast.success('Linked'); onLinked() },
      onError: (err) => toast.error('Couldn’t link', { description: extractApiErrorMessage(err) }),
    })
  }

  const typeOptions = (types.data ?? []).map((t) => ({ value: t.key, label: t.label }))

  return (
    <div className="space-y-2 rounded-lg border border-border bg-card/40 p-3">
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
        <SimpleSelect aria-label="Target type" value={targetType} onValueChange={(t) => { setTargetType(t); setToRecordId('') }}
          options={typeOptions.length ? typeOptions : [{ value: '', label: 'No types' }]} className="h-8" />
        <SimpleSelect aria-label="Record" value={toRecordId} onValueChange={setToRecordId}
          options={recordOptions.length ? recordOptions : [{ value: '', label: targetType ? (list.isLoading ? 'Loading…' : 'No records') : 'Pick a type' }]}
          className="h-8" />
        <Input aria-label="Relation" value={relationKind} onChange={(e) => setRelationKind(e.target.value)} placeholder="related" className="h-8" />
      </div>
      <div className="flex justify-end gap-2">
        <Button size="sm" variant="ghost" onClick={onCancel}>Cancel</Button>
        <Button size="sm" onClick={submit} disabled={!toRecordId || link.isPending}>{link.isPending ? 'Linking…' : 'Link'}</Button>
      </div>
    </div>
  )
}
