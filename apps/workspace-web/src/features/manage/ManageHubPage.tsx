import { Link } from 'react-router'
import { Settings, Sparkles } from 'lucide-react'
import { Icon, PageHeader, StatusChip } from '@nomik/ui'
import { useWorkspacePath } from '@/features/workspaces/hooks/useWorkspacePath'
import { SECTIONS, GROUPS } from './sections'
import { useManagePosture } from './hooks/useManagePosture'

// The Manage hub landing page — `/workspaces/:id/manage` lands here (not a
// redirect to Connectors). A grouped card grid over the same SECTIONS the
// sub-nav uses, so every governance/workspace/people control has one orienting
// home with a one-line description and a deep link. Governance-bearing cards
// also carry a live posture pill (kill-switch state, connector health, mandate
// count, autonomy summary) so the hub reads as a dashboard, not just a menu.
export function ManageHubPage() {
  const ws = useWorkspacePath()
  const posture = useManagePosture()
  return (
    <div className="space-y-6">
      <PageHeader
        icon={Settings}
        title="Manage"
        description="Everything that governs this workspace — agents and connectors, autonomy and the audit trail, people and plan."
      />
      {/* next-UX 05b (Context Genesis) — the dual-world context-setup flow. A
          one-time "get started" action (not a recurring setting), so it sits as
          a highlighted card above the governance grid rather than in the sections. */}
      <Link
        to={ws('genesis')}
        className="group flex items-center gap-3 rounded-lg border border-border bg-brand-tint/40 p-4 transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span className="shrink-0 rounded-md bg-brand-tint p-1.5 text-foreground">
          <Icon icon={Sparkles} size="sm" />
        </span>
        <span className="min-w-0">
          <span className="block text-sm font-semibold text-foreground">Set up your context</span>
          <span className="block text-xs text-muted-foreground">
            Sweep your connected inbox to build your personal &amp; professional worlds — agents act with the right context, nothing crosses.
          </span>
        </span>
      </Link>
      {GROUPS.map((group) => (
        <section key={group} aria-labelledby={`manage-group-${group}`} className="space-y-2.5">
          <h2
            id={`manage-group-${group}`}
            className="text-label-xs font-semibold uppercase tracking-wide text-muted-foreground"
          >
            {group}
          </h2>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {SECTIONS.filter((s) => s.group === group).map((s) => {
              const pill = posture[s.to]
              return (
                <Link
                  key={s.to}
                  to={ws(s.to)}
                  className="group rounded-lg border border-border p-4 transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <div className="flex items-center gap-2.5">
                    <span className="shrink-0 rounded-md bg-brand-tint p-1.5 text-foreground">
                      <Icon icon={s.icon} size="sm" />
                    </span>
                    <span className="text-sm font-semibold text-foreground">{s.label}</span>
                    {pill && <StatusChip status={pill.status} label={pill.label} className="ml-auto shrink-0" />}
                  </div>
                  <p className="mt-2 text-xs text-muted-foreground">{s.desc}</p>
                </Link>
              )
            })}
          </div>
        </section>
      ))}
    </div>
  )
}
