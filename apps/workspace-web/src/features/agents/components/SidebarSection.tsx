import { type ReactNode } from 'react'
import { ChevronDown, ChevronRight, GripVertical } from 'lucide-react'
import { Icon, cn } from '@nomik/ui'

interface SidebarSectionProps<T> {
  title: string
  items: T[]
  renderItem: (item: T) => ReactNode // each returned element must carry its own `key`
  cap?: number // show at most this many before "show N more" (default 8)
  collapsed: boolean
  onToggle: () => void
  // "Show all" past the cap. Owned + persisted by the parent (useSidebarPrefs) so it survives a refresh.
  showAll: boolean
  onSetShowAll: (value: boolean) => void
  pinned?: ReactNode // always shown above the capped list when expanded (e.g. #events under Traces)
  emptyText?: string
  // Drag-to-reorder (native DnD): the parent owns the order; these wire the header as a drag handle.
  onDragStart: () => void
  onDragOver: () => void
  onDrop: () => void
  onDragEnd: () => void
  dragging?: boolean
  dragOver?: boolean
}

// A collapsible, drag-reorderable sidebar section with a "show more/less" cap on its list. Persisted
// collapse/order/show-all all live in useSidebarPrefs.
export function SidebarSection<T>({
  title, items, renderItem, cap = 8, collapsed, onToggle, showAll, onSetShowAll, pinned, emptyText,
  onDragStart, onDragOver, onDrop, onDragEnd, dragging, dragOver,
}: SidebarSectionProps<T>) {
  const shown = showAll ? items : items.slice(0, cap)
  const hidden = items.length - shown.length

  return (
    <div className={cn(dragOver && 'border-t-2 border-primary', dragging && 'opacity-40')}>
      <div
        draggable
        onDragStart={onDragStart}
        onDragOver={(e) => { e.preventDefault(); onDragOver() }}
        onDrop={(e) => { e.preventDefault(); onDrop() }}
        onDragEnd={onDragEnd}
        onClick={onToggle}
        // SHELL-AND-NAVIGATION.md §2.6 — the ONE group-header token, shared by the
        //   surface rail, the Manage pane, and these channel sections: text-label-xs
        //   uppercase tracking-wider text-muted-foreground (no bold). Padding 10 top /
        //   8 sides / 4 bottom — asymmetry groups the label with the rows below it
        //   (4px to its own rows, 10px from the previous group).
        className="group/sec flex items-center gap-1 pt-[10px] pb-1 px-2 cursor-pointer select-none text-label-xs uppercase tracking-wider text-muted-foreground hover:text-foreground"
        title="Click to collapse · drag to reorder"
      >
        {collapsed ? <Icon icon={ChevronRight} size="xs" className="shrink-0" /> : <Icon icon={ChevronDown} size="xs" className="shrink-0" />}
        <span className="flex-1 truncate">{title}</span>
        {items.length > 0 && <span className="text-label-xs tabular-nums opacity-70">{items.length}</span>}
        <Icon icon={GripVertical} size="xs" className="shrink-0 cursor-grab opacity-0 group-hover/sec:opacity-60" />
      </div>

      {!collapsed && (
        // pl-4 indents the list under the title text (past the chevron + gap) for a clear hierarchy.
        <div className="mt-1 space-y-1 pl-4">
          {pinned}
          {items.length === 0 && !pinned && emptyText && (
            <div className="px-2 py-1 text-xs text-sidebar-muted">{emptyText}</div>
          )}
          {shown.map(renderItem)}
          {hidden > 0 && (
            <button
              onClick={() => onSetShowAll(true)}
              className="w-full text-left px-2 py-1 text-code-xs text-sidebar-muted hover:text-sidebar-foreground"
            >
              ▸ show {hidden} more
            </button>
          )}
          {showAll && items.length > cap && (
            <button
              onClick={() => onSetShowAll(false)}
              className="w-full text-left px-2 py-1 text-code-xs text-sidebar-muted hover:text-sidebar-foreground"
            >
              ▾ show less
            </button>
          )}
        </div>
      )}
    </div>
  )
}
