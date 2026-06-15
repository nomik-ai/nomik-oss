import * as React from "react"
import { Menu } from "lucide-react"
import { Button } from "./button"
import { Icon } from "./icon"
import { cn } from "../../utils/cn"

// Unified outer chrome for both console-web (DashboardLayout) and
// workspace-web (WorkspaceShell). Owns the bits both apps got wrong
// independently: viewport sizing, the mobile-drawer state machine,
// click-outside-to-close, the skip-to-content a11y link, the z-stack.
//
// The sidebar + topbar are SLOTS — each app passes its own chrome
// content. That way the shape stays consistent across apps without
// forcing them to share opinionated Sidebar/Nav components.
//
// Two layout flavors via the `density` prop:
//   - 'padded'  (default for control-plane / console-web): the main area
//     has `p-6 bg-muted/50 mx-auto max-w-7xl` — classic SaaS centered.
//   - 'flush'   (workspace-web): main fills the viewport without padding
//     or background, for surfaces that paint their own (chat, terminal,
//     files, the workflow editor).

export interface AppShellProps {
  /** next-UX P1 (frame 01, the 3-level shell) — the org-level RAIL, leftmost of the three
   *  nav axes (rail → org · sidebar → space · topbar tabs → surface). A slot like the
   *  others; omitted = zero layout change (backoffice-web and fullscreen surfaces never
   *  pass it). The rail renders OUTSIDE the mobile drawer — it's identity-level nav, the
   *  drawer pattern only governs the space sidebar. */
  rail?: React.ReactNode
  /** Left rail content. When omitted, no sidebar renders (e.g. terminal fullscreen). */
  sidebar?: React.ReactNode
  /** Top-bar content. The shell renders the h-12 wrapper + menu-toggle button;
   *  consumers only fill the right side (nav, title, actions). */
  topbar?: React.ReactNode
  /** Override classes on the topbar wrapper (merged after the defaults, so
   *  later classes win). Use this to swap the header background — e.g. a
   *  workspace surface passing 'bg-sidebar' for Slack-style L-chrome tint. */
  topbarClassName?: string
  /** Override classes on the outer wrapper (merged after the default
   *  `bg-background`, so later classes win). Pair with `mainClassName` to
   *  create a Linear/Notion-style rounded inner-corner: outer paints the
   *  chrome tint, main paints canvas + has a `rounded-tl-*`, and the
   *  rounding cutout reveals the chrome through. */
  outerClassName?: string
  /** Override classes on the <main> element (merged after the defaults,
   *  so later classes win). Workspace-web passes
   *  `bg-background rounded-tl-[15px]` to draw main as a rounded panel
   *  floating in the tinted chrome. */
  mainClassName?: string
  /** Optional bottom strip — terminal status bar, etc. */
  footer?: React.ReactNode
  /** Centered-padded for SaaS dashboards vs. flush for full-bleed surfaces. */
  density?: "padded" | "flush"
  /** Extra classes on the outer wrapper (e.g. workspace's fullscreen mode adds `fixed inset-0 z-50`). */
  className?: string
  /** Controlled drawer mode — pair with onDrawerOpenChange. Use this when
   *  the sidebar needs to react to drawer state (e.g. close on nav click). */
  drawerOpen?: boolean
  onDrawerOpenChange?: (open: boolean) => void
  children: React.ReactNode
}

export function AppShell({
  rail,
  sidebar,
  topbar,
  topbarClassName,
  outerClassName,
  mainClassName,
  footer,
  density = "padded",
  className,
  drawerOpen: controlledOpen,
  onDrawerOpenChange,
  children,
}: AppShellProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(false)
  const isControlled = controlledOpen !== undefined
  const drawerOpen = isControlled ? controlledOpen : uncontrolledOpen
  const setDrawerOpen = (next: boolean) => {
    if (!isControlled) setUncontrolledOpen(next)
    onDrawerOpenChange?.(next)
  }
  const hasSidebar = sidebar != null

  return (
    <div className={cn("h-screen w-screen bg-background text-foreground flex overflow-hidden relative", outerClassName, className)}>
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-tooltip focus:rounded focus:bg-primary focus:px-3 focus:py-2 focus:text-primary-foreground"
      >
        Skip to content
      </a>

      {rail}

      {hasSidebar && (
        <>
          {/* Mobile slide-over backdrop (md-) */}
          {drawerOpen && (
            <button
              type="button"
              aria-label="Close sidebar"
              className="md:hidden absolute inset-0 z-modal-backdrop bg-overlay"
              onClick={() => setDrawerOpen(false)}
            />
          )}
          <div
            className={cn(
              "absolute inset-y-0 left-0 z-modal transition-transform md:static md:z-auto md:translate-x-0",
              drawerOpen ? "translate-x-0" : "-translate-x-full md:translate-x-0",
            )}
          >
            {sidebar}
          </div>
        </>
      )}

      <div className="flex-1 flex flex-col min-w-0">
        {topbar && (
          <header className={cn("h-12 shrink-0 border-b border-border flex items-center gap-2 px-3 bg-background/95 backdrop-blur", topbarClassName)}>
            {hasSidebar && (
              <Button
                variant="ghost"
                size="icon"
                className="h-8 w-8 md:hidden"
                aria-label="Toggle sidebar"
                onClick={() => setDrawerOpen(!drawerOpen)}
              >
                <Icon icon={Menu} size="sm" />
              </Button>
            )}
            {topbar}
          </header>
        )}

        <main
          id="main-content"
          // tabIndex=0 makes the scrollable main keyboard-accessible per
          // WCAG 2.1.1 (axe: scrollable-region-focusable). Skip-link target
          // still works because both fragment URLs and focus() respect the
          // id selector. Was previously -1 — programmatic only, no tab.
          tabIndex={0}
          aria-label="Main content"
          className={cn(
            "flex-1 flex flex-col min-h-0 overflow-auto",
            density === "padded" && "bg-muted/50 p-6",
            mainClassName,
          )}
        >
          {density === "padded" ? (
            <div className="mx-auto w-full max-w-7xl flex-1">{children}</div>
          ) : (
            children
          )}
        </main>

        {footer}
      </div>
    </div>
  )
}
