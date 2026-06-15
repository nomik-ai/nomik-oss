import { type ReactNode, useState } from 'react'
import { AppShell, Icon } from '@nomik/ui'
import { Search } from 'lucide-react'
import { SidebarChrome } from './SidebarChrome'
import { WorkspaceSwitcher } from './WorkspaceSwitcher'
import { WorkspaceBreadcrumb } from './WorkspaceBreadcrumb'
import { CreateMenu } from './CreateMenu'
import { NotificationBell } from '@/features/notifications/components/NotificationBell'
import { BridgeStatusChip } from '@/features/bridge/BridgeStatusChip'
import { BridgeApprovalCard } from '@/features/bridge/BridgeApprovalCard'
import { IsolationBanner } from './IsolationBanner'
import { useCommandPalette } from '@/features/agents/hooks/useCommandPalette'
import { CommandPalette } from '@/features/agents/components/CommandPalette'
import { useAgents, useChannels } from '@/features/agents/hooks/useAgentMessaging'
import { useAgentIdentity } from '@/features/agents/hooks/useAgentIdentity'
import { useChannelNavigation } from '@/features/agents/hooks/useChannelNavigation'

interface WorkspaceShellProps {
  /** Sidebar-switcher subpath — where each row navigates when changing workspaces.
   *  Pass the surface-specific tail ('c/global', 'terminal', 'files'). */
  subpath: string
  /** Top-bar left-of-actions slot. Surface title + any view-specific chrome
   *  (e.g. tab strip). Sits between the breadcrumb and actions. */
  title?: ReactNode
  /** Top-bar location breadcrumb. Defaults to the workspace breadcrumb; the
   *  account shell (AccountLayout) overrides it with <AccountBreadcrumb/>, since
   *  account pages span workspaces and the workspace breadcrumb self-blanks. */
  breadcrumb?: ReactNode
  /** Top-bar right slot. Surface-specific actions (e.g. "New session",
   *  "Container FS", chat's Board/Stop-all). */
  actions?: ReactNode
  /** Optional bottom status bar (terminal uses one — h-6 strip). */
  footer?: ReactNode
  /** When true, hide the sidebar entirely (terminal's fullscreen mode). */
  hideSidebar?: boolean
  /** When true, render ONLY the children — no rail, topbar, or AppShell chrome. Used by the
   *  /embed/chat surface the Nomik Bridge extension overlay frames (BROWSER-EXTENSION-RELAY §14). */
  embed?: boolean
  /** Surface main content. */
  children: ReactNode
  /** Outer wrapper extra classes (e.g. terminal adds `fixed inset-0 z-modal` in
   *  fullscreen). Use sparingly — AppShell already sets dimensions. */
  className?: string
}

/**
 * Unified outer chrome for every workspace-scoped surface (chat, terminal,
 * files). Delegates viewport + mobile-drawer to @nomik/ui's AppShell;
 * owns the workspace-specific sidebar (SidebarChrome) and top-bar
 * composition (breadcrumb + title + actions).
 */
export function WorkspaceShell({
  subpath,
  title,
  breadcrumb,
  actions,
  footer,
  hideSidebar = false,
  embed = false,
  children,
  className,
}: WorkspaceShellProps) {
  // next-UX (Lane C ask C3) — the ⌘K command palette lives at the shell level so it
  // works on EVERY surface (board/cost/fleet/voice/…), not just chat. The roster
  // fetch is gated on `palette.open` so non-chat surfaces don't poll agents/channels
  // just to host a usually-closed palette; the cache warms on first open (instant
  // thereafter, and already warm on chat where the messaging layout fetches them).
  const palette = useCommandPalette()
  const { data: agents = [] } = useAgents(palette.open)
  const { data: channels = [] } = useChannels(palette.open)
  const { labelOf, statusOf } = useAgentIdentity(agents)
  const { openChannel } = useChannelNavigation()
  // Controlled mobile drawer — so a surface/channel tap inside the sidebar
  // closes the slide-over (AppShell's uncontrolled mode can't, since nav lives
  // in the sidebar now). Desktop ignores it (the sidebar is always static).
  const [drawerOpen, setDrawerOpen] = useState(false)
  // Chromeless embed (frameable chat surface): no rail/topbar/AppShell — just the content, so a
  // 360px overlay iframe shows only the conversation. Hooks above still run (React rules).
  if (embed) {
    return <div className="h-screen flex min-h-0 bg-background">{children}</div>
  }
  return (
    <AppShell
      density="flush"
      className={className}
      drawerOpen={drawerOpen}
      onDrawerOpenChange={setDrawerOpen}
      // SHELL-AND-NAVIGATION.md v1.4 — the separate org RAIL is gone: org switching
      // folded into the topbar org dropdown (WorkspaceSwitcher inline), so the shell
      // starts at the surface rail (L1). One org control, not two.
      sidebar={hideSidebar ? undefined : <SidebarChrome onNavigate={() => setDrawerOpen(false)} />}
      // T5 SPACING_AND_LAYOUT_SPEC.md §1+§2 — the panel floats in the tinted chrome
      // (margins/radii/border below). The L-seam highlight is an INSET box-shadow, not
      // border-top/left: a border consumes layout and shifts the panel 1px at the rail
      // seam, whereas box-shadow paints without taking space, so the panel sits flush
      // and the highlight reads as a chamfer. view-transition-name app-main pairs with
      // index.css so the rounded top-left survives channel switches; pt-[10px] centers
      // the topbar row in the chrome strip.
      topbarClassName="bg-sidebar border-b-0 pt-[10px]"
      outerClassName="bg-sidebar"
      mainClassName={[
        "bg-background m-[10px_10px_10px_0]",
        "rounded-tl-[15px] rounded-tr-[9px] rounded-br-[9px] rounded-bl-[9px]",
        "border border-border",
        "shadow-[inset_1px_1px_0_var(--border-highlight),var(--shadow-lg)]",
        "[view-transition-name:app-main]",
      ].join(" ")}
      topbar={
        <>
          {/* SHELL-AND-NAVIGATION.md v1.3 — the org/space switcher lives in the topbar now
              (its single always-visible home), since the L2 pane is conditional and Chat owns
              its channel sidebar in its own content. The breadcrumb beside it reads the
              within-space location (`Surface › detail`). */}
          <WorkspaceSwitcher subpath={subpath} layout="inline" />
          <span className="h-5 w-px bg-border mx-1 hidden md:block" aria-hidden="true" />
          {breadcrumb ?? <WorkspaceBreadcrumb />}
          {title && (
            <>
              <span className="h-5 w-px bg-border mx-1" aria-hidden="true" />
              <div className="flex items-center gap-2 min-w-0">{title}</div>
            </>
          )}
          <div className="flex-1" />
          {/* next-UX (Lane C ask C3) — the command-palette trigger: a visible affordance for
              the always-on ⌘K. Works on every surface (the palette is shell-level). */}
          <button
            type="button"
            data-testid="cmdk"
            onClick={() => palette.setOpen(true)}
            className="inline-flex items-center gap-1.5 h-8 px-2.5 rounded-md text-sm text-foreground/70 transition-colors hover:bg-accent hover:text-foreground"
            aria-label="Search and navigate (Command/Ctrl K)"
            title="Search & navigate (⌘K)"
          >
            <Icon icon={Search} className="h-4 w-4 shrink-0" />
            <span className="hidden text-muted-foreground md:inline">Search</span>
            <kbd className="hidden rounded border border-border bg-muted px-1 text-label-xs text-muted-foreground md:inline">⌘K</kbd>
          </button>
          {/* next-UX SHELL-AND-NAVIGATION.md §2.C — global Create (+); Recipes is no
              longer a permanent topbar button (reach it via Cmd-K / Workflows). */}
          <CreateMenu />
          {/* Nomik Bridge status — only renders if the browser extension is installed. */}
          <BridgeStatusChip />
          {/* next-UX P1 (frame 25) — the per-workspace notification bell rides every surface. */}
          <NotificationBell />
          {actions}
        </>
      }
      footer={footer}
    >
      {/* next-UX P1 (frame 07) — the My Space isolation banner: tops every surface of a
          PERSONAL space (renders nothing elsewhere). Inside the rounded panel so it reads
          as part of the space, not the chrome. */}
      <IsolationBanner />
      {children}
      {/* Nomik Bridge in-app pairing consent — surfaces an agent's request to drive the user's own
          browser here, instead of in the extension popup. Renders nothing unless installed + pending. */}
      <BridgeApprovalCard />
      {/* next-UX (Lane C ask C3) — shell-level command palette (⌘K from anywhere). It's a
          portal Dialog, so it can render here regardless of surface. */}
      {palette.open && (
        <CommandPalette
          channels={channels}
          agents={agents}
          labelOf={labelOf}
          statusOf={statusOf}
          onNavigate={(id) => openChannel(id)}
          onClose={() => palette.setOpen(false)}
        />
      )}
    </AppShell>
  )
}
