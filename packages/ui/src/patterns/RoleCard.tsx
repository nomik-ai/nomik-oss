import * as React from "react"
import { cn } from "../utils/cn"
import { AgentAvatar } from "./AgentAvatar"

/**
 * RoleCard — agent identity beyond avatar+name.
 *
 * Per reference-multi-agent-ux-2026 research: Role Cards are the 2026
 * convention for displaying agent capability + scope + permissions in
 * a multi-agent product (Hatchworks / Salesforce Agentforce convergent
 * pattern). They surface "what this agent does, what it can touch, who
 * it hands off to" so the operator can supervise without inferring.
 *
 * Used in:
 *  - workspace-web /agents right pane (always-visible for active task owner)
 *  - console-web /agents/:id detail page
 *  - console-web /members (per-human variant — single Avatar shape)
 */

export interface RoleCardAgent {
  id: string
  name: string
  /** Short role label, e.g. "engineer · full-stack". */
  role: string
  /** Avatar fill color (OKLCH / hex). */
  color?: string
  /** Optional override initials for the avatar. */
  initials?: string
}

export interface RoleCardProps extends React.HTMLAttributes<HTMLDivElement> {
  agent: RoleCardAgent
  /** Free-form scope description, e.g. "runtime-api · workspaces-api". */
  scope?: React.ReactNode
  /** Tool names rendered as mono chips. */
  tools?: string[]
  /** Permission summary, free-form. Render NOT-allowed actions in <strong> for emphasis. */
  permissions?: React.ReactNode
  /** Handoff routing, e.g. "→ Dana for review · → Nina for deploy". */
  handoff?: React.ReactNode
  /** Cost summary, e.g. "$0.018 this task · $4.20 mtd · cap $50/mo". */
  cost?: React.ReactNode
}

export const RoleCard = React.forwardRef<HTMLDivElement, RoleCardProps>(
  ({ agent, scope, tools, permissions, handoff, cost, className, ...props }, ref) => (
    <div
      ref={ref}
      className={cn("flex flex-col gap-2.5 text-sm", className)}
      {...props}
    >
      <div className="flex items-center gap-3">
        <AgentAvatar name={agent.name} initials={agent.initials} color={agent.color} size="lg" />
        <div className="min-w-0 flex-1">
          <div className="text-base font-bold tracking-tight text-foreground">{agent.name}</div>
          <div className="mt-0.5 text-xs text-muted-foreground">{agent.role}</div>
        </div>
      </div>

      <dl className="flex flex-col gap-2.5 text-xs">
        {scope && (
          <div className="grid grid-cols-[5rem_1fr] gap-2">
            <dt className="pt-0.5 text-label-xs font-bold uppercase tracking-wider text-muted-foreground/70">scope</dt>
            <dd className="text-muted-foreground">{scope}</dd>
          </div>
        )}
        {tools && tools.length > 0 && (
          <div className="grid grid-cols-[5rem_1fr] gap-2">
            <dt className="pt-0.5 text-label-xs font-bold uppercase tracking-wider text-muted-foreground/70">tools</dt>
            <dd className="flex flex-wrap gap-1">
              {tools.map((t) => (
                <code key={t} className="inline-block rounded-sm bg-muted px-1.5 py-px font-mono text-code-xs text-foreground">
                  {t}
                </code>
              ))}
            </dd>
          </div>
        )}
        {permissions && (
          <div className="grid grid-cols-[5rem_1fr] gap-2">
            <dt className="pt-0.5 text-label-xs font-bold uppercase tracking-wider text-muted-foreground/70">perms</dt>
            <dd className="text-muted-foreground">{permissions}</dd>
          </div>
        )}
        {handoff && (
          <div className="grid grid-cols-[5rem_1fr] gap-2">
            <dt className="pt-0.5 text-label-xs font-bold uppercase tracking-wider text-muted-foreground/70">handoff</dt>
            <dd className="text-muted-foreground">{handoff}</dd>
          </div>
        )}
        {cost && (
          <div className="grid grid-cols-[5rem_1fr] gap-2">
            <dt className="pt-0.5 text-label-xs font-bold uppercase tracking-wider text-muted-foreground/70">cost</dt>
            <dd className="font-mono text-muted-foreground">{cost}</dd>
          </div>
        )}
      </dl>
    </div>
  ),
)
RoleCard.displayName = "RoleCard"
