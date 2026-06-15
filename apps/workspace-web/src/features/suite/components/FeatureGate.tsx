import { type ReactNode } from 'react'
import { useNavigate } from 'react-router'
import { Lock, Clock, Ban, Download, type LucideIcon } from 'lucide-react'
import { Button, EmptyState, Skeleton, StateBanner } from '@nomik/ui'
import { useAvailableModules } from '../hooks/useSuite'
import { moduleStateOf, gateCopy, unlockLabel, findModule } from '../lib/featureGate'

// next-UX P6 (plan §4 "the client can(feature) hook", §13 "feature gating 4 states"). Wraps a module's own
// surface: renders it ONLY when the SERVER says the module is ON *and* installed for this workspace;
// otherwise the right blocked card — entitled-but-not-installed → Go to Suite · locked → upsell to the
// existing billing page · soon · OSS-stripped. The server is the authority — this is the route honoring it.
export function FeatureGate({ wsId, moduleId, name, children }: { wsId: string; moduleId: string; name: string; children: ReactNode }) {
  const { data, isLoading, isError, refetch } = useAvailableModules(wsId)
  const navigate = useNavigate()

  if (isLoading) return (
    <div className="mt-8 space-y-3" aria-busy="true" aria-label="Checking access">
      <Skeleton variant="text" width="w-40" />
      <Skeleton variant="block" className="h-24 w-full" />
    </div>
  )
  // A fetch failure is NOT "stripped from your edition" — fail closed (don't render the surface) but say so
  // honestly with a retry, instead of the misleading edition/locked copy the undefined-data path would show.
  if (isError) return (
    <StateBanner
      className="mt-8"
      tone="error"
      title="Couldn’t check access"
      body={`We couldn’t verify your access to ${name}. Try again in a moment.`}
      action={{ label: 'Retry', onClick: () => { void refetch() } }}
    />
  )

  const mod = findModule(data, moduleId)
  // Live only when entitled (state==='on') AND installed.
  if (mod?.state === 'on' && mod.installed) return <>{children}</>

  let glyph: LucideIcon
  let title: string
  let body: string
  let extra: string | null = null
  let cta: { label: string; to: string } | null = null

  if (mod?.state === 'on') {
    // Entitled but not installed yet — send them to the marketplace to activate it.
    glyph = Download
    title = `Install ${name}`
    body = `${name} is available on your plan — install it from the Suite to start using it.`
    cta = { label: 'Go to Suite', to: `/workspaces/${wsId}/suite` }
  } else {
    const state = moduleStateOf(data, moduleId)
    const copy = gateCopy(state, name)
    glyph = state === 'locked' ? Lock : state === 'soon' ? Clock : Ban
    title = copy.title
    body = copy.body
    extra = unlockLabel(mod?.unlocksWith)
    if (copy.upsell) cta = { label: 'See plans', to: `/workspaces/${wsId}/manage/billing` }
  }

  return (
    <EmptyState
      className="mt-8"
      icon={glyph}
      title={title}
      description={extra ? <>{body}<span className="mt-1.5 block font-medium text-foreground">{extra}</span></> : body}
      action={cta ? <Button onClick={() => navigate(cta.to)}>{cta.label}</Button> : undefined}
    />
  )
}
