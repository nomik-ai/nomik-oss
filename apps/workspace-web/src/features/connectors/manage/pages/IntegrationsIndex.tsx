// 🟦 PRESENTATION — Integrations Index (replaces VaultPage).
//
// The single place an operator sees every external service their workspace
// is connected to (LLM providers + Stripe/Slack/GitHub + future kinds).
//
// Two sections:
//   • Connected — list of active ConnectorBindings (revoke + last-used).
//   • Browse — catalog cards (one per registered Connector). Per LLM kind
//     the primary action is the paste-an-API-key modal; per OAuth kind it's
//     the OAuth start flow.
//
// The vault page (pre-2026-05-24) was a generic key-name CRUD. This page is
// connector-aware — it knows kinds, auth modes, the ToS guardrail, and the
// fleet-status gate (when an LLM connector becomes active, the workspace
// fleet boots — that's the one-line value proposition for a brand-new user).

import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { useSearchParams } from 'react-router'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowRight, Cpu, Plug } from 'lucide-react'
import { Alert, AlertDescription, Button, EmptyState, Icon, Input, Label, LoadingState, PageHeader, SearchInput, Skeleton, StateBanner } from '@nomik/ui'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@nomik/ui'
import { Dialog, DialogContent, DialogTitle } from '@nomik/ui'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@nomik/ui'
import { useWorkspaceStore } from '@/features/workspaces/stores/workspaceStore'
import { connectionsApi, type AuthMode, type CatalogEntry, type ConnectorBinding, type ConnectorKind } from '../api/connectionsApi'
import { extractApiErrorMessage } from '@/shared/api/extractError'
import { WORKSPACES_API_URL } from '@/shared/api/client'
import { ConnectorCard } from '../components/ConnectorCard'
import { ConnectionRow } from '../components/ConnectionRow'
import { ConnectionDetailPanel } from '../components/ConnectionDetailPanel'
import { useDetailParam } from '@/shared/resource-view'
import { ConnectMethodSheet } from '../components/ConnectMethodSheet'
import type { BindingScope, PersonalConnection } from '../api/connectionsApi'
import { useMembersQuery } from '@/features/members/hooks/useMembers'
import { useAuthStore } from '@/features/auth/stores/authStore'
import { useFormatters } from '@/shared/intl'
import { ApiKeyPasteModal } from '../components/ApiKeyPasteModal'
import { AdminKeyOneShotModal } from '../components/AdminKeyOneShotModal'
import { AnthropicWifSetupModal } from '../components/AnthropicWifSetupModal'
import { VertexWifSetupModal } from '../components/VertexWifSetupModal'
import { GoogleWorkspaceDwdSetupModal } from '../components/GoogleWorkspaceDwdSetupModal'
import { TriggersModal } from '../components/TriggersModal'
import { CONNECTOR_META, connectMethodsFor } from '../catalog/meta'
import { CATEGORY_META, CATEGORY_ORDER, categoryForEntry, type ConnectorCategory } from '../catalog/categories'
import { isFeLlmKind } from '@nomik/widgets/connectors/llmProviders'

// `scope` lets the same surface serve two sidebar entries:
//   • 'all'  → the full Integrations catalog (Slack, Stripe, payment rails, …).
//   • 'llm'  → just the AI providers an agent thinks with (the "Providers" page
//     under the Agents group). LLM connectors are the ONLY ones with fleet
//     lifecycle consequences, so they earn a focused, jargon-free surface
//     instead of being buried in a 50-item grid.
export type ConnectorScope = 'all' | 'llm'

// "Start here" providers — the popular, well-supported LLM connectors a
// first-timer should reach for instead of scanning ~18 peer AI cards. Marked
// with a "Popular" tag on the card (until connected); not an exhaustive list.
const RECOMMENDED_PROVIDERS = new Set<ConnectorKind>(['anthropic', 'openai', 'google', 'deepseek'])

// CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING — the kinds that can be a PERSONAL ("acts as me")
// connector (the 3 `either` kinds; everything else is workspace-only). Drives the Personal tab's
// short catalog AND the loud-consent on the Workspace tab (sharing YOUR token with the team).
const PERSONAL_CAPABLE_KINDS = new Set<ConnectorKind>(['github', 'slack', 'google_workspace'])

/** Centers an inline setup card in a real overlay (backdrop · focus-trap · Esc ·
 *  click-outside) via the Dialog primitive — so clicking "Connect" on a card
 *  lower in the catalog shows the modal where the eye is, not off-screen at the
 *  page top. DialogContent is stripped to a transparent shell so the inner card
 *  stays the visible panel; the sr-only title satisfies the dialog a11y contract. */
function ModalShell({ open, onClose, title, children }: { open: boolean; onClose: () => void; title: string; children: ReactNode }) {
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onClose() }}>
      <DialogContent hideClose className="max-w-lg border-0 bg-transparent p-0 shadow-none">
        <DialogTitle className="sr-only">{title}</DialogTitle>
        {children}
      </DialogContent>
    </Dialog>
  )
}

/** A pill toggle for the quick category filter. Active = filled (secondary), idle = outlined.
 *  `aria-pressed` makes the toggle state legible to assistive tech. */
function CategoryChip({ active, onClick, children }: { active: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <Button
      type="button"
      size="sm"
      variant={active ? 'secondary' : 'outline'}
      aria-pressed={active}
      onClick={onClick}
      className="rounded-full"
    >
      {children}
    </Button>
  )
}

export function IntegrationsIndex({ scope = 'all' }: { scope?: ConnectorScope } = {}) {
  const { currentWorkspace } = useWorkspaceStore()
  if (!currentWorkspace) {
    return (
      <Alert>
        <AlertDescription>Select a workspace to manage its integrations.</AlertDescription>
      </Alert>
    )
  }
  return <IntegrationsBody workspaceId={currentWorkspace.id} scope={scope} />
}

function IntegrationsBody({ workspaceId, scope }: { workspaceId: string; scope: ConnectorScope }) {
  const fmt = useFormatters()
  const queryClient = useQueryClient()
  const catalog = useQuery({
    queryKey: ['connectors', workspaceId, 'catalog'],
    queryFn: () => connectionsApi.catalog(workspaceId),
  })
  const bindings = useQuery({
    queryKey: ['connectors', workspaceId, 'bindings'],
    queryFn: () => connectionsApi.listBindings(workspaceId),
  })
  const bindingDetail = useDetailParam('binding')
  // CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING — the Personal tab shows MY OWN personal connectors,
  // resolved server-side (filtered to req.principal.id), then narrowed to THIS workspace below. The
  // members list resolves a personal binding's owner → a display name for the owner governance view.
  const myPersonal = useQuery({
    queryKey: ['me-connections'],
    queryFn: () => connectionsApi.listPersonalConnections(),
  })
  const members = useMembersQuery(workspaceId)
  const user = useAuthStore((s) => s.user)
  const myRole = members.data?.find((m) => m.email === user?.email)?.role

  // OAuth popup hand-shake: the callback page (workspaces-api ConnectorsController.callbackPage)
  // postMessages `{ source: 'nomik-oauth-callback', status, kind, ... }` to window.opener
  // before closing itself. Listening here invalidates the bindings query instantly so a
  // freshly-connected provider flips from "Connect" to "Connected" without waiting for the
  // window-focus refetch. SECURITY — gate on e.origin (workspaces-api origin, where the callback
  // page is served, OR our own app origin), derived from runtimeConfig: a foreign page could
  // otherwise postMessage a spoofed `{source:'nomik-oauth-callback'}` to force a refetch. The
  // source-tag is no longer the sole guard. (Dev tunnel: WORKSPACES_API_URL resolves to the
  // tunnel host in that topology, so the origin still matches.)
  useEffect(() => {
    const onMessage = (e: MessageEvent): void => {
      if (e.origin !== window.location.origin) {
        try { if (e.origin !== new URL(WORKSPACES_API_URL).origin) return } catch { return }
      }
      const data = e.data as { source?: string } | null
      if (!data || data.source !== 'nomik-oauth-callback') return
      void queryClient.invalidateQueries({ queryKey: ['connectors', workspaceId, 'bindings'] })
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [queryClient, workspaceId])

  // One active setup modal at a time, keyed by (kind, method). Collapses the
  // former paste-kind + 4 per-deriver booleans into a single active key (the
  // reducer this file's old comment asked for once a 4th method landed) — the
  // render switches on `setup` to mount the right modal. Reused by both "start a
  // connection" (chooser → runMethod) and "reconfigure" paths.
  const [setupModal, setSetupModal] = useState<{ kind: ConnectorKind; setup: AuthMode } | null>(null)
  // The method chooser sheet — open only when a connector has >1 way to connect.
  const [chooser, setChooser] = useState<{ entry: CatalogEntry; methods: ReturnType<typeof connectMethodsFor> } | null>(null)
  // Subdomain-templated OAuth (e.g. Zendesk) — a styled input dialog replaces the
  // native window.prompt (no T5 styling, no focus trap, blocked in some embeds).
  const [subdomainPrompt, setSubdomainPrompt] = useState<
    { kind: ConnectorKind; promptText: string; scopeOpts?: { bindingScope?: BindingScope; acknowledgedSharePersonalAccount?: boolean } } | null
  >(null)
  const [subdomainValue, setSubdomainValue] = useState('')
  // Shared-token consent — a styled AlertDialog replaces the native window.confirm.
  const [shareConsent, setShareConsent] = useState<ConnectorKind | null>(null)
  // CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING — Workspace vs Personal is now a TAB, not a per-connect
  // radio: the tab you're on decides the scope of what you connect (no "how should this connect?" popup).
  const [tab, setTab] = useState<'workspace' | 'personal'>('workspace')
  const [govError, setGovError] = useState<string | null>(null)
  // Phase E — per-binding inbound triggers panel. Modal renders the
  // TriggersTab keyed by binding (kind + bindingId + displayName for the
  // header). Closed when null; opened when the card's Triggers button
  // fires + we resolve the workspace's active binding for that kind.
  const [triggersFor, setTriggersFor] = useState<{
    kind: ConnectorKind
    /** All active bindings of `kind`. Tier 3.3 — modal renders a picker
     *  when length > 1; otherwise the single binding is auto-selected. */
    bindings: Array<{ id: string; label: string }>
    initialBindingId: string
    displayName: string
  } | null>(null)
  // Free-text catalog filter. Matches on displayName + kind + the card's
  // one-line description (case-insensitive substring). When non-empty, empty
  // sections are hidden so the page reads like a search result, not a sparse grid.
  const [search, setSearch] = useState('')
  // Quick category filter (the catalog has 50+ connectors). 'all' shows every
  // category row. Arriving via the runtime-api deep link (?suggest=llm — a
  // fleet-dormant agent needs a provider) lands pre-focused on AI providers so
  // the user isn't dropped into a 50-item wall.
  const [searchParams] = useSearchParams()
  const [activeCategory, setActiveCategory] = useState<ConnectorCategory | 'all'>(
    searchParams.get('suggest') === 'llm' ? 'ai' : 'all',
  )

  // Only one overlay at a time. Used as the first step of every opener.
  const closeAllModals = () => {
    setSetupModal(null)
    setChooser(null)
    setTriggersFor(null)
    setSubdomainPrompt(null)
    setShareConsent(null)
  }

  // Subdomain-templated connectors — operator must supply their tenant
  // subdomain before the OAuth flow starts (Zendesk lives under
  // `<sub>.zendesk.com`). Add a kind here AND set
  // `oauth.{authorizeUrl,tokenUrl}` containing `{subdomain}` on the connector
  // registry entry; the backend's OAuth-start route validates + substitutes.
  const SUBDOMAIN_PROMPT: Partial<Record<ConnectorKind, string>> = {
    zendesk: 'Your Zendesk subdomain (the part before .zendesk.com — e.g. `acme`):',
  }

  // Start the OAuth popup with an already-resolved subdomain (if the kind needs one).
  const startOauth = async (
    kind: ConnectorKind,
    opts?: { subdomain?: string; scopeOpts?: { bindingScope?: BindingScope; acknowledgedSharePersonalAccount?: boolean } },
  ) => {
    setGovError(null)
    try {
      const { redirectUrl } = await connectionsApi.oauthStart(workspaceId, kind, {
        ...(opts?.subdomain ? { subdomain: opts.subdomain } : {}),
        ...(opts?.scopeOpts?.bindingScope ? { bindingScope: opts.scopeOpts.bindingScope } : {}),
        ...(opts?.scopeOpts?.acknowledgedSharePersonalAccount ? { acknowledgedSharePersonalAccount: true } : {}),
      })
      // Popup mode — keeps the operator's place in the index. The callback
      // page (ConnectorsController.callbackPage) postMessages back to
      // window.opener and then calls window.close(). Both require an opener
      // relationship, so we do NOT pass `noopener,noreferrer` here — the
      // popup origin is our own workspaces-api, not third-party content, so
      // the security trade-off is the right way around.
      window.open(redirectUrl, 'nomik-oauth', 'popup,width=540,height=720')
    } catch (err) {
      // Surface the failure (popup never opened) instead of swallowing it — feeds
      // the existing governance error banner in both tabs.
      setGovError(extractApiErrorMessage(err))
    }
  }

  // Route OAuth: subdomain-templated kinds first collect the subdomain via a styled
  // dialog (replacing the native window.prompt); everything else starts immediately.
  const oauthConnect = (
    kind: ConnectorKind,
    scopeOpts?: { bindingScope?: BindingScope; acknowledgedSharePersonalAccount?: boolean },
  ) => {
    const promptText = SUBDOMAIN_PROMPT[kind]
    if (promptText) {
      setSubdomainValue('')
      setSubdomainPrompt({ kind, promptText, scopeOpts })
      return
    }
    void startOauth(kind, { scopeOpts })
  }

  // Commit the subdomain dialog → start OAuth with the entered tenant subdomain.
  const submitSubdomain = () => {
    if (!subdomainPrompt) return
    const sub = subdomainValue.trim().toLowerCase()
    if (!sub) return
    const { kind, scopeOpts } = subdomainPrompt
    setSubdomainPrompt(null)
    setSubdomainValue('')
    void startOauth(kind, { subdomain: sub, scopeOpts })
  }

  // Run a chosen connection method: OAuth is a browser popup; every other method
  // opens its setup modal (the render switches on `setup`). One source of routing
  // for the chooser sheet, the single-method direct path, and reconfigure.
  // WORKSPACE-tab connect — the tab already decided the scope (workspace/shared). For a user-token
  // kind (github/slack/google_workspace), a shared install exposes the installer's private data to
  // the whole team, so we demand loud, explicit consent first (no silent token-sharing).
  const runMethod = (kind: ConnectorKind, setup: AuthMode) => {
    closeAllModals()
    if (setup === 'oauth') {
      if (PERSONAL_CAPABLE_KINDS.has(kind)) {
        // Loud, explicit consent before sharing a personal login workspace-wide —
        // a styled AlertDialog (replacing the native window.confirm).
        setShareConsent(kind)
        return
      }
      void oauthConnect(kind, { bindingScope: 'workspace' })
      return
    }
    setSetupModal({ kind, setup })
  }

  // PERSONAL-tab connect — the tab decided the scope: bind to ME (principal), used only on my behalf.
  // All 3 personal-capable kinds connect via OAuth as the installer's own account; no radio, no sheet.
  const connectPersonal = (kind: ConnectorKind) => {
    void oauthConnect(kind, { bindingScope: 'principal' })
  }

  // The card's one "Connect": open the chooser when there's a real choice,
  // else run the single method directly (most connectors stay one-click).
  const onConnect = (entry: CatalogEntry) => {
    const methods = connectMethodsFor(entry)
    if (methods.length === 0) return
    if (methods.length === 1) { runMethod(entry.kind, methods[0]!.setup); return }
    closeAllModals()
    setChooser({ entry, methods })
  }

  // Disable the card CTA only when the connector's SOLE method is OAuth and the
  // server has no client env (multi-method connectors always have another path;
  // the chooser disables individual unavailable OAuth methods).
  const connectDisabledFor = (entry: CatalogEntry): boolean => {
    const methods = connectMethodsFor(entry)
    return methods.length === 1 && methods[0]!.setup === 'oauth' && !entry.configured
  }

  const hasBinding = (kind: ConnectorKind): boolean =>
    Boolean(bindings.data?.some((b: ConnectorBinding) => b.kind === kind && b.status === 'active'))

  /** All active bindings for a kind — Tier 3.3 surfaces this to the
   *  TriggersModal so multi-binding workspaces (two Slacks etc.) get a
   *  picker. Single-binding cards behave identically to before. */
  const activeBindingsOf = (kind: ConnectorKind): ConnectorBinding[] =>
    bindings.data?.filter((b: ConnectorBinding) => b.kind === kind && b.status === 'active') ?? []

  /** Short, identifying label per binding. The bindings API today doesn't
   *  return per-account metadata (e.g. Slack team name) so we fall back to
   *  the id suffix — enough for the operator to disambiguate when 2-3
   *  bindings of the same kind exist. Once the bindings response carries
   *  account-level labels this becomes `b.accountName ?? <fallback>`. */
  const labelFor = (b: ConnectorBinding, index: number): string =>
    `Binding ${index + 1} · ${b.id.slice(0, 8)}`

  const openTriggers = (kind: ConnectorKind, entry: CatalogEntry) => {
    const list = activeBindingsOf(kind)
    if (list.length === 0) return
    closeAllModals()
    setTriggersFor({
      kind,
      bindings: list.map((b, i) => ({ id: b.id, label: labelFor(b, i) })),
      initialBindingId: list[0]!.id,
      displayName: entry.displayName,
    })
  }

  // Shared row list for the Workspace + Personal connected sections (CONNECTOR-PRINCIPAL-BINDING §11.1).
  const renderConnectionList = (list: ConnectorBinding[]) => (
    <ul className="divide-y divide-border/40">
      {list.map((b: ConnectorBinding) => {
        const catEntry = catalogByKind.get(b.kind)
        return (
          <ConnectionRow
            key={b.id}
            workspaceId={workspaceId}
            binding={b}
            onShowTriggers={catEntry?.inbound ? () => openTriggers(b.kind, catEntry) : undefined}
            onOpen={() => bindingDetail.open(b.id)}
          />
        )
      })}
    </ul>
  )

  const activeBindings = (bindings.data ?? []).filter(
    (b: ConnectorBinding) =>
      (b.status === 'active' || b.status === 'broken') && (scope === 'all' || isFeLlmKind(b.kind)),
  )
  // CONNECTOR-PRINCIPAL-BINDING §11.1 — split shared (workspace) from per-member (personal) bindings.
  // A personal binding (bound_principal_id set) is only invokable on that member's behalf; surfacing
  // them in their own section makes the distinction legible instead of an invisible token swap.
  const workspaceBindings = activeBindings.filter((b: ConnectorBinding) => !b.boundPrincipalId)
  // ALL personal bindings in this workspace (every member's) — for the OWNER governance view only.
  const personalBindings = activeBindings.filter((b: ConnectorBinding) => b.boundPrincipalId)

  // MY personal connectors in THIS workspace (the Personal tab) — server-resolved to me, then scoped
  // to the current workspace (a personal binding lives in one workspace).
  const myPersonalInWs = (myPersonal.data ?? []).filter((c) => c.workspaceId === workspaceId)
  const hasPersonalBinding = (kind: ConnectorKind): boolean => myPersonalInWs.some((c) => c.kind === kind)
  // Owner/admin governance: resolve a personal binding's owner → a member name from the roster.
  const isAdmin = myRole === 'owner' || myRole === 'admin'
  const memberName = (principalId: string | null | undefined): string =>
    (principalId && members.data?.find((m) => m.principalId === principalId)?.displayName) ||
    (principalId && members.data?.find((m) => m.principalId === principalId)?.email) ||
    'a member'

  const disconnectPersonal = async (id: string) => {
    setGovError(null)
    try {
      await connectionsApi.disconnectPersonalConnection(id)
      void queryClient.invalidateQueries({ queryKey: ['me-connections'] })
      void queryClient.invalidateQueries({ queryKey: ['connectors', workspaceId, 'bindings'] })
    } catch (err) {
      setGovError(extractApiErrorMessage(err))
    }
  }
  const revokeBinding = async (id: string) => {
    setGovError(null)
    try {
      await connectionsApi.revoke(workspaceId, id)
      void queryClient.invalidateQueries({ queryKey: ['connectors', workspaceId, 'bindings'] })
    } catch (err) {
      setGovError(extractApiErrorMessage(err))
    }
  }

  // The catalog entries connectable on the Personal tab — only the personal-capable kinds.
  const personalCatalog = (catalog.data ?? []).filter((e) => PERSONAL_CAPABLE_KINDS.has(e.kind))

  // Catalog entry by kind — lets a Connected row resolve its connector's
  // displayName + inbound (Triggers) affordance without prop-drilling.
  const catalogByKind = useMemo(
    () => new Map((catalog.data ?? []).map((e) => [e.kind, e])),
    [catalog.data],
  )

  // Filter + group the catalog. Done in useMemo so re-typing in the search box
  // doesn't re-bucket on every keystroke unless the catalog or query changed.
  const sectioned = useMemo(() => {
    const q = search.trim().toLowerCase()
    // 'llm' scope keeps only the AI providers so the Providers page reads as a
    // focused shortlist, not the whole catalog.
    const all = (catalog.data ?? []).filter((e) => scope === 'all' || isFeLlmKind(e.kind))
    const matched = q
      ? all.filter(
          (e) =>
            e.displayName.toLowerCase().includes(q) ||
            (e.kind as string).toLowerCase().includes(q) ||
            // Tolerate a catalog kind with no frontend metadata yet (a backend
            // connector ahead of CONNECTOR_META) — match on name/kind only.
            (CONNECTOR_META[e.kind]?.description ?? '').toLowerCase().includes(q),
        )
      : all
    const buckets = new Map<ConnectorCategory, CatalogEntry[]>()
    for (const entry of matched) {
      const cat = categoryForEntry(entry)
      const list = buckets.get(cat) ?? []
      list.push(entry)
      buckets.set(cat, list)
    }
    // Sort each bucket by displayName for predictable in-section order.
    for (const list of buckets.values()) {
      list.sort((a, b) => a.displayName.localeCompare(b.displayName))
    }
    return CATEGORY_ORDER.flatMap((cat) => {
      const items = buckets.get(cat)
      if (!items || items.length === 0) return []
      return [{ category: cat, items }]
    })
  }, [catalog.data, search, scope])

  const totalMatches = sectioned.reduce((n, s) => n + s.items.length, 0)

  // Category chips reflect the FULL catalog (stable regardless of search), in canonical order.
  const availableCategories = useMemo(() => {
    const present = new Set((catalog.data ?? []).map((e) => categoryForEntry(e)))
    return CATEGORY_ORDER.filter((c) => present.has(c))
  }, [catalog.data])
  // The quick-filter chip narrows which category rows render; search narrows within them.
  const visibleSections =
    activeCategory === 'all' ? sectioned : sectioned.filter((s) => s.category === activeCategory)

  return (
    <div className="space-y-6">
      <PageHeader
        icon={scope === 'llm' ? Cpu : Plug}
        title={scope === 'llm' ? 'Providers' : 'Integrations'}
        description={
          scope === 'llm'
            ? 'The AI models your agents think with. Connect one and your fleet comes online — agents go from dormant to ready.'
            : 'Connect the tools your workspace uses. Connecting an LLM provider activates your fleet — agents go from dormant to ready the moment a credential lands.'
        }
      />

      {/* CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING — the Workspace vs Personal distinction, made a
          structural, always-visible TAB instead of a per-connect popup radio. The tab you're on
          decides the scope of what you connect. (The LLM 'Providers' view is workspace-only — no tab.) */}
      {scope === 'all' && (
        <div role="tablist" aria-label="Connector scope" className="flex gap-2 border-b border-border/40">
          {([['workspace', 'Workspace'], ['personal', 'Personal']] as const).map(([key, label]) => (
            <button
              key={key}
              id={`tab-${key}`}
              role="tab"
              aria-selected={tab === key}
              aria-controls={`panel-${key}`}
              onClick={() => setTab(key)}
              className={`-mb-px border-b-2 px-3 py-2 text-sm font-medium transition-colors ${
                tab === key
                  ? 'border-primary text-foreground'
                  : 'border-transparent text-muted-foreground hover:text-foreground'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      )}
      {scope === 'all' && (
        <p className="-mt-3 text-xs text-muted-foreground">
          {tab === 'workspace'
            ? 'Shared accounts every member and agent in this workspace can use.'
            : 'Your own accounts — agents use them only on your behalf, in this workspace. No one else can.'}
        </p>
      )}

      {/* Method chooser — opens only when a connector has >1 way to connect.
          Picking a row routes through runMethod (OAuth popup or setup modal). */}
      {chooser && (
        <ModalShell open onClose={() => setChooser(null)} title={`Connect ${chooser.entry.displayName}`}>
          <ConnectMethodSheet
            displayName={chooser.entry.displayName}
            methods={chooser.methods}
            configured={chooser.entry.configured}
            onChoose={(m) => runMethod(chooser.entry.kind, m.setup)}
            onClose={() => setChooser(null)}
          />
        </ModalShell>
      )}

      {/* Subdomain prompt — styled replacement for window.prompt (Zendesk etc.). */}
      <AlertDialog open={!!subdomainPrompt} onOpenChange={(o) => { if (!o) { setSubdomainPrompt(null); setSubdomainValue('') } }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Connect {subdomainPrompt?.kind}</AlertDialogTitle>
            <AlertDialogDescription>{subdomainPrompt?.promptText}</AlertDialogDescription>
          </AlertDialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor="connector-subdomain">Subdomain</Label>
            <Input
              id="connector-subdomain"
              autoFocus
              value={subdomainValue}
              onChange={(e) => setSubdomainValue(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); submitSubdomain() } }}
              placeholder="acme"
            />
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction disabled={!subdomainValue.trim()} onClick={submitSubdomain}>Continue</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Shared-token consent — styled replacement for window.confirm. */}
      <AlertDialog open={!!shareConsent} onOpenChange={(o) => { if (!o) setShareConsent(null) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Connect {shareConsent} as a shared workspace account?</AlertDialogTitle>
            <AlertDialogDescription>
              This uses YOUR {shareConsent} login — every member and agent in this workspace will be able to act
              through it (your mail / repos / DMs). To keep it private to you, use the Personal tab instead.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                const k = shareConsent
                setShareConsent(null)
                if (k) void oauthConnect(k, { bindingScope: 'workspace', acknowledgedSharePersonalAccount: true })
              }}
            >
              Connect as shared
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* (The old Workspace-vs-Personal scope picker is retired — the tab decides the scope now.) */}

      {/* The active setup modal, mounted by method (one at a time), centered in
          an overlay. ApiKeyPaste covers every api_key connector; the rest are
          per-provider derivers. */}
      {setupModal?.setup === 'api_key' && (
        <ModalShell open onClose={() => setSetupModal(null)} title="Connect with an API key">
          <ApiKeyPasteModal
            workspaceId={workspaceId}
            kind={setupModal.kind}
            onClose={() => setSetupModal(null)}
            onSuccess={() => setSetupModal(null)}
          />
        </ModalShell>
      )}
      {setupModal?.setup === 'wif_admin_minted' && (
        <ModalShell open onClose={() => setSetupModal(null)} title="Mint a workspace service account">
          <AdminKeyOneShotModal workspaceId={workspaceId} onClose={() => setSetupModal(null)} onSuccess={() => setSetupModal(null)} />
        </ModalShell>
      )}
      {setupModal?.setup === 'wif' && (
        <ModalShell open onClose={() => setSetupModal(null)} title="Set up Workload Identity Federation">
          <AnthropicWifSetupModal workspaceId={workspaceId} onClose={() => setSetupModal(null)} onSuccess={() => setSetupModal(null)} />
        </ModalShell>
      )}
      {setupModal?.setup === 'vertex_wif' && (
        <ModalShell open onClose={() => setSetupModal(null)} title="Set up Vertex AI federation">
          <VertexWifSetupModal workspaceId={workspaceId} onClose={() => setSetupModal(null)} onSuccess={() => setSetupModal(null)} />
        </ModalShell>
      )}
      {setupModal?.setup === 'google_dwd' && (
        <ModalShell open onClose={() => setSetupModal(null)} title="Connect Google Workspace company-wide">
          <GoogleWorkspaceDwdSetupModal workspaceId={workspaceId} onClose={() => setSetupModal(null)} onSuccess={() => setSetupModal(null)} />
        </ModalShell>
      )}
      {triggersFor && (
        <TriggersModal
          workspaceId={workspaceId}
          kind={triggersFor.kind}
          bindings={triggersFor.bindings}
          initialBindingId={triggersFor.initialBindingId}
          displayName={triggersFor.displayName}
          open
          onClose={() => setTriggersFor(null)}
        />
      )}

      {/* ═══ WORKSPACE TAB ═══ shared connectors + (owner) governance + the full browse catalog.
          Also the sole content for the LLM 'Providers' view, which is workspace-only. */}
      {(tab === 'workspace' || scope === 'llm') && (
        <div id="panel-workspace" role="tabpanel" aria-labelledby="tab-workspace">
      {/* frame 39 — the binding lifecycle, shown once when there are active connections so the
          Broken/Pending states on the rows below read against the whole machine. */}
      {!bindings.isLoading && activeBindings.length > 0 && (
        <div className="mb-4 rounded-md border border-border bg-muted/30 px-3 py-2">
          <div className="flex flex-wrap items-center gap-1.5 text-code-xs">
            <span className="mr-1 text-label-xs font-semibold uppercase tracking-wider text-muted-foreground">Lifecycle</span>
            <span className="rounded bg-muted px-1.5 py-0.5 text-muted-foreground">Pending</span>
            <Icon icon={ArrowRight} size="xs" className="text-muted-foreground/50" />
            <span className="rounded bg-muted px-1.5 py-0.5 text-success">Active</span>
            <Icon icon={ArrowRight} size="xs" className="text-muted-foreground/50" />
            <span className="rounded bg-muted px-1.5 py-0.5 text-destructive">Broken · re-auth</span>
            <Icon icon={ArrowRight} size="xs" className="text-muted-foreground/50" />
            <span className="rounded bg-muted px-1.5 py-0.5 text-success">Active</span>
            <span className="text-muted-foreground/40">·</span>
            <span className="text-muted-foreground">Revoked</span>
          </div>
          {activeBindings.some((b) => b.status === 'broken') && (
            <p className="mt-1 text-label-xs text-muted-foreground">A broken connection needs re-authentication — revoke it, then reconnect from the catalog below.</p>
          )}
        </div>
      )}
      {/* Workspace connections (shared by every member). Hidden when there are none. */}
      {bindings.isLoading && (
        <div className="space-y-2">
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
        </div>
      )}
      {!bindings.isLoading && workspaceBindings.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle>Workspace connections</CardTitle>
            <CardDescription>
              {workspaceBindings.length} shared connection{workspaceBindings.length === 1 ? '' : 's'} — every member and agent in this workspace can use {workspaceBindings.length === 1 ? 'it' : 'them'}.
            </CardDescription>
          </CardHeader>
          <CardContent>{renderConnectionList(workspaceBindings)}</CardContent>
        </Card>
      )}

      {/* Owner/admin governance — members' PERSONAL connectors in this workspace (who connected what).
          CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING D4: regular members see only their OWN (the
          Personal tab); owners/admins may VIEW + revoke members' (not use them). Hidden otherwise. */}
      {scope === 'all' && isAdmin && personalBindings.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle>Members' personal connections</CardTitle>
            <CardDescription>
              Personal accounts members connected here — an agent uses one only on that member's behalf. Shown to owners/admins for governance: you can revoke one, but not use it.
            </CardDescription>
          </CardHeader>
          <CardContent>
            {govError && <StateBanner tone="error" title="Action failed" body={govError} />}
            <ul className="divide-y divide-border/40">
              {personalBindings.map((b: ConnectorBinding) => (
                <li key={b.id} className="flex items-center justify-between gap-3 py-2 text-sm">
                  <div className="min-w-0">
                    <div className="font-medium">{catalogByKind.get(b.kind)?.displayName ?? b.kind}{b.label ? ` · ${b.label}` : ''}</div>
                    <div className="text-xs text-muted-foreground">{memberName(b.boundPrincipalId)}</div>
                  </div>
                  <Button size="sm" variant="outline" onClick={() => void revokeBinding(b.id)}>Revoke</Button>
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      )}

      {/* Section 2 — Browse the catalog. Grouped by category + searchable.
          Cards self-disable when their OAuth env isn't configured
          (Stripe/Slack/GitHub need OAUTH_CLIENT_ID/SECRET env at the
          workspaces-api host). */}
      <section aria-label="Connector catalog" className="space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <h2 className="text-lg font-medium">{scope === 'llm' ? 'All providers' : 'Browse'}</h2>
          <SearchInput
            aria-label={scope === 'llm' ? 'Search providers' : 'Search integrations'}
            placeholder={scope === 'llm' ? 'Search Anthropic, OpenAI, Groq…' : 'Search Slack, Stripe, GitHub…'}
            value={search}
            onValueChange={setSearch}
            className="w-full sm:max-w-xs"
          />
        </div>

        {/* Quick category filter — the full catalog is 50+ connectors; chips narrow
            which rows show. The Providers ('llm') scope is a single category, so the
            chips would be a no-op — hide them there. */}
        {scope === 'all' && availableCategories.length > 0 && (
          <div className="flex flex-wrap gap-2" role="group" aria-label="Filter by category">
            <CategoryChip active={activeCategory === 'all'} onClick={() => setActiveCategory('all')}>
              All
            </CategoryChip>
            {availableCategories.map((c) => (
              <CategoryChip key={c} active={activeCategory === c} onClick={() => setActiveCategory(c)}>
                {CATEGORY_META[c].label}
              </CategoryChip>
            ))}
          </div>
        )}

        {catalog.isLoading && <LoadingState label="Loading catalog…" />}
        {catalog.isError && (
          <Alert variant="destructive">
            <AlertDescription>{extractApiErrorMessage(catalog.error)}</AlertDescription>
          </Alert>
        )}

        {!catalog.isLoading && !catalog.isError && search && (
          <p className="text-xs text-muted-foreground">
            {totalMatches} match{totalMatches === 1 ? '' : 'es'} for "{search}".
          </p>
        )}

        {!catalog.isLoading && !catalog.isError && totalMatches === 0 && search && (
          <EmptyState title={`No integrations match "${search}".`} />
        )}

        {/* One responsive wrapping grid per category — the page scrolls only
            vertically, so every connector is scannable at a glance (no hidden
            horizontal overflow). A category chip filters to a single section. */}
        {visibleSections.map(({ category, items }) => (
          <div key={category} className="space-y-3">
            <div className="flex items-baseline justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold tracking-tight">{CATEGORY_META[category].label}</h3>
                <p className="text-xs text-muted-foreground">{CATEGORY_META[category].description}</p>
              </div>
              <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{items.length}</span>
            </div>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
              {items.map((entry: CatalogEntry) => (
                <ConnectorCard
                  key={entry.kind}
                  entry={entry}
                  hasActiveBinding={hasBinding(entry.kind)}
                  onConnect={() => onConnect(entry)}
                  connectDisabled={connectDisabledFor(entry)}
                  connectDisabledReason={`${entry.displayName} OAuth isn’t configured on the server yet.`}
                  recommended={RECOMMENDED_PROVIDERS.has(entry.kind)}
                  compact
                />
              ))}
            </div>
          </div>
        ))}
      </section>
        </div>
      )}

      {/* ═══ PERSONAL TAB ═══ MY OWN connectors in this workspace + a short browse of only the
          personal-capable kinds. The tab decided the scope, so connecting here is always personal. */}
      {scope === 'all' && tab === 'personal' && (
        <div id="panel-personal" role="tabpanel" aria-labelledby="tab-personal">
          <Card>
            <CardHeader>
              <CardTitle>Your personal connections</CardTitle>
              <CardDescription>
                Bound to you, in this workspace. An agent uses these only when acting on your behalf — no other member can. Disconnecting destroys the stored token immediately.
              </CardDescription>
            </CardHeader>
            <CardContent>
              {govError && <StateBanner tone="error" title="Action failed" body={govError} />}
              {myPersonal.isLoading && <LoadingState label="Loading your connections…" />}
              {myPersonal.isError && <StateBanner tone="error" title="Couldn't load personal connections" body={extractApiErrorMessage(myPersonal.error)} action={{ label: 'Retry', onClick: () => void myPersonal.refetch() }} />}
              {!myPersonal.isLoading && !myPersonal.isError && myPersonalInWs.length === 0 && (
                <p className="py-2 text-sm text-muted-foreground">No personal connections yet — connect one below.</p>
              )}
              {!myPersonal.isError && myPersonalInWs.length > 0 && (
                <ul className="divide-y divide-border/40">
                  {myPersonalInWs.map((c: PersonalConnection) => (
                    <li key={c.id} className="flex items-center justify-between gap-3 py-2 text-sm">
                      <div className="min-w-0">
                        <div className="font-medium">{catalogByKind.get(c.kind)?.displayName ?? c.kind}{c.label ? ` · ${c.label}` : ''}</div>
                        <div className="text-xs text-muted-foreground">{c.lastUsedAt ? `Last used ${fmt.instant(c.lastUsedAt, { dateStyle: 'medium' })}` : 'Not used yet'}</div>
                      </div>
                      <Button size="sm" variant="outline" onClick={() => void disconnectPersonal(c.id)}>Disconnect</Button>
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>

          <section aria-label="Connect a personal account" className="space-y-3">
            <div>
              <h2 className="text-lg font-medium">Connect one of yours</h2>
              <p className="text-xs text-muted-foreground">Only these connect as your personal account — the rest are workspace-shared (use the Workspace tab).</p>
            </div>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
              {personalCatalog.map((entry: CatalogEntry) => (
                <ConnectorCard
                  key={entry.kind}
                  entry={entry}
                  hasActiveBinding={hasPersonalBinding(entry.kind)}
                  onConnect={() => connectPersonal(entry.kind)}
                  connectDisabled={!entry.configured}
                  connectDisabledReason={`${entry.displayName} OAuth isn’t configured on the server yet.`}
                  compact
                />
              ))}
            </div>
          </section>
        </div>
      )}

      <ConnectionDetailPanel bindings={bindings.data ?? []} param={bindingDetail} loading={bindings.isLoading} />
    </div>
  )
}
