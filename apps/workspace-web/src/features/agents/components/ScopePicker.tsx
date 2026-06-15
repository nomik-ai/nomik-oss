import { Bot, Check, Globe, Lock, User } from 'lucide-react'
import { Button, Icon, Popover, PopoverContent, PopoverTrigger, cn } from '@nomik/ui'
import { chipLabel, type ScopeTarget } from '../lib/messageAudience'

// next-UX P1 (scoped messages, frame 08 surface 4) — the composer's audience chip.
// Three states: 🌐 Everyone (default, NEVER sticky) · 🔒 Only you · 🔒 subset.
// Pure presentation — the composer owns the state and the send semantics; this
// renders the chip + the member checklist popover. chipLabel/ScopeTarget live in
// lib/messageAudience.ts (components-only file → Fast Refresh stays granular).

interface ScopePickerProps {
  targets: ScopeTarget[]
  /** null = Everyone (channel-wide). A Set (possibly empty = only you) = scoped. */
  selected: ReadonlySet<string> | null
  onChange: (next: ReadonlySet<string> | null) => void
  disabled?: boolean
}

export function ScopePicker({ targets, selected, onChange, disabled }: ScopePickerProps) {
  const scoped = selected !== null
  const toggle = (id: string) => {
    const next = new Set(selected ?? [])
    if (next.has(id)) next.delete(id)
    else next.add(id)
    onChange(next)
  }

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={disabled}
          aria-label={`Message audience: ${chipLabel(selected, targets)}`}
          className={cn(
            'h-8 gap-1.5 px-2 text-code-xs',
            scoped ? 'text-foreground bg-accent' : 'text-muted-foreground hover:text-foreground',
          )}
        >
          <Icon icon={scoped ? Lock : Globe} size="xs" />
          {chipLabel(selected, targets)}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" side="top" className="w-64 p-1.5">
        <p className="px-2 pb-1.5 pt-1 text-code-xs text-muted-foreground">
          Who can see this message?
        </p>
        <button
          type="button"
          onClick={() => onChange(null)}
          className={cn(
            'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm transition-colors hover:bg-accent/60',
            !scoped && 'bg-accent font-medium',
          )}
        >
          <Icon icon={Globe} size="xs" className="text-muted-foreground" />
          <span className="flex-1">Everyone in the channel</span>
          {!scoped && <Icon icon={Check} size="xs" />}
        </button>
        <button
          type="button"
          onClick={() => onChange(new Set())}
          className={cn(
            'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm transition-colors hover:bg-accent/60',
            scoped && selected.size === 0 && 'bg-accent font-medium',
          )}
        >
          <Icon icon={Lock} size="xs" className="text-muted-foreground" />
          <span className="flex-1">Only you</span>
          {scoped && selected.size === 0 && <Icon icon={Check} size="xs" />}
        </button>
        {targets.length > 0 && (
          <>
            <p className="px-2 pb-1 pt-2 text-label-xs font-semibold uppercase tracking-wider text-muted-foreground">
              or you plus…
            </p>
            {targets.map((t) => {
              const on = scoped && selected.has(t.id)
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => toggle(t.id)}
                  className={cn(
                    'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm transition-colors hover:bg-accent/60',
                    on && 'bg-accent',
                  )}
                >
                  <Icon icon={t.kind === 'agent' ? Bot : User} size="xs" className="text-muted-foreground" />
                  <span className="flex-1 truncate">{t.label}</span>
                  {on && <Icon icon={Check} size="xs" />}
                </button>
              )
            })}
          </>
        )}
      </PopoverContent>
    </Popover>
  )
}
