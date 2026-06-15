import { useParams, useNavigate } from 'react-router'
import { toast } from 'sonner'
import {
  Blocks, Users, Receipt, LifeBuoy, BarChart3, Sparkles, Lock, Clock, ArrowUpRight, Database,
  MessagesSquare, Target, LayoutGrid, Workflow, Library, DollarSign, Plug, Megaphone, UserRound, type LucideIcon,
} from 'lucide-react'
import { Button, Callout, Card, CardContent, EmptyState, Icon, PageHeader, Skeleton, StateBanner, cn } from '@nomik/ui'
import { WorkspaceShell } from '@/features/workspaces/components/WorkspaceShell'
import { extractApiErrorMessage } from '@/shared/api/extractError'
import { useAvailableModules, useInstallModule, useUninstallModule } from '../hooks/useSuite'
import { stateMeta, sortModules, moduleAction, type ModuleTone } from '../lib/moduleView'
import { unlockLabel } from '../lib/featureGate'
import type { ResolvedModule } from '../api/types'

// next-UX P6 (M3), frame 12 — the suite marketplace. A "module" is a packaged, entitlement-gated capability
// (CRM, Finance, Support, Analytics) built from primitives the workspace already has. The server resolves
// each module's state (FLAG ∧ ENTITLEMENT ∧ EDITION → enabled / locked / coming-soon) and we render it.
// OSS builds strip the suite server-side, so an OSS workspace gets an honest, empty marketplace.

const MODULE_ICON: Record<string, LucideIcon> = {
  crm: Users, finance: Receipt, support: LifeBuoy, analytics: BarChart3, marketing: Megaphone, hr: UserRound,
}
// Tone → design-system tokens (no hex; T5 no-hex/no-legacy-brand gates).
const TONE_BADGE: Record<ModuleTone, string> = {
  on: 'bg-primary/10 text-primary',
  locked: 'bg-muted text-foreground',
  soon: 'bg-muted text-muted-foreground',
}
const TONE_ICON: Record<ModuleTone, LucideIcon> = { on: Sparkles, locked: Lock, soon: Clock }

// next-UX frame 50 — "always on · the core (every workspace)". The suite modules ride these
// primitives; anchoring them here makes the marketplace read as "add a function to a company
// that already works", not a pile of standalone apps. Static — these surfaces always exist.
const CORE_SURFACES: ReadonlyArray<{ label: string; icon: LucideIcon }> = [
  { label: 'Chat', icon: MessagesSquare },
  { label: 'Goals', icon: Target },
  { label: 'Board', icon: LayoutGrid },
  { label: 'Workflows', icon: Workflow },
  { label: 'Fleet', icon: Users },
  { label: 'Knowledge', icon: Library },
  { label: 'Cost', icon: DollarSign },
  { label: 'Connectors', icon: Plug },
]

// The records data plane — the typed grid every suite module is built on (CRM contacts, Finance
// invoices, Support tickets all ARE records), surfaced here as a first-class, always-available entry so
// the crew can open and edit any object type directly. Not entitlement-gated and deliberately kept out of
// the lean sidebar (nav-manifest), so the Suite page is its home. next-UX records-surface.html R1.
function RecordsEntry({ onOpen }: { onOpen: (route: string) => void }) {
  return (
    <Card padding="none" className="mt-8 transition-colors hover:border-primary/40">
      <button
        type="button"
        onClick={() => onOpen('records')}
        className="flex w-full items-center gap-4 rounded-lg p-4 text-left transition-colors hover:bg-muted/40"
      >
        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
          <Icon icon={Database} size="sm" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-2">
            <span className="text-sm font-semibold">Records</span>
            <span className="text-code-xs text-muted-foreground">the data plane</span>
          </span>
          <span className="mt-0.5 block text-sm text-muted-foreground">
            Browse and edit any object type — contacts, invoices, tickets or custom — in one typed grid with saved views, plus kanban, calendar and gallery.
          </span>
        </span>
        <Icon icon={ArrowUpRight} size="sm" className="shrink-0 text-muted-foreground" />
      </button>
    </Card>
  )
}

function CoreRow() {
  return (
    <section className="mt-8 rounded-lg border border-dashed border-border bg-muted/30 p-4">
      <div className="mb-3 flex items-center gap-2">
        <h2 className="text-label-xs font-semibold uppercase tracking-wider text-muted-foreground">Always on · the core</h2>
        <span className="text-code-xs text-muted-foreground">every workspace</span>
      </div>
      <div className="flex flex-wrap gap-2">
        {CORE_SURFACES.map((s) => (
          <span
            key={s.label}
            className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1 text-code-xs text-foreground/80"
          >
            <Icon icon={s.icon} size="xs" className="text-muted-foreground" /> {s.label}
          </span>
        ))}
      </div>
    </section>
  )
}

export function SuiteMarketplacePage() {
  const { wsId = '' } = useParams()
  const navigate = useNavigate()
  const { data: modules, isLoading, isError, refetch } = useAvailableModules(wsId)
  const install = useInstallModule(wsId)
  const uninstall = useUninstallModule(wsId)
  const sorted = sortModules(modules ?? [])
  const openModule = (route: string) => navigate(`/workspaces/${wsId}/${route}`)

  return (
    <WorkspaceShell subpath="suite">
      <div className="overflow-y-auto">
        <div className="w-full px-4 py-8 sm:px-6">
          <PageHeader
            icon={Blocks}
            title="Suite"
            description="Turn-key capabilities for your crew — CRM, Finance, Support, Analytics — built on the tools your workspace already has."
          />

          {isLoading ? (
            <div className="mt-8 grid gap-3 sm:grid-cols-2" aria-busy="true" aria-label="Loading modules">
              {[0, 1, 2, 3].map((i) => (
                <Card key={i}>
                  <CardContent className="space-y-3 p-5">
                    <Skeleton variant="block" className="h-10 w-10 rounded-lg" />
                    <Skeleton variant="text" width="w-24" />
                    <Skeleton variant="text" width="w-full" />
                    <Skeleton variant="button" />
                  </CardContent>
                </Card>
              ))}
            </div>
          ) : isError ? (
            <StateBanner
              className="mt-8"
              tone="error"
              title="Couldn't load the suite"
              body="Something went wrong fetching your modules."
              action={{ label: 'Retry', onClick: () => { void refetch() } }}
            />
          ) : sorted.length === 0 ? (
            <EmptyState
              className="mt-8"
              icon={Blocks}
              title="The suite isn't available"
              description="The suite is a Cloud capability — it isn't available on this edition."
            />
          ) : (
            <>
              <CoreRow />
              <RecordsEntry onOpen={openModule} />
              <div className="mb-3 mt-8 flex items-center gap-2">
                <h2 className="text-label-xs font-semibold uppercase tracking-wider text-muted-foreground">Add a function</h2>
                <span className="text-code-xs text-muted-foreground">each module brings a squad, a connector and a surface</span>
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                {sorted.map((m) => <ModuleTile key={m.id} module={m} onOpen={openModule} install={install} uninstall={uninstall} />)}
              </div>
            </>
          )}
        </div>
      </div>
    </WorkspaceShell>
  )
}

function ModuleTile({ module, onOpen, install, uninstall }: {
  module: ResolvedModule
  onOpen: (route: string) => void
  install: ReturnType<typeof useInstallModule>
  uninstall: ReturnType<typeof useUninstallModule>
}) {
  const { wsId = '' } = useParams()
  const navigate = useNavigate()
  const meta = stateMeta(module.state)
  const action = moduleAction(module.state, module.installed)
  const Glyph = MODULE_ICON[module.id] ?? Blocks
  const StateGlyph = TONE_ICON[meta.tone]
  // next-UX frame 50 — a LOCKED tile names the plan that unlocks it ON THE FACE (PRO / BUSINESS),
  // so you see *which* plan each module needs without opening the upsell. Falls back to the generic
  // state label when no concrete plan rides the module.
  const badgeLabel = module.state === 'locked' && module.unlocksWith?.planName ? module.unlocksWith.planName : meta.label
  const busy = (install.isPending && install.variables === module.id) || (uninstall.isPending && uninstall.variables === module.id)

  const onCta = () => {
    if (action.intent === 'open' && module.route) {
      onOpen(module.route)
    } else if (action.intent === 'install') {
      install.mutate(module.id, {
        onSuccess: () => toast.success(`${module.name} installed`),
        onError: (err) => toast.error("Couldn't install", { description: extractApiErrorMessage(err) }),
      })
    } else if (action.intent === 'upgrade') {
      // Navigate to billing/plans — the upsell is already inline on the tile; this is the follow-through CTA.
      navigate(`/workspaces/${wsId}/manage/billing`)
    }
  }

  return (
    <Card className={cn('flex flex-col', module.state === 'locked' && 'border-info/30')}>
      <CardContent className="flex flex-1 flex-col gap-3 p-5">
        <div className="flex items-start justify-between gap-2">
          <span className="flex h-10 w-10 items-center justify-center rounded-lg bg-muted text-muted-foreground">
            <Icon icon={Glyph} size="sm" />
          </span>
          <span className={cn('inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-label-xs font-medium', TONE_BADGE[meta.tone])}>
            <Icon icon={StateGlyph} size="xs" /> {badgeLabel}
          </span>
        </div>
        <div className="flex-1">
          <h3 className="text-sm font-semibold">{module.name}</h3>
          <p className="mt-1 text-sm text-muted-foreground">{module.description}</p>
        </div>

        {/* LOCKED — inline upsell replaces toast. Wireframe frame 51: value copy + Upgrade CTA in place. */}
        {module.state === 'locked' && (
          <LockedUpsell module={module} onUpgrade={onCta} />
        )}

        {/* Non-locked CTAs: open / install / uninstall */}
        {module.state !== 'locked' && action.label && (
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              variant={action.intent === 'open' ? 'default' : 'outline'}
              onClick={onCta}
              disabled={busy}
            >
              {busy && action.intent === 'install' ? 'Installing…' : action.label}
            </Button>
            {module.installed && (
              // Show Uninstall whenever installed — INCLUDING a locked-but-installed module (entitlement
              // downgraded after install) so the user can clean up the orphaned install row, not just when on.
              <Button
                size="sm"
                variant="ghost"
                className="text-muted-foreground hover:text-destructive"
                disabled={busy}
                onClick={() => uninstall.mutate(module.id, {
                  onSuccess: () => toast.success(`${module.name} uninstalled`),
                  onError: (err) => toast.error("Couldn't uninstall", { description: extractApiErrorMessage(err) }),
                })}
              >
                Uninstall
              </Button>
            )}
          </div>
        )}

        {/* Locked + installed (downgrade scenario): still show uninstall to clean up */}
        {module.state === 'locked' && module.installed && (
          <Button
            size="sm"
            variant="ghost"
            className="self-start text-muted-foreground hover:text-destructive"
            disabled={busy}
            onClick={() => uninstall.mutate(module.id, {
              onSuccess: () => toast.success(`${module.name} uninstalled`),
              onError: (err) => toast.error("Couldn't uninstall", { description: extractApiErrorMessage(err) }),
            })}
          >
            Uninstall
          </Button>
        )}
      </CardContent>
    </Card>
  )
}

// Wireframe frame 51 (f49): the LOCKED tile carries its upsell IN PLACE.
// Shows: "Upgrade to unlock {name}" header + plan value copy + Upgrade button → billing.
// Never a toast; the decision to upgrade starts here, on the tile.
function LockedUpsell({ module, onUpgrade }: {
  module: ResolvedModule
  onUpgrade: () => void
}) {
  const planLine = unlockLabel(module.unlocksWith)
  return (
    <Callout variant="info" size="lg" className="flex flex-col gap-2.5" role="status">
      <div>
        <p className="text-sm font-semibold leading-snug">Upgrade to unlock {module.name}</p>
        {planLine && (
          <p className="mt-1 text-xs text-muted-foreground">{planLine}</p>
        )}
      </div>
      <Button
        size="sm"
        variant="outline"
        className="self-start border-info/40 text-info hover:bg-info-tint hover:text-info"
        onClick={onUpgrade}
        aria-label={`Upgrade plan to unlock ${module.name}`}
      >
        Upgrade <Icon icon={ArrowUpRight} size="xs" className="ml-1" />
      </Button>
    </Callout>
  )
}
