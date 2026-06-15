// 🌱 SEED MANIFEST — the single source of truth for the seeded accounts.
//
// There are exactly TWO accounts. Everything a seed needs (workspaces, org,
// billing tier, connector mode, demo content) is declared HERE, so the seeder,
// the agent-starter, and full-reset.sh all read one list instead of each
// re-hardcoding emails + SQL.
//
//   qa@    — the AUTOMATION floor. Lean, deterministic, FULLY MOCKED connectors.
//            The /qa Bash flows, the browser-QA harness, and the agents-training
//            harness all run as this one user (browser-qa@ was folded in here —
//            the old per-test ephemeral workspaces it needed are fine: every
//            tier now allows 100k workspaces, so no enterprise lift is required).
//
//   admin@ — the DEMO floor. The full feature surface + REAL connectors on its
//            "Demo Project". An org ("Acme Inc") on the enterprise plan groups
//            both its workspaces; the effective entitlement is MAX(workspace
//            plan, org plan), so the enterprise org floor grants every feature +
//            suite module to both grouped spaces. Suite modules + CRM deals +
//            goals are seeded as demo content.
//
// `tier` drives FEATURE ENTITLEMENTS (billing.subscription.plan_id +
// workspace.quota_tier) — NOT workspace count, which is unlimited at every tier
// (packages/platform/src/quotas/index.ts, 2026-06-04). `connectors:'real'`
// designates a workspace as PROVIDER_CLOUD_REAL_WORKSPACES (real OAuth + egress
// while every other workspace stays mocked — provider-cloud/egressContext.ts).

export const TEAMMATE_EMAIL = 'teammate@agentworkspace.dev'

// Both accounts seed the same two teams (+ invite the teammate). Shared default.
const DEFAULT_TEAMS = [{ name: 'Platform Squad' }, { name: 'QA Guild' }]

export const ACCOUNTS = [
  {
    key: 'qa',
    email: 'qa@agentworkspace.dev',
    password: 'Qa123!Pass',
    displayName: 'QA User',
    tier: 'pro',                 // lean floor; entitlements only — workspace count is unlimited anyway
    connectors: 'mock',          // deterministic for /qa + agents-training
    org: null,
    workspaces: [
      { name: 'Demo Project', type: 'standard', visibility: 'private' },
    ],
    teams: DEFAULT_TEAMS,
    content: [],                 // kept intentionally empty so the QA shape stays known + minimal
  },
  {
    key: 'admin',
    email: 'admin@agentworkspace.dev',
    password: 'Admin123!Pass',
    displayName: 'Admin User',
    tier: 'pro',                 // workspaces on pro; the org enterprise floor below grants full access
    connectors: 'real',          // its `real: true` workspace hits REAL providers
    org: { name: 'Acme Inc', plan: 'enterprise' },
    workspaces: [
      { name: 'Demo Project', type: 'standard', visibility: 'private', real: true },
      { name: 'Enterprise Space', type: 'enterprise', visibility: 'public' },
    ],
    teams: DEFAULT_TEAMS,
    content: ['modules', 'records', 'goals'],
  },
]

export const accountByKey = (key) => ACCOUNTS.find((a) => a.key === key)

/** The one workspace designated for REAL connectors (PROVIDER_CLOUD_REAL_WORKSPACES). */
export function realWorkspaceTarget() {
  for (const a of ACCOUNTS) {
    if (a.connectors !== 'real') continue
    const ws = a.workspaces.find((w) => w.real) ?? a.workspaces[0]
    if (ws) return { email: a.email, workspaceName: ws.name }
  }
  return null
}
