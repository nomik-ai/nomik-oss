import { useState } from 'react'
import { useNavigate } from 'react-router'
import { Plus, Bot, AlertTriangle, Link2 } from 'lucide-react'
import { useAgents } from '../hooks/useAgents'
import { AgentCard } from '../components/AgentCard'
import { useWorkspacePath } from '@/features/workspaces/hooks/useWorkspacePath'
import { Icon, Button, EmptyState, LoadingState, PageHeader, SearchInput } from '@nomik/ui'
import type { Agent } from '@/shared/types/agent'

// Identity-collapse Phase 2: specialists with NULL identity_text were stripped
// of their pre-collapse persona fields and need re-editing. Oracles auto-recover.
function needsIdentityReedit(a: Agent): boolean {
  if (a.kind === 'oracle') return false
  return !a.identityText || a.identityText.trim().length === 0
}

export function AgentsList() {
  const navigate = useNavigate()
  const ws = useWorkspacePath()
  const [searchQuery, setSearchQuery] = useState('')
  // Lifecycle / provider / delete now live inside each AgentCard (scoped per
  // agent), so the list only needs the roster + its loading state.
  const { agents, isLoading } = useAgents()

  // name is non-null in the schema and description is nullable, but guard both:
  // a search box must never crash the whole route on a record with a missing
  // field (a null description would throw on .toLowerCase()).
  const q = searchQuery.toLowerCase()
  const filtered = agents.filter((a) =>
    (a.name ?? '').toLowerCase().includes(q) ||
    (a.description ?? '').toLowerCase().includes(q)
  )

  if (isLoading) {
    return <LoadingState block size="md" label="Loading agents…" />
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title="Agents"
        actions={
          // next-UX 11-surfaces frame 46 — "Bring your own agent" lives at
          // Manage › Agents › Connect: pair an external/local brain (OpenClaw,
          // Nomik Desktop, custom HTTP) that runs off-sandbox under the same gates.
          <div className="flex gap-2">
            <Button variant="outline" onClick={() => navigate(ws('external-agents'))}>
              <Icon icon={Link2} size="sm" className="mr-2" />
              Connect external
            </Button>
            <Button variant="default" onClick={() => navigate(ws('manage/agents/create'))}>
              <Icon icon={Plus} size="sm" className="mr-2" />
              Create agent
            </Button>
          </div>
        }
      />

      <SearchInput
        placeholder="Search agents…"
        value={searchQuery}
        onValueChange={setSearchQuery}
        aria-label="Search agents"
      />

      {/* Identity-collapse Phase 2: surface the "force re-edit" cohort so operators
          don't discover empty identities one-by-one when opening each agent's edit form. */}
      {agents.filter(needsIdentityReedit).length > 0 && (
        <div role="status" className="rounded-md border border-warning bg-warning-tint/40 p-3 text-sm flex items-start gap-2">
          <Icon icon={AlertTriangle} size="sm" className="text-warning mt-0.5 shrink-0" />
          <p className="text-warning-ink">
            <span className="font-medium">
              {agents.filter(needsIdentityReedit).length} agent{agents.filter(needsIdentityReedit).length === 1 ? '' : 's'} need{agents.filter(needsIdentityReedit).length === 1 ? 's' : ''} re-editing.
            </span>{' '}
            The persona-collapse refactor stripped legacy structured fields; open each one's
            edit form and write a short "who you are" blob in the new Identity field.
          </p>
        </div>
      )}

      {filtered.length === 0 ? (
        <EmptyState
          icon={Bot}
          title="No agents found"
          description={searchQuery ? 'Try adjusting your search.' : 'Create your first agent to get started.'}
          action={
            !searchQuery && (
              <Button variant="default" onClick={() => navigate(ws('manage/agents/create'))}>
                Create agent
              </Button>
            )
          }
        />
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
          {filtered.map((agent) => (
            <AgentCard key={agent.id} agent={agent} />
          ))}
        </div>
      )}
    </div>
  )
}
