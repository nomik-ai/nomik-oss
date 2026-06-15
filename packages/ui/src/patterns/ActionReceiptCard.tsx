import * as React from "react"
import { cn } from "../utils/cn"
import { Avatar } from "./AgentAvatar"

/**
 * ActionReceiptCard — Activity Stream timeline primitive.
 *
 * Per reference-multi-agent-ux-2026 research: the Action Receipt is the
 * 2026-convergent attribution primitive. Each receipt carries
 * what / where / refs / timestamp / responsible agent / rollback —
 * Datadog-trace style. Replaces the linear chat bubble in /agents.
 *
 * The vertical connector line through the avatar column ties consecutive
 * receipts visually — borrow from incident-timeline patterns.
 *
 * Used in:
 *  - workspace-web /agents Activity Stream (the primary surface)
 *  - console-web /admin audit log (operator-visible action history)
 *  - any feature surfacing "what did the agents do"
 */

export type ActionReceiptActorType = "agent" | "human"

export interface ActionReceiptActor {
  id: string
  name: string
  /** Avatar fill color (OKLCH / hex). */
  color?: string
  /** Optional initials override. */
  initials?: string
  /** Short role tag — "engineer", "reviewer", "you". */
  role?: string
  /** Treat as orchestrator (Nomik) — name tinted with the agent's color. */
  isOrchestrator?: boolean
}

export interface ActionReceiptCardProps extends React.HTMLAttributes<HTMLElement> {
  /** ISO string or formatted display string. */
  time: string
  actor: ActionReceiptActor
  actorType?: ActionReceiptActorType
  /** The verb + summary, e.g. "opened PR #1284 — share `upgradeAuth` across 5 WS endpoints". */
  action: React.ReactNode
  /** Structured references (files, diff stats, spend). Rendered in mono on a single line. */
  refs?: React.ReactNode
  /** Inline artifact rendered below the receipt body (code diff, table, etc.). */
  artifact?: React.ReactNode
  /** Inline approval card or other interactive child below the body. */
  inline?: React.ReactNode
  /** Optional rollback hook — renders the rollback chip. */
  onRollback?: () => void
  /** Visually mute the receipt — used for typing/draft states. */
  muted?: boolean
}

export const ActionReceiptCard = React.forwardRef<HTMLElement, ActionReceiptCardProps>(
  ({ time, actor, actorType: _actorType, action, refs, artifact, inline, onRollback, muted, className, ...props }, ref) => {
    // actorType retained on the prop for back-compat but no longer branches the
    // avatar component — all avatars share the single rounded-square shape.
    return (
      <article
        ref={ref}
        className={cn(
          "grid grid-cols-[56px_36px_1fr] gap-2.5 border-b border-border py-3.5 last:border-b-0",
          muted && "opacity-60",
          className,
        )}
        {...props}
      >
        <time className="pt-2 text-right font-mono text-code-xs leading-relaxed text-muted-foreground">{time}</time>
        <div className="flex flex-col items-center pt-1.5">
          <Avatar name={actor.name} initials={actor.initials} color={actor.color} size="md" />
        </div>
        <div className="min-w-0">
          <header className="mb-1 flex items-baseline gap-2 text-sm">
            <span
              className={cn("font-bold text-foreground")}
              style={actor.isOrchestrator && actor.color ? { color: actor.color } : undefined}
            >
              {actor.name}
            </span>
            {actor.role && (
              <span className={cn(
                "rounded-sm bg-muted px-1.5 py-px text-label-xs font-bold uppercase tracking-wider text-muted-foreground",
                actor.isOrchestrator && "bg-signature-tint text-signature",
              )}>
                {actor.role}
              </span>
            )}
          </header>
          <div className="text-sm leading-snug text-foreground">{action}</div>
          {refs && (
            <div className="mt-1.5 flex flex-wrap items-baseline gap-x-3 gap-y-0.5 font-mono text-code-xs text-muted-foreground">
              {refs}
            </div>
          )}
          {artifact && <div className="mt-2.5">{artifact}</div>}
          {inline && <div className="mt-2.5">{inline}</div>}
          {onRollback && (
            <button
              type="button"
              onClick={onRollback}
              className="mt-2 inline-flex items-center gap-1 rounded-sm border border-border bg-background px-2 py-0.5 text-code-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              ↶ rollback
            </button>
          )}
        </div>
      </article>
    )
  },
)
ActionReceiptCard.displayName = "ActionReceiptCard"
