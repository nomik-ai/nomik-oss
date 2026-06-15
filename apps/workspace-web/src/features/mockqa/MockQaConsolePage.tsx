/**
 * /__qamock — Mock QA Console (root, dev-only).
 *
 * DEV-ONLY: App.tsx gates the route behind import.meta.env.DEV ||
 * VITE_ENABLE_PREVIEW and lazy-imports it so it tree-shakes out of production.
 *
 * The operator's mock-environment control surface — NOT an agent-activity view
 * (how Nomik + the fleet organize a project lives in the project view). Here:
 *   · pick any workspace (toggle),
 *   · see EVERY connector the mock system simulates,
 *   · ENABLE / DISABLE each one,
 *   · inspect a connector's mock DATA (its seeded + mutated world).
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useSearchParams } from 'react-router'
import { AlertTriangle, ChevronRight, Database, Plug, PlugZap, RefreshCw, Search } from 'lucide-react'
import { Badge, Button, Card, CardContent, Icon, Input, SimpleSelect } from '@nomik/ui'
import { mockQaApi, type MockConnector, type MockWorld, type WorkspaceRef } from './api/mockQaApi'

export function MockQaConsolePage() {
  const [params, setParams] = useSearchParams()
  const [workspaces, setWorkspaces] = useState<WorkspaceRef[]>([])
  const wsId = params.get('ws') ?? workspaces[0]?.id ?? ''
  const [connectors, setConnectors] = useState<MockConnector[]>([])
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [search, setSearch] = useState('')
  const [showAll, setShowAll] = useState(false)
  const [busyKind, setBusyKind] = useState<string | null>(null)

  // Workspaces (the picker) — once.
  useEffect(() => { void mockQaApi.workspaces().then(setWorkspaces).catch(() => setWorkspaces([])) }, [])

  const load = useCallback(async (id: string) => {
    if (!id) return
    setLoading(true); setError(null)
    try { setConnectors((await mockQaApi.connectors(id)).connectors) }
    catch (e) {
      setConnectors([])
      setError(mockQaApi.isApiError(e) && e.status === 404
        ? 'Mock environment is OFF (workspaces-api is not running with MOCK_PROVIDER_CLOUD).'
        : (e as Error).message)
    } finally { setLoading(false) }
  }, [])

  useEffect(() => { void load(wsId) }, [wsId, load])

  const toggle = useCallback(async (c: MockConnector) => {
    if (!wsId) return
    setBusyKind(c.kind)
    try {
      if (c.enabled && c.bindingId) await mockQaApi.disable(wsId, c.bindingId)
      else await mockQaApi.enable(wsId, c.kind)
      await load(wsId)
    } catch (e) { setError((e as Error).message) }
    finally { setBusyKind(null) }
  }, [wsId, load])

  const q = search.trim().toLowerCase()
  const filtered = useMemo(() => {
    let rows = connectors
    if (q) rows = rows.filter((c) => c.displayName.toLowerCase().includes(q) || c.kind.includes(q) || c.category.toLowerCase().includes(q))
    // Default view keeps it snappy over 700 kinds: enabled + head sims only;
    // search or "show all" reveals the full marketplace long tail.
    else if (!showAll) rows = rows.filter((c) => c.enabled || c.head)
    return rows
  }, [connectors, q, showAll])

  const enabledCount = connectors.filter((c) => c.enabled).length

  return (
    <div className="mx-auto max-w-5xl px-6 py-8 space-y-5">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold flex items-center gap-2"><Icon icon={Database} size="md" /> Mock QA Console</h1>
          <p className="text-sm text-muted-foreground">Enable connectors + inspect their mock data, per workspace. Dev-only.</p>
        </div>
        <div className="flex items-center gap-2">
          <SimpleSelect
            className="h-9 w-auto min-w-[12rem]"
            value={wsId || undefined}
            onValueChange={(v) => setParams((p) => { p.set('ws', v); return p }, { replace: true })}
            options={workspaces.map((w) => ({ value: w.id, label: w.name }))}
            placeholder={workspaces.length === 0 ? 'No workspaces' : 'Select workspace'}
            aria-label="Workspace"
          />
          <Button size="sm" variant="outline" onClick={() => void load(wsId)} className="gap-1.5"><RefreshCw className="h-3.5 w-3.5" /> Refresh</Button>
        </div>
      </header>

      {error ? (
        <Card><CardContent className="flex items-start gap-2 py-3 text-sm"><Icon icon={AlertTriangle} size="sm" className="shrink-0 text-warning-ink" /><span>{error}</span></CardContent></Card>
      ) : null}

      {connectors.length > 0 ? (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <Badge variant="secondary">{connectors.length} connectors simulated</Badge>
          <Badge variant="secondary" className="gap-1"><Icon icon={PlugZap} size="xs" className="text-positive-ink" /> {enabledCount} enabled</Badge>
        </div>
      ) : null}

      {/* Search */}
      <div className="relative">
        <Icon icon={Search} size="sm" className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
        <Input className="pl-9" placeholder="Search all connectors (name, kind, category)…" value={search} onChange={(e) => setSearch(e.target.value)} />
      </div>

      {loading && connectors.length === 0 ? <p className="text-sm text-muted-foreground">Loading…</p> : null}

      <div className="space-y-1.5">
        {filtered.map((c) => (
          <ConnectorRow key={c.kind} connector={c} wsId={wsId} busy={busyKind === c.kind} onToggle={() => void toggle(c)} />
        ))}
      </div>

      {!q && !showAll && connectors.length > filtered.length ? (
        <Button variant="ghost" size="sm" onClick={() => setShowAll(true)} className="text-muted-foreground">
          Show all {connectors.length} connectors ({connectors.length - filtered.length} more) — or search above
        </Button>
      ) : null}
    </div>
  )
}

function ConnectorRow({ connector: c, wsId, busy, onToggle }: { connector: MockConnector; wsId: string; busy: boolean; onToggle: () => void }) {
  const [open, setOpen] = useState(false)
  const [world, setWorld] = useState<MockWorld | null>(null)
  const [loadingWorld, setLoadingWorld] = useState(false)

  const expand = async () => {
    const next = !open
    setOpen(next)
    if (next && !world && wsId) {
      setLoadingWorld(true)
      try { setWorld(await mockQaApi.world(wsId, c.kind)) }
      catch (e) { setWorld({ kind: c.kind, materialized: false, world: { error: (e as Error).message } }) }
      finally { setLoadingWorld(false) }
    }
  }

  return (
    <Card>
      <CardContent className="py-2.5">
        <div className="flex items-center gap-3">
          <button onClick={expand} className="flex flex-1 items-center gap-2 min-w-0 text-left">
            <ChevronRight className={`h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform ${open ? 'rotate-90' : ''}`} />
            <Icon icon={c.enabled ? PlugZap : Plug} size="sm" className={c.enabled ? 'text-positive-ink' : 'text-muted-foreground'} />
            <span className="font-medium truncate">{c.displayName}</span>
            <span className="font-mono text-label-xs text-muted-foreground truncate">{c.kind}</span>
            <Badge variant="secondary" size="xs" className="shrink-0">{c.category}</Badge>
            {c.head ? <Badge variant="secondary" size="xs" className="shrink-0">rich</Badge> : null}
          </button>
          <Button
            size="sm"
            variant={c.enabled ? 'outline' : 'default'}
            disabled={busy || !wsId}
            onClick={onToggle}
            className="shrink-0 gap-1.5"
          >
            {busy ? '…' : c.enabled ? 'Disable' : 'Enable'}
          </Button>
        </div>
        {open ? (
          <div className="mt-2 border-t border-border/50 pt-2">
            {loadingWorld ? <p className="text-xs text-muted-foreground">Loading data…</p>
              : !world?.materialized || !world.world
                ? <p className="text-xs text-muted-foreground">No mock data yet — this connector hasn’t been read/written. Enable + run something that uses it.</p>
                : (
                  <details open className="text-xs">
                    <summary className="cursor-pointer text-muted-foreground mb-1">
                      Mock data {Object.entries(world.world).filter(([, v]) => Array.isArray(v)).map(([k, v]) => `· ${(v as unknown[]).length} ${k}`).join(' ')}
                    </summary>
                    <pre className="max-h-[360px] overflow-auto rounded bg-muted/40 p-2 text-label-xs">{JSON.stringify(world.world, null, 2)}</pre>
                  </details>
                )}
          </div>
        ) : null}
      </CardContent>
    </Card>
  )
}
