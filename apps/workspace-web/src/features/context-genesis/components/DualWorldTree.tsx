import { cn, Icon } from '@nomik/ui'
import { ChevronDown, Pickaxe, Star } from 'lucide-react'
import type { DualWorldModel, WorldModel, World } from '../lib/types'
import { WORLD_STYLE } from '../lib/worldStyle'
import { DepthDots } from './DepthDots'

// Context Genesis (B2 · G3) — THE HERO. Two worlds, cleanly separated (D1), building live. Each branch
// is people · providers · projects… with an HONEST depth dot. Attention is the scheduler: "dig" pulls
// compute to a branch now, "★" pins sustained budget, collapse sets it aside — steering AIMS the build,
// never blocks it. Navigable from the first stream (the gate: worlds usable <3s after first reveal).

export interface Steering { dug: string[]; pinned: string[]; setAside: string[] }

interface DualWorldTreeProps {
  worlds: DualWorldModel
  steering: Steering
  onToggle: (set: 'dug' | 'pinned' | 'setAside', key: string) => void
  reading: boolean
}

export function DualWorldTree({ worlds, steering, onToggle, reading }: DualWorldTreeProps) {
  return (
    <div className="grid gap-4 md:grid-cols-2">
      <WorldColumn model={worlds.personal} steering={steering} onToggle={onToggle} reading={reading} />
      <WorldColumn model={worlds.professional} steering={steering} onToggle={onToggle} reading={reading} />
    </div>
  )
}

function WorldColumn({ model, steering, onToggle, reading }: { model: WorldModel } & Omit<DualWorldTreeProps, 'worlds'>) {
  const style = WORLD_STYLE[model.world]
  return (
    <section aria-label={`${style.label} world`} className={cn('rounded-lg border bg-card', style.border)}>
      <header className={cn('flex items-center gap-2 rounded-t-lg border-b border-border px-3 py-2', style.tint)}>
        <Icon icon={style.icon} size="sm" className={style.text} aria-hidden="true" />
        <h2 className={cn('text-sm font-semibold', style.text)}>{style.label}</h2>
        <span className="ml-auto font-mono text-[var(--text-size-label-xs)] tabular-nums text-muted-foreground">{model.total}</span>
      </header>
      {model.branches.length === 0 ? (
        <p className="px-3 py-6 text-center text-sm text-muted-foreground">{reading ? 'reading…' : 'nothing here yet'}</p>
      ) : (
        <ul className="divide-y divide-border">
          {model.branches.map((b) => {
            const key = `${model.world}:${b.key}`
            return (
              <BranchRow
                key={key} branchKey={key} label={b.label} depth={b.depth} count={b.count} entities={b.entities}
                world={model.world} reading={reading}
                dug={steering.dug.includes(key)} pinned={steering.pinned.includes(key)} aside={steering.setAside.includes(key)}
                onToggle={onToggle}
              />
            )
          })}
        </ul>
      )}
    </section>
  )
}

interface BranchRowProps {
  branchKey: string; label: string; depth: 1 | 2 | 3; count: number; entities: string[]
  world: World; reading: boolean; dug: boolean; pinned: boolean; aside: boolean
  onToggle: (set: 'dug' | 'pinned' | 'setAside', key: string) => void
}

function BranchRow({ branchKey, label, depth, count, entities, reading, dug, pinned, aside, onToggle }: BranchRowProps) {
  const bodyId = `cg-branch-${branchKey.replace(/[^a-z0-9]/gi, '-')}`
  return (
    <li className={cn('px-3 py-2', aside && 'opacity-55')}>
      <div className="flex items-center gap-2">
        <button
          type="button" aria-expanded={!aside} aria-controls={entities.length > 0 ? bodyId : undefined}
          onClick={() => onToggle('setAside', branchKey)}
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
        >
          <Icon icon={ChevronDown} size="xs" className={cn('shrink-0 text-muted-foreground transition-transform', aside && '-rotate-90')} aria-hidden="true" />
          <span className="truncate text-sm font-medium text-foreground">{label}</span>
          <DepthDots depth={dug ? Math.min(3, depth + 1) as 1 | 2 | 3 : depth} live={reading && (dug || pinned)} />
          <span className="font-mono text-[var(--text-size-label-xs)] tabular-nums text-muted-foreground">{count}</span>
        </button>
        <SteerButton active={dug} icon={Pickaxe} label={`dig into ${label}`} onClick={() => onToggle('dug', branchKey)} />
        <SteerButton active={pinned} icon={Star} label={`pin budget to ${label}`} onClick={() => onToggle('pinned', branchKey)} />
      </div>
      {entities.length > 0 && (
        <p id={bodyId} hidden={aside} className="mt-1 pl-6 text-sm text-muted-foreground">
          {entities.join(' · ')}{count > entities.length && <span className="text-muted-foreground/70"> · +{count - entities.length} more</span>}
        </p>
      )}
    </li>
  )
}

function SteerButton({ active, icon, label, onClick }: { active: boolean; icon: typeof Star; label: string; onClick: () => void }) {
  return (
    <button
      type="button" aria-pressed={active} aria-label={label} onClick={onClick}
      className={cn(
        'shrink-0 rounded-md border p-1 transition-colors',
        active ? 'border-brand/60 bg-brand/10 text-brand-ink' : 'border-transparent text-muted-foreground hover:bg-muted',
      )}
    >
      <Icon icon={icon} size="xs" aria-hidden="true" />
    </button>
  )
}
