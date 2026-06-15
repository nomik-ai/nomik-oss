import { Link } from 'react-router'
import { ChevronUp, Hexagon, LogOut, Settings, UserCog } from 'lucide-react'
import { cn, Icon, ThemeToggle } from '@nomik/ui'
import { Avatar } from '@/shared/components/ui/avatar'
import { useAuthStore } from '@/features/auth/stores/authStore'
import { clearBounceTracking } from '@/features/auth/consoleBounce'
import { getOperatorId, getOperatorLabel } from '@/features/auth/operator'
import { useActiveWorkspaceId } from '@/features/auth/activeWorkspace'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@nomik/ui'

// Operator profile menu — Radix DropdownMenu so we inherit focus trap,
// ESC handling, outside-click, animations from the design-system primitive.
// `placement='top'` opens upward (sidebar-bottom mounting, where opening
// down would clip below the viewport).
//
// Trigger is a full-width borderless row that lights up on hover — it reads
// as part of the sidebar chrome, not a boxed control pasted into it. The
// human operator's avatar is neutral (colorFor special-cases the operator),
// matching the agent-vs-human distinction used everywhere else.
//
// Photo + display name editing live in Settings (account menu → Settings →
// Profile), not here — this menu just links there.
export function ProfileMenu({
  className,
  placement = 'top',
  dense = false,
}: {
  className?: string
  placement?: 'bottom' | 'top'
  /** Slim L1 surface-rail mode (SHELL-AND-NAVIGATION.md v1.2 §2.B): render the
   *  avatar only — centered, no name/email/chevron — so the single account home
   *  fits the ~76px icon rail. The full label still lives in the dropdown header. */
  dense?: boolean
}) {
  const operatorId = getOperatorId()
  const label = getOperatorLabel() || 'You'
  const email = useAuthStore((s) => s.user?.email) ?? ''
  const avatarUrl = useAuthStore((s) => s.user?.avatar_url) ?? null
  const wsId = useActiveWorkspaceId()
  // next-UX SHELL-AND-NAVIGATION.md §2.D — one coherent account home. Two clearly
  // distinct destinations: My profile = your member identity in THIS space (the `me`
  // view inside the chat layout, same shape as an agent profile); Account & settings =
  // the global cross-space surface (profile · preferences · sessions · connections ·
  // notifications · privacy). No more triple /me · /me?tab=preferences · /account.
  const meBase = wsId ? `/workspaces/${wsId}/me` : '/me'

  const handleSignOut = async () => {
    await useAuthStore.getState().logout()
    // Native sign-in lives in-app now — land on the local /login and STAY there.
    // Hard-replace (not a SPA nav) so we don't transiently mount a ProtectedRoute
    // that re-redirects; clear the throttle so a later legit redirect isn't blocked.
    clearBounceTracking()
    window.location.replace('/login')
  }

  const isTop = placement === 'top'
  // Secondary line is the email when we have one AND it isn't already what
  // the primary label is showing (label falls back to email when there's no
  // display_name — don't print it twice).
  const secondary = email && email !== label ? email : null
  // Hard char-cap so the sidebar-anchored trigger row never elbows the
  // chevron / avatar gutter — CSS truncate fires too late at this width.
  // Full name remains in the dropdown header (15-char cap on the trigger only).
  const NAME_CAP = 15
  const triggerLabel = label.length > NAME_CAP ? label.slice(0, NAME_CAP - 1) + '…' : label

  return (
    <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label="Account menu"
            data-testid="profile-menu"
            title={dense ? label : undefined}
            className={cn(
              'group flex items-center rounded-md text-left transition-colors hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
              dense ? 'w-full justify-center py-1.5' : 'w-full gap-2.5 px-2 py-1',
              className,
            )}
          >
            {/* sm (28px) instead of md (36px) — proportionate to chrome, not to chat rows.
                Wrapper sits in a 32px slot so the avatar's visual size matches the
                workspace tile above (both ~32px wide), giving the two anchor rows a
                shared identifier-gutter width. */}
            <span className="flex h-8 w-8 shrink-0 items-center justify-center">
              <Avatar id={operatorId} label={label} size="sm" imageUrl={avatarUrl} />
            </span>
            {/* Slim L1 rail (dense): avatar only — the name/email + chevron drop (they
                still live in the dropdown header). The `title` keeps the name on hover. */}
            {!dense && (
              <span className="flex min-w-0 flex-1 items-center gap-2.5">
                <span className="min-w-0 flex-1" title={label}>
                  <span className="block truncate text-sm font-semibold text-foreground">{triggerLabel}</span>
                  {secondary && (
                    <span className="block truncate text-code-xs text-muted-foreground">{secondary}</span>
                  )}
                </span>
                <Icon
                  icon={ChevronUp}
                  size="xs"
                  className={cn(
                    'shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100',
                    !isTop && 'rotate-180',
                  )}
                />
              </span>
            )}
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          side={isTop ? 'top' : 'bottom'}
          sideOffset={8}
          className="w-[var(--radix-dropdown-menu-trigger-width)] min-w-60"
        >
          <DropdownMenuLabel className="flex items-center gap-2.5 py-2 font-normal">
            <Avatar id={operatorId} label={label} size="md" imageUrl={avatarUrl} />
            <span className="min-w-0">
              <span className="block truncate text-sm font-semibold text-foreground">{label}</span>
              {secondary && (
                <span className="block truncate text-code-xs text-muted-foreground">{secondary}</span>
              )}
            </span>
          </DropdownMenuLabel>
          <DropdownMenuSeparator />
          <DropdownMenuItem asChild>
            <Link to={meBase} viewTransition className="cursor-pointer" title="Your member identity in this space">
              <Icon icon={UserCog} className="mr-2 text-primary" />
              My profile
            </Link>
          </DropdownMenuItem>
          <DropdownMenuItem asChild>
            <Link to="/account" viewTransition className="cursor-pointer" title="Profile · preferences · sessions · connections · privacy">
              <Icon icon={Settings} className="mr-2" />
              Account &amp; settings
            </Link>
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          {/* Theme picker — auto/dark/light. Stops the dropdown from closing
              on click (default behaviour for a menu item) so the operator can
              try each option without re-opening the menu. */}
          <div
            className="flex items-center justify-between gap-2 px-2 py-1.5 text-sm"
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.stopPropagation()}
          >
            <span className="text-muted-foreground">Theme</span>
            <ThemeToggle />
          </div>
          <DropdownMenuItem asChild>
            <Link to="/organizations" viewTransition className="cursor-pointer" title="Switch or manage organizations">
              <Icon icon={Hexagon} className="mr-2" />
              Switch organization
            </Link>
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            onSelect={handleSignOut}
            className="text-destructive focus:text-destructive cursor-pointer"
          >
            <Icon icon={LogOut} className="mr-2" />
            Sign out
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    )
}
