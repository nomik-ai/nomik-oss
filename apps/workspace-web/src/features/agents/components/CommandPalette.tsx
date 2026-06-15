import { useCallback, useEffect, useId, useMemo, useRef, useState, type ComponentType, type KeyboardEvent } from 'react'
import { useNavigate, useParams } from 'react-router'
import { Hash, Globe, LayoutGrid, Activity, Search, Clock, UserCog, Sparkles, Boxes } from 'lucide-react'
import { Icon, cn, Dialog, DialogContent, DialogTitle, DialogDescription } from '@nomik/ui'
import { Avatar } from '@/shared/components/ui/avatar'
import { STORAGE_KEYS } from '@/shared/lib/storageKeys'
import { filterPaletteItems } from '../lib/paletteFilter'
import { dmChannelId, type AgentSummary, type ChannelSummary } from '../types'
import { getOperatorId } from '@/features/auth/operator'
import { useWorkspacePath } from '@/features/workspaces/hooks/useWorkspacePath'
import { SURFACES } from '@/features/workspaces/components/surfaces'
import { SECTIONS } from '@/features/manage/sections'

interface PaletteItem {
  key: string
  label: string
  sub?: string
  /** Channel-relative jump (legacy). Exactly one of channelId / route is set. */
  channelId?: string
  /** Absolute or workspace-resolved route (surfaces · Manage sections · account · flows). */
  route?: string
  icon?: ComponentType<{ className?: string }>
  agentId?: string
}

interface CommandPaletteProps {
  channels: ChannelSummary[]
  agents: AgentSummary[]
  labelOf: (id: string) => string
  statusOf?: (agentId: string) => string
  onNavigate: (channelId: string) => void
  onClose: () => void
}

const RECENT_LIMIT = 8

function loadRecents(): string[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.commandPaletteRecents)
    const parsed = raw ? JSON.parse(raw) : []
    return Array.isArray(parsed) ? parsed.filter((k): k is string => typeof k === 'string').slice(0, RECENT_LIMIT) : []
  } catch {
    return []
  }
}

function saveRecents(keys: string[]): void {
  try { localStorage.setItem(STORAGE_KEYS.commandPaletteRecents, JSON.stringify(keys.slice(0, RECENT_LIMIT))) } catch { /* private mode */ }
}

export function CommandPalette({ channels, agents, labelOf, statusOf, onNavigate, onClose }: CommandPaletteProps) {
  const [q, setQ] = useState('')
  const [hi, setHi] = useState(0)
  const [recents, setRecents] = useState<string[]>(loadRecents)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const listboxId = useId()
  const optionIdPrefix = useId()
  useEffect(() => { inputRef.current?.focus() }, [])

  const navigate = useNavigate()
  const { wsId = '' } = useParams()
  const ws = useWorkspacePath()

  // next-UX SHELL-AND-NAVIGATION.md §2.C — ⌘K is the universal accelerator: it
  // reaches every surface, every Manage section, the account, and the flows — not
  // just channels/agents. This is what lets the sidebar stay lean (the few visible
  // rows) while everything else stays one keystroke away.
  const items = useMemo<PaletteItem[]>(() => {
    const base: PaletteItem[] = [
      { key: 'board', label: 'Board', sub: 'shared Kanban', channelId: 'board', icon: LayoutGrid },
      { key: 'events', label: 'Event Trace', sub: 'all activity', channelId: 'events', icon: Activity },
    ]
    // Surfaces (the lean sidebar set + the More overflow) — go to any of them.
    for (const s of SURFACES) {
      base.push({ key: `surface-${s.key}`, label: s.label, sub: 'surface', route: s.to(ws, wsId), icon: s.icon })
    }
    // Manage sections — jump straight in, no Manage-hub hop.
    for (const sec of SECTIONS) {
      base.push({ key: `manage-${sec.to}`, label: `Manage · ${sec.label}`, sub: 'settings', route: ws(sec.to), icon: sec.icon })
    }
    // Account + flows.
    base.push({ key: 'account', label: 'Account & settings', sub: 'account', route: '/account', icon: UserCog })
    base.push({ key: 'genesis', label: 'Context setup', sub: 'flow', route: ws('genesis'), icon: Boxes })
    base.push({ key: 'onboarding', label: 'Onboarding', sub: 'flow', route: '/onboarding', icon: Sparkles })
    for (const c of channels) {
      base.push({ key: c.id, label: c.title, sub: c.kind, channelId: c.id, icon: c.kind === 'global' ? Globe : Hash })
    }
    for (const a of agents) {
      base.push({ key: `dm-${a.id}`, label: labelOf(a.id), sub: 'direct message', channelId: dmChannelId(a.id, getOperatorId()), agentId: a.id })
    }
    return base
  }, [channels, agents, labelOf, ws, wsId])

  const byKey = useMemo(() => new Map(items.map((i) => [i.key, i])), [items])

  // When the query is empty AND we have recent picks, surface them first
  // (deduped). When the user types, ranking takes over — no pinned recents.
  const groups = useMemo<{ heading: string; items: PaletteItem[] }[]>(() => {
    if (q.trim()) {
      return [{ heading: 'Results', items: filterPaletteItems(items, q) }]
    }
    const recentItems = recents.map((k) => byKey.get(k)).filter((i): i is PaletteItem => !!i)
    const recentKeys = new Set(recentItems.map((i) => i.key))
    const others = items.filter((i) => !recentKeys.has(i.key)).slice(0, 12 - recentItems.length)
    const out: { heading: string; items: PaletteItem[] }[] = []
    if (recentItems.length) out.push({ heading: 'Recent', items: recentItems })
    if (others.length) out.push({ heading: 'All', items: others })
    return out
  }, [items, byKey, q, recents])

  // Flat, ordered list of (groupIndex, itemIndex, item) for keyboard nav.
  const flatItems = useMemo(() => groups.flatMap((g) => g.items), [groups])

  // Clamp the highlighted index when results shrink (e.g. user typed a more
  // restrictive query and the previously-highlighted row is gone).
  useEffect(() => {
    if (hi >= flatItems.length) setHi(Math.max(0, flatItems.length - 1))
  }, [flatItems.length, hi])

  const activeId = flatItems[hi] ? `${optionIdPrefix}-${flatItems[hi].key}` : undefined

  // Scroll the highlighted option into view as the selection moves. block:
  // 'nearest' keeps the listbox stable when the option is already visible.
  useEffect(() => {
    if (!activeId || !listRef.current) return
    const el = listRef.current.querySelector(`[id="${CSS.escape(activeId)}"]`)
    el?.scrollIntoView({ block: 'nearest' })
  }, [activeId])

  const choose = useCallback((item?: PaletteItem) => {
    if (!item) return
    setRecents((old) => {
      const next = [item.key, ...old.filter((k) => k !== item.key)].slice(0, RECENT_LIMIT)
      saveRecents(next)
      return next
    })
    if (item.route) navigate(item.route)
    else if (item.channelId) onNavigate(item.channelId)
    onClose()
  }, [navigate, onNavigate, onClose])

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setHi((h) => (h + 1) % Math.max(flatItems.length, 1)) }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setHi((h) => (h - 1 + flatItems.length) % Math.max(flatItems.length, 1)) }
    else if (e.key === 'Home') { e.preventDefault(); setHi(0) }
    else if (e.key === 'End') { e.preventDefault(); setHi(Math.max(0, flatItems.length - 1)) }
    else if (e.key === 'Enter') { e.preventDefault(); choose(flatItems[Math.min(hi, flatItems.length - 1)]) }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent
        hideClose
        className="max-w-lg gap-0 p-0 overflow-hidden"
        onOpenAutoFocus={(e) => { e.preventDefault(); inputRef.current?.focus() }}
      >
        <DialogTitle className="sr-only">Command palette</DialogTitle>
        <DialogDescription className="sr-only">
          Search and jump to surfaces, settings, channels, and people.
        </DialogDescription>
        <div className="flex items-center gap-2 px-3 border-b border-border">
          <Icon icon={Search} size="sm" className="text-muted-foreground shrink-0" />
          <input
            ref={inputRef}
            value={q}
            onChange={(e) => { setQ(e.target.value); setHi(0) }}
            onKeyDown={onKeyDown}
            placeholder="Jump to anything — surfaces, settings, channels, people…"
            aria-label="Search palette"
            role="combobox"
            aria-controls={listboxId}
            aria-expanded={flatItems.length > 0}
            aria-autocomplete="list"
            aria-activedescendant={activeId}
            className="flex-1 bg-transparent py-3 text-chat outline-none placeholder:text-muted-foreground"
          />
          <kbd className="text-label-xs text-muted-foreground border border-border rounded px-1 py-0.5">esc</kbd>
        </div>
        <div ref={listRef} role="listbox" id={listboxId} className="max-h-80 overflow-y-auto p-1">
          {flatItems.length === 0 ? (
            <div className="px-3 py-6 text-center text-sm text-muted-foreground">No matches</div>
          ) : groups.map((group, gi) => (
            <div key={group.heading} role="group" aria-label={group.heading} className={gi > 0 ? 'mt-2' : undefined}>
              <div className="px-3 pt-1 pb-0.5 text-label-xs uppercase tracking-wide text-muted-foreground flex items-center gap-1.5">
                {group.heading === 'Recent' && <Icon icon={Clock} size="xs" />}
                {group.heading}
              </div>
              {group.items.map((item) => {
                const idx = flatItems.indexOf(item)
                const isActive = idx === hi
                const status = item.agentId && statusOf ? statusOf(item.agentId) : null
                const online = status === 'online' || status === 'working'
                const IconCmp = item.icon
                return (
                  <button
                    key={item.key}
                    type="button"
                    role="option"
                    id={`${optionIdPrefix}-${item.key}`}
                    aria-selected={isActive}
                    onMouseEnter={() => setHi(idx)}
                    onClick={() => choose(item)}
                    className={cn(
                      'w-full flex items-center gap-2 px-3 py-2 rounded-md text-left transition-colors',
                      isActive ? 'bg-signature-tint text-signature font-bold' : 'hover:bg-accent',
                    )}
                  >
                    {item.agentId ? (
                      <span className="relative shrink-0">
                        <Avatar id={item.agentId} label={item.label} size="sm" />
                        {online && <span className="absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 rounded-full bg-positive ring-2 ring-popover" aria-label="online" />}
                      </span>
                    ) : IconCmp ? <IconCmp className="h-4 w-4 text-muted-foreground shrink-0" /> : null}
                    <span className="text-chat font-medium truncate">{item.label}</span>
                    {item.sub && <span className="text-xs text-muted-foreground ml-auto shrink-0">{item.sub}</span>}
                  </button>
                )
              })}
            </div>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  )
}
