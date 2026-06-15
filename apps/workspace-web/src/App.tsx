import { Outlet, RouterProvider, createBrowserRouter, Navigate, useLocation, useParams } from 'react-router'
import { PersistQueryClientProvider } from '@tanstack/react-query-persist-client'
import { ReactQueryDevtools } from '@tanstack/react-query-devtools'
import { Suspense, type ReactNode } from 'react'
// `lazy` is the self-healing wrapper: a stale tab whose hashed chunk a newer
// deploy deleted auto-reloads once instead of hitting the ErrorBoundary. Same
// signature as React.lazy, so every route below is covered. See lazyWithReload.ts.
import { lazyWithReload as lazy } from '@/shared/lib/lazyWithReload'
import { Button, TooltipProvider, useTheme } from '@nomik/ui'
import { Toaster } from 'sonner'
import { ErrorBoundary } from '@/shared/components/ErrorBoundary'
import { SwUpdateBanner } from '@/shared/components/SwUpdateBanner'
import { NotificationSync } from '@/features/notifications/hooks/useServiceWorkerNotificationSync'
import { PushPermissionPrompt } from '@/features/notifications/components/PushPermissionPrompt'
import { FsProviderContext } from '@/shared/lib/fs-provider'
import { sandboxFsProvider } from '@/features/workspace/api/sandboxFsProvider'
import { ConfirmProvider } from '@/shared/hooks/useConfirm'
import { useWorkspacePanelStore } from '@/features/workspace/stores/workspacePanelStore'
import { AuthProvider } from '@/features/auth/providers/AuthProvider'
import { LocaleProvider } from '@/shared/intl'
import { ProtectedRoute } from '@/features/auth/components/ProtectedRoute'
import { EmailVerificationBanner } from '@/features/auth/components/EmailVerificationBanner'
import { LoginPage } from '@/features/auth/pages/LoginPage'
// /__preview is dev-only — lazy + gated so PreviewPage is tree-shaken out of
// production bundles. Vite's `import.meta.env.DEV` is statically replaced;
// when false the import call is dead code and esbuild drops both the call AND
// the PreviewPage chunk. VITE_ENABLE_PREVIEW=1 lets ops re-enable the route in
// a staging build without rebuilding from dev.
const PREVIEW_ENABLED = import.meta.env.DEV || import.meta.env.VITE_ENABLE_PREVIEW === '1'
const PreviewPage = PREVIEW_ENABLED
  ? lazy(() => import('@/features/preview/PreviewPage').then((m) => ({ default: m.PreviewPage })))
  : null
// Mock QA Console — same dev-only gating + lazy tree-shake as /__preview. The
// operator's mock-recipe validation surface (read-only mock world inspector).
const MockQaConsolePage = PREVIEW_ENABLED
  ? lazy(() => import('@/features/mockqa/MockQaConsolePage').then((m) => ({ default: m.MockQaConsolePage })))
  : null
// Interaction Inspector — same dev-only gating + lazy tree-shake. The human↔agent trace DAG.
const InspectPage = PREVIEW_ENABLED
  ? lazy(() => import('@/features/inspect/InspectPage').then((m) => ({ default: m.InspectPage })))
  : null
import { WorkspaceLayout } from '@/features/workspaces/components/WorkspaceLayout'
import { WorkspaceShell } from '@/features/workspaces/components/WorkspaceShell'
import { AccountBreadcrumb } from '@/features/workspaces/components/AccountBreadcrumb'
import { BoardProvider } from '@/features/agents/hooks/boardContext'
import { useActiveWorkspaceId } from '@/features/auth/activeWorkspace'
import { installAuthedFetch } from '@/shared/api/fetchAuthed'
import { bindOutboxDrain } from '@/features/agents/hooks/useAgentMessaging'
import { ConnectorActionHost } from '@/features/connectors/components/ApiKeyPasteModal'
import { queryClient, persistOptions } from '@/shared/lib/queryClient'
import './index.css'

// One-time global fetch shim: silent refresh on 401 + bounce through the
// console login on refresh failure. No per-call-site migration needed.
installAuthedFetch()
// Park failed sends in IDB and drain on `online` events.
bindOutboxDrain()

// Route-level code splitting: /terminal and /c (chat) are independent bundles, so opening the chat
// never loads the terminal/xterm stack and vice versa.
const TerminalRoute = lazy(() => import('@/features/terminal/components/TerminalRoute'))
const AgentMessagingLayout = lazy(() =>
  import('@/features/agents/components/AgentMessagingLayout').then((m) => ({ default: m.AgentMessagingLayout }))
)
// The IDE (CodeMirror + language grammars) is its own bundle, loaded only when a workspace file is
// first opened — never weighing down /terminal or /c.
const WorkspaceIDE = lazy(() => import('@/features/workspace/components/WorkspaceIDE'))
const WorkspacePanel = lazy(() =>
  import('@/features/workspace/components/WorkspacePanel').then((m) => ({ default: m.WorkspacePanel }))
)
const WorkspacesPickerPage = lazy(() =>
  import('@/features/workspaces/pages/WorkspacesPickerPage').then((m) => ({ default: m.WorkspacesPickerPage }))
)
// WS-WORKFLOWS Phase 3 — workflow surfaces. Each route is its own lazy
// chunk because the DAG editor pulls @xyflow/react and the YAML editor
// pulls codemirror lint + the JSON-schema bridge; only paying that cost
// when the user actually navigates in.
// next-UX P2 (M2), frame #f9/#f10 — the Goals home (list + propose) + the Goal HUB (detail).
const GoalsHomePage = lazy(() =>
  import('@/features/goals/pages/GoalsHomePage').then((m) => ({ default: m.GoalsHomePage }))
)
const GoalHubPage = lazy(() =>
  import('@/features/goals/pages/GoalHubPage').then((m) => ({ default: m.GoalHubPage }))
)
// next-UX P3 (M3), frame f16 — the live cost dashboard (spend by agent/model/day/goal).
const CostDashboardPage = lazy(() =>
  import('@/features/cost/pages/CostDashboardPage').then((m) => ({ default: m.CostDashboardPage }))
)
// next-UX P3 (M3), frame f11 — the crew's shared Kanban (read-only board projection).
const BoardPage = lazy(() =>
  import('@/features/board/pages/BoardPage').then((m) => ({ default: m.BoardPage }))
)
// next-UX P3 (M3), frame 08 — the unified fleet roster (humans + agents, doing-now/cost-today).
const FleetPage = lazy(() =>
  import('@/features/fleet/pages/FleetPage').then((m) => ({ default: m.FleetPage }))
)
// next-UX P6 (M3), frame 12 — the suite marketplace (entitlement-gated turn-key capabilities).
const SuiteMarketplacePage = lazy(() =>
  import('@/features/suite/pages/SuiteMarketplacePage').then((m) => ({ default: m.SuiteMarketplacePage }))
)
// next-UX P6 — CRM, the first real suite module (a contacts surface on the B1 records plane).
const CrmPage = lazy(() =>
  import('@/features/crm/pages/CrmPage').then((m) => ({ default: m.CrmPage }))
)
// next-UX P6 — Finance, a curated suite module (invoices) on the records plane; gated to Business.
const FinancePage = lazy(() =>
  import('@/features/finance/pages/FinancePage').then((m) => ({ default: m.FinancePage }))
)
const InvoiceDetailPage = lazy(() =>
  import('@/features/finance/pages/InvoiceDetailPage').then((m) => ({ default: m.InvoiceDetailPage }))
)
// next-UX P6 — Support, a curated suite module (tickets) on the records plane; gated to Business.
const SupportPage = lazy(() =>
  import('@/features/support/pages/SupportPage').then((m) => ({ default: m.SupportPage }))
)
// next-UX B2 — the generic records browser (any object_type, typed columns + saved views) on the records plane.
const RecordsBrowserPage = lazy(() =>
  import('@/features/records/pages/RecordsBrowserPage').then((m) => ({ default: m.RecordsBrowserPage }))
)
// Context Genesis (B2) — the dual-world onboarding hero (05b · G1–G8a). Workspace-scoped (the owner's
// "My Space"); the SSE sweep + the FROZEN project() lens build the two worlds live.
const ContextGenesisPage = lazy(() =>
  import('@/features/context-genesis/pages/ContextGenesisPage').then((m) => ({ default: m.ContextGenesisPage }))
)
// next-UX P6 — Analytics, the first PAID suite module (entitlement-gated BI over the CRM records).
const AnalyticsPage = lazy(() =>
  import('@/features/analytics/pages/AnalyticsPage').then((m) => ({ default: m.AnalyticsPage }))
)
// next-UX P4 (M3), frame #11 — external / BYO agent pairing (SSRF-fenced bind).
const ExternalAgentsPage = lazy(() =>
  import('@/features/external-agents/pages/ExternalAgentsPage').then((m) => ({ default: m.ExternalAgentsPage }))
)
const WorkflowGalleryPage = lazy(() =>
  import('@/features/workflows/routes/WorkflowGalleryPage').then((m) => ({ default: m.WorkflowGalleryPage }))
)
const RecipesPage = lazy(() =>
  import('@/features/recipes/routes/RecipesPage').then((m) => ({ default: m.RecipesPage }))
)
// Knowledge (org brain) — browse/search + article + promotion review. Lazy
// because it pulls markdown rendering; only paid on navigation.
const KnowledgePage = lazy(() =>
  import('@/features/knowledge/routes/KnowledgePage').then((m) => ({ default: m.KnowledgePage }))
)
const KnowledgeArticlePage = lazy(() =>
  import('@/features/knowledge/routes/KnowledgeArticlePage').then((m) => ({ default: m.KnowledgeArticlePage }))
)
const PromotionQueuePage = lazy(() =>
  import('@/features/knowledge/routes/PromotionQueuePage').then((m) => ({ default: m.PromotionQueuePage }))
)
const WorkflowYamlPage = lazy(() =>
  import('@/features/workflows/routes/WorkflowYamlPage').then((m) => ({ default: m.WorkflowYamlPage }))
)
const WorkflowEditorPage = lazy(() =>
  import('@/features/workflows/routes/WorkflowEditorPage').then((m) => ({ default: m.WorkflowEditorPage }))
)
const WorkflowRunHistoryPage = lazy(() =>
  import('@/features/workflows/routes/WorkflowRunHistoryPage').then((m) => ({ default: m.WorkflowRunHistoryPage }))
)
const WorkflowVersionsPage = lazy(() =>
  import('@/features/workflows/routes/WorkflowVersionsPage').then((m) => ({ default: m.WorkflowVersionsPage }))
)
const WorkflowRunDetailPage = lazy(() =>
  import('@/features/workflows/routes/WorkflowRunDetailPage').then((m) => ({ default: m.WorkflowRunDetailPage }))
)
// Workspace "Manage" area — connectors, AI providers, members, … ported from
// console-web so the operator never leaves workspace-web for management. Lazy:
// the connector catalog + setup modals are their own chunk, paid only when the
// operator opens settings. See docs/specs/CONSOLE-WORKSPACE-UNIFICATION.md.
const ManageLayout = lazy(() =>
  import('@/features/manage/ManageLayout').then((m) => ({ default: m.ManageLayout }))
)
const IntegrationsIndex = lazy(() =>
  import('@/features/connectors/manage/pages/IntegrationsIndex').then((m) => ({ default: m.IntegrationsIndex }))
)
const ReachMatrixPage = lazy(() =>
  import('@/features/connectors/manage/pages/ReachMatrixPage').then((m) => ({ default: m.ReachMatrixPage }))
)
const ContextManagerPage = lazy(() =>
  import('@/features/context-genesis/pages/ContextManagerPage').then((m) => ({ default: m.ContextManagerPage }))
)
const MembersPage = lazy(() =>
  import('@/features/members/pages/MembersPage').then((m) => ({ default: m.MembersPage }))
)
const KillswitchPage = lazy(() =>
  import('@/features/killswitch/pages/KillswitchPage').then((m) => ({ default: m.KillswitchPage }))
)
// Agent build/config (distinct from the live chat-fleet view) — create / edit
// persona + provider. Nested <Routes> wrapper, mounted under manage/agents/*.
const AgentsManagePage = lazy(() =>
  import('@/features/agents/manage/pages/AgentsPage').then((m) => ({ default: m.AgentsPage }))
)
const WorkspaceManagePage = lazy(() =>
  import('@/features/workspaces/pages/WorkspaceManagePage').then((m) => ({ default: m.WorkspaceManagePage }))
)
const TeamsPage = lazy(() =>
  import('@/features/teams/pages/TeamsPage').then((m) => ({ default: m.TeamsPage }))
)
const VoiceManagePage = lazy(() =>
  import('@/features/voice/pages/VoicePage').then((m) => ({ default: m.VoicePage }))
)
// next-UX (Lane C ask C2) — the standalone space-level Voice surface (VoicePage
// wrapped in WorkspaceShell). Distinct chunk from the Manage-embedded VoicePage.
const VoiceSurfacePage = lazy(() =>
  import('@/features/voice/pages/VoiceSurfacePage').then((m) => ({ default: m.VoiceSurfacePage }))
)
const AgendaSurfacePage = lazy(() =>
  import('@/features/agenda/pages/AgendaSurfacePage').then((m) => ({ default: m.AgendaSurfacePage }))
)
const AutonomyPage = lazy(() =>
  import('@/features/autonomy/pages/AutonomyPage').then((m) => ({ default: m.AutonomyPage }))
)
const ActivityLogPage = lazy(() =>
  import('@/features/admin/pages/AdminPage').then((m) => ({ default: m.AdminPage }))
)
const ManageHubPage = lazy(() =>
  import('@/features/manage/ManageHubPage').then((m) => ({ default: m.ManageHubPage }))
)
const MandatesPage = lazy(() =>
  import('@/features/mandates/pages/MandatesPage').then((m) => ({ default: m.MandatesPage }))
)
const ReviewLogPage = lazy(() =>
  import('@/features/review-log/pages/ReviewLogPage').then((m) => ({ default: m.ReviewLogPage }))
)
// Native auth shell (replaces the cross-app bounce to console) — all public, lazy.
const RegistrationPage = lazy(() =>
  import('@/features/auth/pages/RegistrationPage').then((m) => ({ default: m.RegistrationPage }))
)
const PasswordResetRequestPage = lazy(() =>
  import('@/features/auth/pages/PasswordResetRequestPage').then((m) => ({ default: m.PasswordResetRequestPage }))
)
const PasswordResetConfirmPage = lazy(() =>
  import('@/features/auth/pages/PasswordResetConfirmPage').then((m) => ({ default: m.PasswordResetConfirmPage }))
)
const VerifyEmailSentPage = lazy(() =>
  import('@/features/auth/pages/VerifyEmailSentPage').then((m) => ({ default: m.VerifyEmailSentPage }))
)
const VerifyEmailConfirmPage = lazy(() =>
  import('@/features/auth/pages/VerifyEmailConfirmPage').then((m) => ({ default: m.VerifyEmailConfirmPage }))
)
const SsoErrorPage = lazy(() =>
  import('@/features/auth/pages/SsoErrorPage').then((m) => ({ default: m.SsoErrorPage }))
)
const AcceptInvitePage = lazy(() =>
  import('@/features/invites/pages/AcceptInvitePage').then((m) => ({ default: m.AcceptInvitePage }))
)
// Account shell (session, no workspace yet) — first-run create + onboarding.
const OnboardingPage = lazy(() =>
  import('@/features/onboarding/pages/OnboardingPage').then((m) => ({ default: m.OnboardingPage }))
)
const WorkspaceCreationPage = lazy(() =>
  import('@/features/workspaces/pages/WorkspaceCreationPage').then((m) => ({ default: m.WorkspaceCreationPage }))
)
// Personal account settings (profile, sessions, personal context, GDPR) — the
// account shell, no workspace context.
const AccountPage = lazy(() =>
  import('@/features/account/pages/AccountPage').then((m) => ({ default: m.AccountPage }))
)
// next-UX P1 (spaces, frame 06) — the cross-space people directory. Account-level (no workspace chrome).
const MembersDirectoryPage = lazy(() =>
  import('@/features/members/pages/MembersDirectoryPage').then((m) => ({ default: m.MembersDirectoryPage }))
)
// next-UX P5 (M4, frame 02) — the organizations home + detail (account-level: orgs span workspaces).
const OrgsHomePage = lazy(() =>
  import('@/features/organizations/pages/OrgsHomePage').then((m) => ({ default: m.OrgsHomePage }))
)
const OrgDetailPage = lazy(() =>
  import('@/features/organizations/pages/OrgDetailPage').then((m) => ({ default: m.OrgDetailPage }))
)
// Billing is a cloud-edition (ee/) surface. The condition is a RAW static
// `import.meta.env.VITE_EDITION` comparison (not the isCloud() helper) on purpose:
// Vite replaces it with a literal at build, so in an OSS build (VITE_EDITION=oss)
// this whole branch — and the ee/billing chunk — is tree-shaken out entirely.
const BillingPage = import.meta.env.VITE_EDITION !== 'oss'
  ? lazy(() => import('@/ee/billing/pages/BillingPage').then((m) => ({ default: m.BillingPage })))
  : null
// The slide-in panel is mounted only once a file is opened (so its IDE bundle stays lazy), and never on
// the full-IDE route where it would duplicate the page.
function GlobalWorkspacePanel() {
  const open = useWorkspacePanelStore((s) => s.open)
  const embedded = useWorkspacePanelStore((s) => s.embedded)
  const location = useLocation()
  if (!open || embedded || /\/workspaces\/[^/]+\/files(\/|$)/.test(location.pathname)) return null
  return (
    <Suspense fallback={null}>
      <WorkspacePanel />
    </Suspense>
  )
}

// The React Query client, persistence config + identity-purge live in
// shared/lib/queryClient.ts so non-React code (the auth store's logout, the SSO
// identity-mismatch guard) can import them directly. The global mutation-error
// toast, the 24h gcTime/persist horizon, the keepPreviousData scope-transition
// default and the PERSIST_KEYS allow-list are all documented there.

// Intentionally null — pairing with `withViewTransition`'s `flushSync` and
// SurfaceList's hover-prefetch, a route swap commits with the chunk already
// warm, so the Suspense fallback never has to render. A visible "Loading…"
// here would flash in the gap between snapshot-old and commit-new even when
// the chunk is cached (browsers paint between flushSync and the requested
// commit). Empty fallback = clean cross-fade. Audit P0.10.
function RouteFallback() {
  return null
}

// Route-level error boundary. The fallback's "Try again" button calls `reset`
// to clear the boundary — we DO NOT key it by pathname, because that forces a
// full unmount of AgentMessagingLayout (+ every WS, every cached scroll, every
// query-snapshot we wanted to keep) on every URL change. Channel/view switches
// must be in-place updates — per `WORKSPACE-WEB-PERFORMANCE.md` R1 / A1.
function RouteBoundary({ children }: { children: ReactNode }) {
  return (
    <ErrorBoundary
      fallbackRender={(error, reset) => (
        <div className="flex flex-col items-center justify-center min-h-[60vh] gap-3 px-4 text-center">
          <p className="text-sm font-semibold">Couldn’t load this view.</p>
          <p className="text-xs text-muted-foreground max-w-md break-words">{error.message}</p>
          <div className="flex gap-2">
            <Button variant="outline" size="sm" onClick={reset}>Try again</Button>
            {/* ?pick=1 — force the chooser. Recovery from a crashed workspace
                route must NOT auto-enter the last-used workspace (that's the
                route that just crashed). */}
            <a href="/workspaces?pick=1" className="text-xs text-primary self-center underline hover:no-underline">
              Choose a workspace
            </a>
          </div>
        </div>
      )}
    >
      {children}
    </ErrorBoundary>
  )
}

// Root + legacy paths bounce here. If we know a last-used workspace (from the
// SSO handoff or a prior session), drop into it; otherwise show the picker.
function RootRedirect({ subpath = 'c/global' }: { subpath?: string }) {
  const lastUsed = useActiveWorkspaceId()
  if (lastUsed) return <Navigate to={`/workspaces/${lastUsed}/${subpath}`} replace />
  return <Navigate to="/workspaces" replace />
}

// Preserve channel deep-links from the original unscoped shape
// (`/agents/c/<id>[/m/<mid>|/t/<rid>]`) by redirecting into the active
// workspace under the new /c/... shape.
function LegacyUnscopedAgentsRedirect() {
  const lastUsed = useActiveWorkspaceId()
  const { pathname } = useLocation()
  const tail = pathname.replace(/^\/agents/, '') // "/c/<id>", "/c/<id>/m/<mid>", ...
  if (lastUsed) return <Navigate to={`/workspaces/${lastUsed}${tail}`} replace />
  return <Navigate to="/workspaces" replace />
}

// Preserve channel deep-links from the workspace-scoped /agents/* shape by
// dropping the /agents segment in place.
function LegacyScopedAgentsRedirect() {
  const { pathname } = useLocation()
  const next = pathname.replace(/\/agents(\/c\/)/, '$1')
  return <Navigate to={next} replace />
}

// Console-web (retired) served control-plane surfaces at /workspaces/:id/<section>
// and a /workspaces/:id/dashboard home. The unification folded those into
// /workspaces/:id/manage/<section> + the workspace home. The console.* host 301s
// to app.* path-preserving (Traefik redirect, infra/proxy/dynamic/), so those
// legacy deep-links arrive here as unmatched workspace subpaths — map them to the new
// shape instead of letting them fall through to the 404.
const LEGACY_CONSOLE_MANAGE_SECTIONS = new Set([
  'connectors', 'providers', 'voice', 'settings', 'members',
  'teams', 'autonomy', 'activity', 'killswitch', 'billing',
])
function LegacyConsoleWorkspaceRedirect() {
  const { wsId, '*': tail = '' } = useParams()
  const { search } = useLocation()
  const seg = (tail ?? '').split('/')[0]
  // A console control-plane section → its /manage/<section> home.
  if (LEGACY_CONSOLE_MANAGE_SECTIONS.has(seg)) {
    return <Navigate to={`/workspaces/${wsId}/manage/${tail}${search}`} replace />
  }
  // dashboard / overview / anything else console-only → the workspace home.
  return <Navigate to={`/workspaces/${wsId}/c/global`} replace />
}

// Root layout — holds the Suspense + RouteBoundary + GlobalWorkspacePanel that
// used to wrap `<Routes>` in BrowserRouter mode. With createBrowserRouter the
// route tree IS the tree below RouterProvider, so anything that needs to be a
// SIBLING of the routed content (GlobalWorkspacePanel — uses useLocation) has
// to render inside a root layout's Outlet wrapper. FsProviderContext is here
// too so every route can read the shared sandbox fs provider.
function RootLayout() {
  return (
    <FsProviderContext.Provider value={sandboxFsProvider}>
      <ConfirmProvider>
        <div className="min-h-screen bg-background text-foreground">
          <Suspense fallback={<RouteFallback />}>
            <RouteBoundary>
              <Outlet />
            </RouteBoundary>
          </Suspense>
          <GlobalWorkspacePanel />
        </div>
      </ConfirmProvider>
    </FsProviderContext.Provider>
  )
}

// Wraps every authenticated branch — keeps a SINGLE ProtectedRoute in the
// tree (was previously sprinkled on every protected route). Using Outlet lets
// React Router pass through every matched child without re-running the gate.
function ProtectedLayout() {
  return (
    <ProtectedRoute>
      {/* Soft email-verification reminder for logged-in-but-unverified users (DEEP-AUDIT P1-1) —
          fixed-floating, never disrupts route layouts. */}
      <EmailVerificationBanner />
      <Outlet />
    </ProtectedRoute>
  )
}

// Account-level pages (organizations, members, account) are NOT workspace-scoped
// — orgs span workspaces, account/members are cross-space, so there's no :wsId.
// But per SHELL-AND-NAVIGATION.md (v1.4) the topbar org/space switcher is the
// ONE org control and the surface rail is part of every signed-in surface: a
// chrome-less page (the old account shell) meant clicking the topbar org pill
// dropped you out of the app onto a bare card. So these pages render inside the
// SAME shell as workspace surfaces. The surface rail + ⌘K resolve to your ACTIVE
// workspace (useWorkspacePath fallback) so they take you back in; the topbar
// switcher lets you jump elsewhere; and WorkspaceBreadcrumb + IsolationBanner
// self-blank without a :wsId, so the topbar stays clean and no space banner leaks.
function AccountLayout() {
  // BoardProvider is mounted so the surface rail's Approvals badge
  // (SurfaceList → useUnifiedApprovals → useSharedBoard) has its context — but
  // DISABLED here: account / organization pages have no workspace board, and
  // fetching the last-active workspace's board off these routes 403s/500s against
  // runtime-api (archived / non-member / stale active id), spamming the console.
  // The badge reads empty here; it goes live again the moment you enter a workspace.
  return (
    <BoardProvider enabled={false}>
      <WorkspaceShell subpath="c/global" breadcrumb={<AccountBreadcrumb />}>
        <Outlet />
      </WorkspaceShell>
    </BoardProvider>
  )
}

// PERSISTENT MESSAGING SURFACE — every URL that resolves to a "messaging
// view" (chat / board / approvals / threads / fleet / profile / trace /
// events / me) shares THIS ONE element. The layout reads `view` from the URL
// (see AgentMessagingLayout.deriveView) so React Router only updates location
// + params on intra-surface navs; the element identity is stable, so all the
// channel/activity WSs, scroll state, command palette, board subscription,
// etc survive every switch between chat ↔ board ↔ approvals ↔ profile.
//
// Each child carries `element: <Outlet />` — a no-op leaf that silences React
// Router's "Matched leaf route does not have an element" dev warning. The
// layout does its own conditional rendering off `useLocation()` (no <Outlet />
// inside the layout itself), so the Outlet here renders null and contributes
// no DOM; what makes the surface stable is that the LAYOUT element identity
// doesn't change across child matches.
const messagingChildren = [
  { path: 'c/:channelId', element: <Outlet /> },
  { path: 'c/:channelId/m/:messageId', element: <Outlet /> },
  { path: 'c/:channelId/t/:rootId', element: <Outlet /> },
  // Bare /board is NOT here — it's the first-class read-model surface
  // (BoardPage, below). The messaging shell keeps only the channel-SCOPED
  // interactive board (opened from a channel header's Board button).
  { path: 'board/:scopeId', element: <Outlet /> },
  { path: 'approvals', element: <Outlet /> },
  { path: 'grants', element: <Outlet /> },
  { path: 'events', element: <Outlet /> },
  { path: 'threads', element: <Outlet /> },
  { path: 'agents', element: <Outlet /> },
  { path: 'agents/:agentId', element: <Outlet /> },
  { path: 'agents/:agentId/trace', element: <Outlet /> },
  { path: 'me', element: <Outlet /> },
] as const

const router = createBrowserRouter([
  {
    element: <RootLayout />,
    children: [
      // Public — native auth shell (no console bounce).
      { path: '/login', element: <LoginPage /> },
      { path: '/register', element: <RegistrationPage /> },
      { path: '/forgot-password', element: <PasswordResetRequestPage /> },
      { path: '/reset-password', element: <PasswordResetConfirmPage /> },
      { path: '/verify-email', element: <VerifyEmailSentPage /> },
      { path: '/verify-email/confirm', element: <VerifyEmailConfirmPage /> },
      { path: '/sso/error', element: <SsoErrorPage /> },
      // `/auth/*` aliases — accounts-api builds transactional-email links off
      // APP_URL with the `/auth/` prefix the console used (verify-email +
      // reset-password carry a token to CONFIRM). Now that workspace-web is the
      // app APP_URL points at, these must resolve here. Kept alongside the clean
      // top-level paths so both shapes (and any old bookmarks) work.
      { path: '/auth/login', element: <LoginPage /> },
      { path: '/auth/register', element: <RegistrationPage /> },
      { path: '/auth/forgot-password', element: <PasswordResetRequestPage /> },
      { path: '/auth/reset-password', element: <PasswordResetConfirmPage /> },
      { path: '/auth/verify-email', element: <VerifyEmailConfirmPage /> },
      { path: '/auth/verify-email/confirm', element: <VerifyEmailConfirmPage /> },
      { path: '/auth/sso/error', element: <SsoErrorPage /> },
      // Invite accept — public (token-bearing; handles signed-out inline signup).
      { path: '/invites/:token', element: <AcceptInvitePage /> },
      // /__preview — design-system iteration surface. DEV-ONLY: gated by
      // import.meta.env.DEV (or VITE_ENABLE_PREVIEW=1 for staging). The
      // double-underscore prefix is the convention for "internal, not a user
      // route" — never indexable, never linked from chrome, never auth-gated
      // because there's nothing to protect when DEV=true and nothing rendered
      // when DEV=false. Production bundles strip the route entirely.
      ...(PREVIEW_ENABLED && PreviewPage
        ? [{ path: '/__preview', element: <PreviewPage /> }]
        : []),
      // Mock QA Console — DEV-ONLY, same gating + tree-shake as /__preview. Root
      // route with an in-page workspace picker (?ws=<id>); the authed fetch
      // carries the session cookie, so a logged-in operator's calls resolve.
      // Nothing renders / no route exists in production.
      ...(PREVIEW_ENABLED && MockQaConsolePage
        ? [{ path: '/__qamock', element: <MockQaConsolePage /> }]
        : []),
      // Interaction Inspector — DEV-ONLY, same gating + tree-shake as /__preview. Paste any id
      // (run/trace/message/thread) → the human↔agent saga DAG. The 🔍 on each agent message
      // deep-links here (/__inspect?key=<runId>). Nothing renders in production.
      ...(PREVIEW_ENABLED && InspectPage
        ? [{ path: '/__inspect', element: <InspectPage /> }]
        : []),
      {
        path: '/health',
        element: (
          <div className="flex items-center justify-center min-h-screen">
            <div className="text-center">
              <h1 className="text-2xl font-bold text-positive mb-2">Frontend Terminal Service</h1>
              <p className="text-muted-foreground">Service is running and healthy</p>
              <p className="text-sm text-muted-foreground mt-2">
                Version: 1.0.0 | Environment: {import.meta.env.MODE}
              </p>
            </div>
          </div>
        ),
      },
      // Legacy unscoped redirect — runs BEFORE the protected layout because it
      // does its own auth-aware navigation (active-workspace lookup) and would
      // otherwise be gated through ProtectedRoute redundantly.
      { path: '/agents/c/:channelId/*', element: <LegacyUnscopedAgentsRedirect /> },

      // Everything else is gated by the operator's session.
      {
        element: <ProtectedLayout />,
        children: [
          // Top-level /me — bounce to the active workspace's operator-profile view
          // (rendered by the messaging layout, so it keeps the channel sidebar + top bar).
          { path: '/me', element: <RootRedirect subpath="me" /> },
          // Workspace picker (no chrome).
          { path: '/workspaces', element: <WorkspacesPickerPage /> },
          // First-run: create a workspace + the onboarding wizard (account shell,
          // session but no workspace context yet). `/workspaces/new` is static so
          // it ranks above the `/workspaces/:wsId` dynamic segment.
          { path: '/workspaces/new', element: <WorkspaceCreationPage /> },
          // The wizard's step lives in the path (/onboarding/template, …) so each
          // step is a refresh-stable, back/forward-able route. Bare /onboarding
          // resumes at the persisted step (OnboardingPage redirects to the slug).
          { path: '/onboarding', element: <OnboardingPage /> },
          { path: '/onboarding/:step', element: <OnboardingPage /> },
          // Account-level pages — cross-space, NOT workspace-routed (no :wsId),
          // but rendered INSIDE the app shell (surface rail + topbar switcher) via
          // AccountLayout, scoped to the active workspace. See AccountLayout above.
          {
            element: <AccountLayout />,
            children: [
              // Personal account settings.
              { path: '/account', element: <AccountPage /> },
              // next-UX P1 (spaces, frame 06) — cross-space people directory.
              { path: '/members', element: <MembersDirectoryPage /> },
              // next-UX P5 (M4, frame 02) — organizations home + detail (orgs span workspaces).
              { path: '/organizations', element: <OrgsHomePage /> },
              { path: '/organizations/:orgId', element: <OrgDetailPage /> },
            ],
          },
          // Root + legacy paths — bounce to the last-used workspace or the picker.
          { path: '/', element: <RootRedirect /> },
          { path: '/terminal', element: <RootRedirect subpath="terminal" /> },
          { path: '/agents', element: <RootRedirect /> },
          { path: '/workspace', element: <RootRedirect subpath="files" /> },
          { path: '/files', element: <RootRedirect subpath="files" /> },

          // Workspace-scoped. WorkspaceLayout validates membership + mirrors
          // :wsId into localStorage so the (non-React) X-Workspace-Id header
          // builder stays in sync.
          {
            path: '/workspaces/:wsId',
            element: <WorkspaceLayout />,
            children: [
              { index: true, element: <Navigate to="c/global" replace /> },
              { path: 'terminal', element: <TerminalRoute /> },
              { path: 'files', element: <WorkspaceIDE /> },

              // Persistent messaging shell — one element, twelve URL patterns.
              { element: <AgentMessagingLayout />, children: [...messagingChildren] },

              // Chrome-free embed of the SAME chat (BROWSER-EXTENSION-RELAY §14) — the Nomik Bridge
              // overlay frames this. Reuses AgentMessagingLayout's full wiring under WorkspaceLayout
              // (workspace context + session cookie); deriveView returns 'chat', WorkspaceShell renders
              // chromeless (embed), and the channel sidebar is hidden.
              { path: 'embed/chat/:channelId', element: <AgentMessagingLayout /> },

              // Recipe library — full surface (mirrors the workflows gallery).
              { path: 'recipes', element: <RecipesPage /> },

              // Knowledge (org brain). Static segments (review/new) rank above
              // the dynamic :itemId in the data router, so order is cosmetic.
              { path: 'knowledge', element: <KnowledgePage /> },
              { path: 'knowledge/review', element: <PromotionQueuePage /> },
              { path: 'knowledge/new', element: <KnowledgeArticlePage /> },
              { path: 'knowledge/:itemId', element: <KnowledgeArticlePage /> },

              // next-UX P2 (M2) — Goals home (frame #f9) + the Goal HUB detail (frame #f10).
              { path: 'goals', element: <GoalsHomePage /> },
              { path: 'goals/:goalId', element: <GoalHubPage /> },

              // next-UX P3 (M3) — the live cost dashboard (frame f16).
              { path: 'cost', element: <CostDashboardPage /> },
              // next-UX P3 (M3) — the crew's shared Kanban board (frame f11).
              // Owns bare /board (the workspace-wide read-model roll-up); the
              // interactive channel-scoped board stays in the messaging shell
              // at board/:scopeId.
              { path: 'board', element: <BoardPage /> },
              // next-UX P3 (M3) — the unified fleet roster (frame 08).
              { path: 'fleet', element: <FleetPage /> },
              // next-UX P6 (M3) — the suite marketplace (frame 12).
              { path: 'suite', element: <SuiteMarketplacePage /> },
              // next-UX (Lane C ask C2) — Voice promoted to a space-level surface
              // (was reachable only via Manage). VoiceSurfacePage wraps the shared
              // VoicePage in WorkspaceShell; the SurfaceList rail entry + this route
              // give it first-class placement next to the other work surfaces.
              // `manage/voice` stays (bare VoicePage) for the config deep-link.
              { path: 'voice', element: <VoiceSurfacePage /> },
              // Agenda (time plane) — calendars + scheduled runs + approvals + deadlines.
              { path: 'agenda', element: <AgendaSurfacePage /> },
              // next-UX P6 — CRM module surface (reached via the suite marketplace's Open).
              { path: 'crm', element: <CrmPage /> },
              // next-UX P6 — Finance module surface (invoices), reached via the suite marketplace.
              { path: 'finance', element: <FinancePage /> },
              { path: 'finance/invoices/:invoiceId', element: <InvoiceDetailPage /> },
              // next-UX P6 — Support module surface (tickets), reached via the suite marketplace.
              { path: 'support', element: <SupportPage /> },
              // next-UX B2 — the generic records browser (defaults to the contact type; /records/:objectType for any other).
              { path: 'records', element: <RecordsBrowserPage /> },
              { path: 'records/:objectType', element: <RecordsBrowserPage /> },
              // next-UX P6 — Analytics module surface (entitlement-gated; FeatureGate renders the upsell when locked).
              { path: 'analytics', element: <AnalyticsPage /> },
              // next-UX 05b — Context Genesis: the dual-world onboarding sweep. Reached
              // from the onboarding "done" step + the Manage hub (not a sidebar surface).
              { path: 'genesis', element: <ContextGenesisPage /> },
              // next-UX P4 (M3) — external / BYO agent pairing (frame #11). Reached from
              // Manage › Agents › Connect (no sidebar surface of its own).
              { path: 'external-agents', element: <ExternalAgentsPage /> },

              // WS-WORKFLOWS Phase 3 — gallery + editor + run pages.
              { path: 'workflows', element: <WorkflowGalleryPage /> },
              { path: 'workflows/:workflowId/edit', element: <WorkflowEditorPage /> },
              { path: 'workflows/:workflowId/yaml', element: <WorkflowYamlPage /> },
              { path: 'workflows/:workflowId/runs', element: <WorkflowRunHistoryPage /> },
              { path: 'workflows/:workflowId/versions', element: <WorkflowVersionsPage /> },
              { path: 'workflow-runs/:runId', element: <WorkflowRunDetailPage /> },

              // Manage area — workspace-scoped management (connectors, AI
              // providers, members). ManageLayout owns the settings sub-nav;
              // each section renders into its main slot. Billing/seats/SSO
              // (ee/, cloud-only) slot in here later, gated by edition.
              {
                path: 'manage',
                element: <ManageLayout />,
                children: [
                  // The Manage hub lands here — a grouped card grid over all
                  // sections (not a redirect to one of them).
                  { index: true, element: <ManageHubPage /> },
                  // People & agents — Fleet (the roster) lives in Manage; the daily
                  // lens on agents is Goals, not a standing Fleet surface.
                  { path: 'fleet', element: <FleetPage /> },
                  // agents/* and teams/* are nested-<Routes> wrappers (index +
                  // create/:id/edit), so they take a splat.
                  { path: 'agents/*', element: <AgentsManagePage /> },
                  { path: 'connectors', element: <IntegrationsIndex scope="all" /> },
                  { path: 'reach', element: <ReachMatrixPage /> },
                  { path: 'context', element: <ContextManagerPage /> },
                  { path: 'providers', element: <IntegrationsIndex scope="llm" /> },
                  { path: 'voice', element: <VoiceManagePage /> },
                  { path: 'settings', element: <WorkspaceManagePage /> },
                  { path: 'members', element: <MembersPage /> },
                  { path: 'teams/*', element: <TeamsPage /> },
                  { path: 'autonomy', element: <AutonomyPage /> },
                  // Grants & mandates and the data-access log are now their own
                  // routable governance surfaces (were embedded in Autonomy).
                  { path: 'mandates', element: <MandatesPage /> },
                  { path: 'review-log', element: <ReviewLogPage /> },
                  { path: 'activity', element: <ActivityLogPage /> },
                  { path: 'killswitch', element: <KillswitchPage /> },
                  // Billing — cloud edition only (ee/); absent in OSS builds.
                  ...(BillingPage ? [{ path: 'billing', element: <BillingPage /> }] : []),
                ],
              },

              // Legacy in-workspace /agents/c/* deep-link shape — keep alive.
              { path: 'agents/c/:channelId', element: <LegacyScopedAgentsRedirect /> },
              { path: 'agents/c/:channelId/m/:messageId', element: <LegacyScopedAgentsRedirect /> },
              { path: 'agents/c/:channelId/t/:rootId', element: <LegacyScopedAgentsRedirect /> },
              { path: 'workspace', element: <Navigate to="../files" replace relative="path" /> },

              // Legacy console-web deep-links land here (console.* 301s to app.*
              // path-preserving). Any unmatched workspace subpath maps to the new
              // shape — must stay LAST so real routes above always win.
              { path: '*', element: <LegacyConsoleWorkspaceRedirect /> },
            ],
          },
        ],
      },

      // 404 fallback
      {
        path: '*',
        element: (
          <div className="flex items-center justify-center min-h-screen">
            <div className="text-center">
              <h1 className="text-4xl font-bold text-destructive mb-2">404</h1>
              <p className="text-muted-foreground mb-4">Page not found</p>
              <a href="/workspaces?pick=1" className="text-primary underline hover:no-underline">Choose a workspace</a>
            </div>
          </div>
        ),
      },
    ],
  },
])

function App() {
  // Live theme threaded into Sonner — its default is "light", so toasts in
  // dark mode would otherwise paint with white surface + dark text.
  const { resolved } = useTheme()
  return (
    <ErrorBoundary>
      <PersistQueryClientProvider client={queryClient} persistOptions={persistOptions}>
        <TooltipProvider delayDuration={250} skipDelayDuration={500}>
          {/* AuthProvider doesn't use router hooks (just useAuthStore +
              fetch); keeping it ABOVE RouterProvider means a re-auth on a
              transient 5xx doesn't unmount the whole router tree. */}
          <AuthProvider>
            {/* LocaleProvider seeds from the browser synchronously (no first-paint flash) and
                reconciles to the saved /v1/me/locale preference once authenticated. Inside
                AuthProvider so it can read the session; above the router so every surface can
                useFormatters(). See docs/specs/LOCALIZATION-CURRENCY-DATE.md. */}
            <LocaleProvider>
              <RouterProvider router={router} />
            </LocaleProvider>
          </AuthProvider>

          {/* Singleton host for chat-inline connector flows (paste API key,
              OAuth popup, …). Any MessageRow can open it by writing to
              useConnectorActionStore; mounted once so we don't re-create
              the modal per row. */}
          <ConnectorActionHost />

          <Toaster position="bottom-right" theme={resolved} toastOptions={{ className: 'bg-background border-border' }} />
          <SwUpdateBanner />
          <NotificationSync />
          <PushPermissionPrompt />

          {import.meta.env.DEV && <ReactQueryDevtools initialIsOpen={false} />}
        </TooltipProvider>
      </PersistQueryClientProvider>
    </ErrorBoundary>
  )
}

export default App
