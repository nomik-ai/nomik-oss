// One row in the browse list / search results. Accepts a normalized shape so it
// renders both list summaries (snippet from the server) and search hits (snippet
// derived from the full body), with an optional relevance score for search.

import { Badge, Card, Icon, Tag, TooltipHint, cn } from '@nomik/ui'
import { ArrowRight, Bot, ShieldCheck } from 'lucide-react'
import type { KnowledgeProvenance, KnowledgeScope, KnowledgeType } from '../api/types'
import { useAgentLabel } from '../hooks/useAgentLabel'
import { SCOPE_LABEL, TONE_ICON_CLASS, TYPE_META, formatRelative } from '../lib/knowledgeMeta'

export interface KnowledgeCardData {
  id: string
  type: KnowledgeType
  scope: KnowledgeScope
  agentId: string | null
  title: string | null
  snippet: string
  tags: string[]
  createdAt: string
  score?: number
  /** Skills only: catalog version (SKILL-FACTORY). Renders a `vN` badge. */
  skillVersion?: number | null
  /** S7 procedural trust (0–1, server-derived) + provenance chip. */
  trust?: number
  provenance?: KnowledgeProvenance
  /** S2 lineage — non-null when this row was superseded ("Replaced by …"). */
  supersededBy?: string | null
}

export function KnowledgeCard({ data, onOpen }: { data: KnowledgeCardData; onOpen: (id: string) => void }) {
  const meta = TYPE_META[data.type]
  const agentName = useAgentLabel()(data.agentId)
  const title = data.title?.trim() || data.snippet.slice(0, 64) || 'Untitled'
  return (
    <Card
      role="button"
      tabIndex={0}
      onClick={() => onOpen(data.id)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onOpen(data.id)
        }
      }}
      className={cn(
        'group cursor-pointer p-4 transition-colors hover:bg-accent/50',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
      )}
    >
      <div className="flex items-start gap-3">
        <span className={cn('mt-0.5 shrink-0 rounded-md p-1.5', TONE_ICON_CLASS[meta.tone])}>
          <Icon icon={meta.icon} size="sm" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h3 className="truncate text-sm font-semibold text-foreground">{title}</h3>
            {data.type === 'standard' && (
              <Badge variant="outline" size="xs" className="shrink-0 border-signature/40 text-signature">
                canon
              </Badge>
            )}
            {data.type === 'skill' && data.skillVersion != null && (
              <TooltipHint label="Skill catalog version">
                <Badge variant="outline" size="xs" className="shrink-0 border-brand/40 text-brand" aria-label="Skill catalog version">
                  v{data.skillVersion}
                </Badge>
              </TooltipHint>
            )}
            {data.supersededBy && (
              // frame 44 — supersede is navigable lineage, not a dead badge: click to open the
              // live replacement. stopPropagation so it doesn't also open this (superseded) entry.
              <button
                type="button"
                onClick={(e) => { e.stopPropagation(); onOpen(data.supersededBy!) }}
                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') e.stopPropagation() }}
                className="shrink-0 inline-flex items-center gap-0.5 rounded-full border border-warning/40 px-1.5 py-0.5 text-label-xs text-warning transition-colors hover:bg-warning-tint focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                aria-label="Superseded — open the current version"
                title="Superseded — open the current version"
              >
                superseded <Icon icon={ArrowRight} size="xs" />
              </button>
            )}
          </div>
          <p className="mt-1 line-clamp-2 text-xs text-muted-foreground">{data.snippet}</p>
          <div className="mt-2 flex flex-wrap items-center gap-1.5 text-label-xs text-muted-foreground">
            <Tag tone={meta.tone}>{meta.label}</Tag>
            {agentName && (
              <span className="inline-flex items-center gap-1 text-signature" title={`Authored by agent ${agentName}`}>
                <Icon icon={Bot} size="sm" />
                {agentName}
              </span>
            )}
            <span className="text-muted-foreground/70">{SCOPE_LABEL[data.scope]}</span>
            <span aria-hidden>·</span>
            <span>{formatRelative(data.createdAt)}</span>
            {data.trust != null && (
              <>
                <span aria-hidden>·</span>
                <TooltipHint label={data.provenance === 'human_reviewed' ? 'S7 reliability · human-reviewed' : 'S7 reliability · self-reported'}>
                  <span className={cn('inline-flex items-center gap-0.5', data.trust < 0.7 && 'text-warning')}>
                    {data.provenance === 'human_reviewed' && <Icon icon={ShieldCheck} size="sm" />}
                    {Math.round(data.trust * 100)}%
                  </span>
                </TooltipHint>
              </>
            )}
            {data.tags.slice(0, 3).map((t) => (
              <Tag key={t} tone="neutral" mono>{t}</Tag>
            ))}
            {data.tags.length > 3 && <span className="text-muted-foreground/60">+{data.tags.length - 3}</span>}
          </div>
        </div>
      </div>
    </Card>
  )
}
