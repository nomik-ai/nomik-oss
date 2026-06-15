// resource-view kit — the resource DETAIL panel: a Notion-style show/edit surface for one item, docked as a
// side peek (non-modal — the list stays live behind it) that expands to fullscreen. Body = the Details field
// list (click-to-edit) plus any feature-supplied tabs (Activity, Links, related lists…) and a footer for
// actions. Built on @nomik/ui's <Sheet>; the whole show/edit story for a feature is "describe a schema + drop
// this in".
import { useState, type ReactNode } from 'react'
import { Sheet, SheetBody, SheetFooter, SheetHeader, Skeleton, StateBanner } from '@nomik/ui'
import { DetailFields } from './DetailFields'
import type { ResourceField, ResourceSchema } from './types'

export interface DetailTab<T> {
  key: string
  label: string
  render: (item: T) => ReactNode
}

export interface ResourceDetailSheetProps<T> {
  schema: ResourceSchema<T>
  /** The item, once loaded. `loading`/`error` drive the placeholder states while it's absent. */
  item: T | undefined
  loading?: boolean
  error?: boolean
  onClose: () => void
  /** When given, fields are editable; the feature owns the write. Omit for a read-only panel. */
  onEditField?: (id: string, fieldKey: string, value: unknown) => void
  canEdit?: (field: ResourceField) => boolean
  currency?: string
  /** Tabs beyond "Details" (e.g. Activity, related records). Rendered only once the item has loaded. */
  tabs?: DetailTab<T>[]
  /** Extra header controls (status chip, quick actions) left of the expand/close buttons. */
  headerActions?: ReactNode
  /** Sticky footer (primary/secondary actions). */
  footer?: ReactNode
  mode?: 'peek' | 'modal'
  side?: 'right' | 'left'
  /** Persist the resized width under this key (e.g. per resource type). */
  resizeStorageKey?: string
  /** Controlled fullscreen (URL-addressable, host-owned). Omit to let the panel manage it internally. */
  fullscreen?: boolean
  onToggleFullscreen?: () => void
}

export function ResourceDetailSheet<T>({
  schema, item, loading, error, onClose, onEditField, canEdit, currency,
  tabs, headerActions, footer, mode = 'peek', side = 'right', resizeStorageKey,
  fullscreen, onToggleFullscreen,
}: ResourceDetailSheetProps<T>) {
  const [internalFull, setInternalFull] = useState(false)
  const isFull = onToggleFullscreen ? !!fullscreen : internalFull
  const toggleFull = onToggleFullscreen ?? (() => setInternalFull((v) => !v))

  const allTabs: DetailTab<T>[] = [{ key: 'details', label: 'Details', render: (it) => <DetailFields schema={schema} item={it} onEditField={onEditField} canEdit={canEdit} currency={currency} /> }, ...(tabs ?? [])]
  const [tab, setTab] = useState('details')
  const active = allTabs.find((t) => t.key === tab) ?? allTabs[0]

  const title = item ? schema.getTitle(item) : ''

  return (
    <Sheet
      label={title || 'Details'}
      mode={mode}
      side={side}
      resizable
      resizeStorageKey={resizeStorageKey}
      fullscreen={isFull}
      onClose={onClose}
    >
      <SheetHeader title={title || 'Untitled'} onClose={onClose} onToggleFullscreen={toggleFull} fullscreen={isFull} actions={headerActions} />
      <SheetBody>
        {loading || (!item && !error) ? (
          <div className="space-y-2" aria-busy="true">{[0, 1, 2, 3].map((i) => <Skeleton key={i} variant="block" className="h-8 w-full" />)}</div>
        ) : error || !item ? (
          <StateBanner tone="error" title="Couldn’t load this" body="Something went wrong reaching it." />
        ) : (
          <div className={isFull ? 'mx-auto w-full max-w-3xl' : undefined}>
            {allTabs.length > 1 && (
              <div role="tablist" aria-label="Sections" className="mb-3 flex gap-1">
                {allTabs.map((t) => (
                  <button key={t.key} type="button" role="tab" aria-selected={tab === t.key} onClick={() => setTab(t.key)}
                    className={`rounded-md px-3 py-1 text-sm transition-colors ${tab === t.key ? 'bg-secondary text-secondary-foreground' : 'text-muted-foreground hover:text-foreground'}`}>
                    {t.label}
                  </button>
                ))}
              </div>
            )}
            {active.render(item)}
          </div>
        )}
      </SheetBody>
      {footer && item && <SheetFooter>{footer}</SheetFooter>}
    </Sheet>
  )
}
