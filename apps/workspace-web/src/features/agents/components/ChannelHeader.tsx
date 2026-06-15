import { useMemo, useState, type ReactNode } from 'react'
import { Globe, Trash2, BellOff, Bell, RotateCcw, Users, ChevronDown, UserPlus, Search, ArrowLeft, Check, Settings2, MoreHorizontal, Lock } from 'lucide-react'
import { cn, Dot, Icon, Input } from '@nomik/ui'
import { Avatar } from '@/shared/components/ui/avatar'
import { Badge, Button, TooltipHint } from '@nomik/ui'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@nomik/ui'
import { STATUS_DOT } from '@/shared/lib/status'
import { type AgentLiveStatus, type AgentSummary, type ChannelSummary } from '../types'
import { getOperatorId } from '@/features/auth/operator'
import { ChannelSettingsDialog } from './ChannelSettingsDialog'

interface ChannelHeaderProps {
  channel: ChannelSummary
  connected: boolean
  labelOf: (id: string) => string
  statusOf: (id: string) => AgentLiveStatus
  onToggleQuiet: () => void
  /** Add agents to this channel (union with current members; backend PATCH
   *  replaces the list, the channel-actions hook handles the merge). */
  onAddMembers?: (memberIds: string[]) => void
  /** Full workspace fleet, used to populate the add-member picker. */
  allAgents?: AgentSummary[]
  onDelete: () => void
  onRecreate?: (id: string) => void
  onOpenProfile?: (id: string) => void
  headerActions?: ReactNode
}

export function ChannelHeader({ channel, connected, labelOf, statusOf, onToggleQuiet, onAddMembers, allAgents, onDelete, onRecreate, onOpenProfile, headerActions }: ChannelHeaderProps) {
  const isGroup = channel.kind === 'group'
  const isDm = channel.kind === 'dm'
  const agentMembers = channel.members.filter((m) => m.kind === 'agent')
  const dmAgentId = channel.members.find((m) => m.id !== getOperatorId())?.id
  const readOnly = isDm && !channel.members.some((m) => m.id === getOperatorId())

  // Add-member panel state — lives inside the members dropdown. Two modes
  // ('view' = the member list, 'add' = search + checkbox picker). State resets
  // when the dropdown closes so a re-open always starts on the view list.
  const [menuOpen, setMenuOpen] = useState(false)
  const [mode, setMode] = useState<'view' | 'add'>('view')
  const [search, setSearch] = useState('')
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [settingsOpen, setSettingsOpen] = useState(false)

  // Plain-language summary of the channel's delivery setting (the trigger × responder pairing),
  // shown in the policy badge. Matches the gateway's `responder ?? 'all'` default for trigger:'all'.
  const policyLabel =
    channel.policy.trigger !== 'all'
      ? '@mention only'
      : (channel.policy.responder ?? 'all') === 'lead'
        ? 'lead answers'
        : 'everyone answers'
  const handleMenuOpenChange = (open: boolean) => {
    setMenuOpen(open)
    if (!open) {
      setMode('view')
      setSearch('')
      setSelected(new Set())
    }
  }
  const memberIdSet = useMemo(() => new Set(agentMembers.map((m) => m.id)), [agentMembers])
  // Pool the picker draws from: every workspace agent not already a member,
  // optionally filtered by the live search query (case-insensitive substring).
  const available = useMemo(() => {
    const pool = (allAgents ?? []).filter((a) => !memberIdSet.has(a.id))
    const q = search.trim().toLowerCase()
    if (!q) return pool
    return pool.filter((a) => labelOf(a.id).toLowerCase().includes(q) || a.id.toLowerCase().includes(q))
  }, [allAgents, memberIdSet, search, labelOf])
  const toggleSelected = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  const confirmAdd = () => {
    if (selected.size === 0 || !onAddMembers) return
    onAddMembers(Array.from(selected))
    handleMenuOpenChange(false)
  }
  const canAddMembers = !isDm && !!onAddMembers && !!allAgents

  // T5 SPACING_AND_LAYOUT_SPEC.md §4 + blueprint .hdr .t:
  //   font:800 15px var(--font-display) · letter-spacing -0.01em · color --ink-1
  // text-ink-1 explicitly: the title is the FOCUS of the chrome line; it gets
  // the brightest ink step so the "#" prefix (ink-3) and subtitle (ink-3) read
  // as ambient context around it. font-extrabold (800) matches the wordmark in
  // the rail above — brand band and channel name share one letterform identity.
  // leading-7 (28px line-height) so the title's bounding box matches the
  // h-7 Voice/Video/Board buttons in the same flex row — items-center on the
  // parent then aligns text glyph middle (14px) with button middle (14px).
  // Without this the 15px text's default line-height (~22px) made the title
  // sit ~3px higher than the buttons.
  const titleCls = "font-display font-extrabold text-base capitalize tracking-[-0.01em] text-ink-1 leading-7"

  // T5 SPACING_AND_LAYOUT_SPEC.md §4 — channel header subtitle.
  // Description only — connection state lives in the title row's inline
  // dot+label (further down) and would duplicate here. When the channel has
  // no description, drop the subtitle entirely instead of repeating the
  // connection word; the spec's 3px subtitle gap collapses cleanly.
  const subtitle: React.ReactNode = ((): React.ReactNode => {
    const desc = (channel as { description?: string }).description?.trim()
    return desc ? desc : null
  })()

  return (
    // Spec §4: padding 13V / 17H, bg --surface-1 (same as rail), border-bottom
    // 1px --border. h-12 absent — height comes from content (~52px).
    <div className="py-[13px] px-[17px] border-b border-border bg-channel-header [view-transition-name:channel-header]">
      <div className="flex items-center gap-2">
        {channel.kind === 'global' ? (
          // Globe icon for the global channel — there's no literal symbol for
          // "everywhere"; we keep the lucide icon and tint it --brand to signal
          // the workspace-wide reach.
          <Icon icon={Globe} className="text-primary" />
        ) : channel.private ? (
          // P5 — a private (#leadership) channel: a 🔒 replaces the # so the lock is the channel's
          // signature at a glance. Only members ever see this header (the channel 404s for others).
          <TooltipHint label="Private — only members can see this channel">
            <span><Icon icon={Lock} size="xs" className="text-ink-3" /></span>
          </TooltipHint>
        ) : (
          // Spec §4 + blueprint .hsh: literal "#" glyph at title size (15px)
          // in --ink-3, so the channel *name* carries the weight, not the
          // syntax. Width:13/text-align:center matches the blueprint anchor.
          <span aria-hidden="true" className="text-ink-3 text-center inline-block" style={{ width: 13 }}>#</span>
        )}
        {isDm && dmAgentId && onOpenProfile ? (
          <button onClick={() => onOpenProfile(dmAgentId)} title={`View ${channel.title}'s profile`} className={cn(titleCls, "cursor-pointer hover:underline hover:text-brand-ink")}>
            {channel.title}
          </button>
        ) : (
          <span className={titleCls}>{channel.title}</span>
        )}

      {/* Members dropdown — count chip + dropdown with two modes:
            'view'  = current member list (click a row → open profile)
            'add'   = search + checkbox picker of all workspace agents not yet
                      in this channel; confirm sends the union to the backend.
          Hidden for DMs (always 2 people; the DM title already links to the
          peer's profile). Replaces the prior avatar stack — same intent, leaner. */}
      {!isDm && agentMembers.length > 0 && (
        <DropdownMenu open={menuOpen} onOpenChange={handleMenuOpenChange}>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label={`View members (${agentMembers.length})`}
              className="ml-1 inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-label-xs text-muted-foreground hover:bg-accent/60 hover:text-foreground transition-colors"
            >
              <Icon icon={Users} size="xs" />
              <span className="tabular-nums">{agentMembers.length}</span>
              <Icon icon={ChevronDown} size="xs" className="opacity-60" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" sideOffset={6} className="w-72">
            {mode === 'view' ? (
              <>
                <DropdownMenuLabel className="text-label-xs uppercase tracking-wider text-muted-foreground font-normal">
                  Members · {agentMembers.length}
                </DropdownMenuLabel>
                <DropdownMenuSeparator />
                <div className="max-h-64 overflow-y-auto">
                  {agentMembers.map((m) => {
                    const memberLabel = labelOf(m.id)
                    const memberStatus = statusOf(m.id)
                    return (
                      <DropdownMenuItem
                        key={m.id}
                        onSelect={() => onOpenProfile?.(m.id)}
                        className={cn('cursor-pointer gap-2', !onOpenProfile && 'cursor-default')}
                      >
                        <Avatar id={m.id} label={memberLabel} status={memberStatus} size="sm" surface="popover" />
                        <span className="flex-1 truncate capitalize text-sm font-medium">{memberLabel}</span>
                        <Dot className={STATUS_DOT[memberStatus]} pulse={memberStatus === 'working'} />
                      </DropdownMenuItem>
                    )
                  })}
                </div>
                {canAddMembers && (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      onSelect={(e) => { e.preventDefault(); setMode('add') }}
                      className="cursor-pointer gap-2 text-primary"
                    >
                      <Icon icon={UserPlus} size="sm" />
                      <span className="text-sm font-medium">Add member…</span>
                    </DropdownMenuItem>
                  </>
                )}
              </>
            ) : (
              <>
                <div className="flex items-center gap-1 px-2 py-1.5">
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-6 w-6"
                    aria-label="Back to members list"
                    onClick={() => { setMode('view'); setSearch(''); setSelected(new Set()) }}
                  >
                    <Icon icon={ArrowLeft} size="xs" />
                  </Button>
                  <span className="text-label-xs uppercase tracking-wider text-muted-foreground">Add member</span>
                </div>
                <div className="px-2 pb-2">
                  <div className="relative">
                    <Icon icon={Search} size="xs" className="absolute left-2 top-1/2 -translate-y-1/2 text-muted-foreground" />
                    <Input
                      autoFocus
                      value={search}
                      onChange={(e) => setSearch(e.target.value)}
                      placeholder="Search agents"
                      className="h-7 pl-7 text-sm"
                      // Keep the dropdown's focus trap from eating arrow/space keys
                      // while the operator is typing.
                      onKeyDown={(e) => e.stopPropagation()}
                    />
                  </div>
                </div>
                <DropdownMenuSeparator />
                <div className="max-h-56 overflow-y-auto">
                  {available.length === 0 ? (
                    <div className="px-3 py-4 text-center text-xs text-muted-foreground">
                      {search ? 'No agents match.' : 'Every workspace agent is already here.'}
                    </div>
                  ) : (
                    available.map((a) => {
                      const aLabel = labelOf(a.id)
                      const isChecked = selected.has(a.id)
                      return (
                        <DropdownMenuItem
                          key={a.id}
                          onSelect={(e) => { e.preventDefault(); toggleSelected(a.id) }}
                          className="cursor-pointer gap-2"
                        >
                          <span
                            aria-hidden="true"
                            className={cn(
                              'flex h-4 w-4 shrink-0 items-center justify-center rounded-sm border',
                              isChecked ? 'bg-primary border-primary text-primary-foreground' : 'border-border',
                            )}
                          >
                            {isChecked && <Icon icon={Check} className="h-3 w-3" />}
                          </span>
                          <Avatar id={a.id} label={aLabel} status={a.status} size="sm" surface="popover" />
                          <span className="flex-1 truncate capitalize text-sm font-medium">{aLabel}</span>
                          <Dot className={STATUS_DOT[a.status]} pulse={a.status === 'working'} />
                        </DropdownMenuItem>
                      )
                    })
                  )}
                </div>
                <DropdownMenuSeparator />
                <div className="flex items-center justify-end gap-1 px-2 py-1.5">
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-7"
                    onClick={() => handleMenuOpenChange(false)}
                  >
                    Cancel
                  </Button>
                  <Button
                    variant="default"
                    size="sm"
                    className="h-7"
                    disabled={selected.size === 0}
                    onClick={confirmAdd}
                  >
                    Add{selected.size > 0 ? ` (${selected.size})` : ''}
                  </Button>
                </div>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}

      {isGroup ? (
        // The badge IS the settings entry-point for groups: it shows the current delivery behaviour
        // and clicking it opens the editor. DMs/global aren't editable (DMs auto-deliver; global is
        // fixed), so they keep a static badge.
        <TooltipHint label="Who replies here — click to change">
          <button
            type="button"
            onClick={() => setSettingsOpen(true)}
            aria-label="Channel settings"
            className="ml-1 inline-flex items-center gap-1 rounded-md hover:bg-accent/60 transition-colors"
          >
            <Badge variant="secondary" className="text-label-xs">{policyLabel}</Badge>
            <Icon icon={Settings2} size="xs" className="text-muted-foreground" />
          </button>
        </TooltipHint>
      ) : (
        <Badge variant="secondary" className="text-label-xs ml-1">{policyLabel}</Badge>
      )}
      {/* Live WS state — a bare dot was easy to miss when an agent went quiet because the socket
          dropped (the user blamed the agent, not the connection). Inline label makes the state
          legible at a glance. See docs/specs/AGENT-RUNTIME/LATENCY-AUDIT-AND-FIXES.md F5. */}
      <span className="ml-1 inline-flex items-center gap-1 text-label-xs text-muted-foreground" aria-live="polite">
        <Dot size="md" className={connected ? 'bg-success' : 'bg-offline'} pulse={!connected} />
        <span>{connected ? 'live' : 'offline'}</span>
      </span>

      <div className="flex-1" />

      {/* LAYOUT_AND_UX §3 — "keep the header quiet… no toolbars of buttons." The
          rare/destructive actions (recreate · quiet · delete) fold into one
          overflow menu instead of a row of icon buttons. */}
      {((isDm && !readOnly && onRecreate && dmAgentId) || isGroup) && (
        <DropdownMenu>
          <TooltipHint label="Channel actions">
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="icon" className="h-7 w-7" aria-label="Channel actions">
                <Icon icon={MoreHorizontal} />
              </Button>
            </DropdownMenuTrigger>
          </TooltipHint>
          <DropdownMenuContent align="end" className="min-w-44">
            {isDm && !readOnly && onRecreate && dmAgentId && (
              <DropdownMenuItem onSelect={() => onRecreate(dmAgentId)}>
                <Icon icon={RotateCcw} className="mr-2" /> Recreate agent
              </DropdownMenuItem>
            )}
            {isGroup && (
              <>
                <DropdownMenuItem onSelect={onToggleQuiet}>
                  <Icon icon={channel.quiet ? BellOff : Bell} className="mr-2" />
                  {channel.quiet ? 'Unmute channel' : 'Quiet (stop delivery)'}
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={onDelete} className="text-destructive focus:text-destructive">
                  <Icon icon={Trash2} className="mr-2" /> Delete group
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {headerActions}
      </div>

      {/* Subtitle row — spec §4: 11.5px --ink-3, 3px below the title. Binds
          to the title above as one labeled unit. Only rendered when there's
          a description; connection state is shown by the inline dot+label
          in the title row, not duplicated here. */}
      {subtitle && (
        <div className="mt-[3px] text-[11.5px] text-ink-3 leading-tight">
          {subtitle}
        </div>
      )}

      {isGroup && settingsOpen && (
        <ChannelSettingsDialog channel={channel} onClose={() => setSettingsOpen(false)} />
      )}
    </div>
  )
}
