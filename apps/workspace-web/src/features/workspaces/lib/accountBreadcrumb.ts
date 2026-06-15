// Pure derivation of the ACCOUNT-shell topbar breadcrumb from the route. Kept
// apart from the JSX (AccountBreadcrumb.tsx) so it gates as a plain node-env
// logic test — the repo's breadcrumb/nav convention. The component maps the
// returned shape to icons + links; this decides WHAT the crumb says.
//
// SHELL-AND-NAVIGATION.md v1.4 — account pages (organizations · members ·
// account) span workspaces (no :wsId), so the workspace breadcrumb self-blanks
// and this is its counterpart, fed through WorkspaceShell's `breadcrumb` slot.

export type AccountArea = 'organizations' | 'members' | 'account'

export type AccountCrumb =
  // /organizations/:orgId — the one nested account page: Organizations › <org>.
  | { kind: 'detail'; parent: { label: string; to: string }; current: string }
  // A flat top-level account page — a single current crumb.
  | { kind: 'flat'; area: AccountArea; label: string }
  // Not an account route (e.g. a workspace surface) — render nothing.
  | null

const FLAT: ReadonlyArray<{ prefix: string; area: AccountArea; label: string }> = [
  { prefix: '/organizations', area: 'organizations', label: 'Organizations' },
  { prefix: '/members', area: 'members', label: 'Members' },
  { prefix: '/account', area: 'account', label: 'Account' },
]

export function accountBreadcrumb(
  pathname: string,
  orgId: string | undefined,
  orgName: string | undefined,
): AccountCrumb {
  // An :orgId in the route means the org-detail page — regardless of path shape.
  // The org name is resolved by the caller (cached switcher query); until it warms
  // we show a neutral "Organization" rather than a flash of the bare id.
  if (orgId) {
    return { kind: 'detail', parent: { label: 'Organizations', to: '/organizations' }, current: orgName?.trim() || 'Organization' }
  }
  const flat = FLAT.find((f) => pathname.startsWith(f.prefix))
  return flat ? { kind: 'flat', area: flat.area, label: flat.label } : null
}
