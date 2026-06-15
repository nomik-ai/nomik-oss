// Read view for a knowledge article: rendered markdown body + metadata + the
// human actions (Edit · Propose to canon · Retire). Propose opens a rationale
// dialog; Retire confirms first (soft-delete, irreversible from the UI).

import { useState } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Badge,
  Button,
  Card,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Icon,
  Tag,
  Textarea,
  TooltipHint,
  cn,
} from '@nomik/ui'
import { ArrowLeft, Bot, Pencil, ShieldCheck, Trash2 } from 'lucide-react'
import { MarkdownPreview } from '@/features/workspace/components/MarkdownPreview'
import { useProposePromotion, useRetireKnowledge } from '../hooks/useKnowledge'
import { useAgentLabel } from '../hooks/useAgentLabel'
import { PROMOTABLE_TYPES, type KnowledgeItem } from '../api/types'
import { SCOPE_LABEL, TONE_ICON_CLASS, TYPE_META, formatRelative } from '../lib/knowledgeMeta'

function ProposeDialog({
  workspaceId, item, open, onOpenChange,
}: {
  workspaceId: string
  item: KnowledgeItem
  open: boolean
  onOpenChange: (v: boolean) => void
}) {
  const [rationale, setRationale] = useState('')
  const propose = useProposePromotion(workspaceId)
  const submit = () => {
    if (!rationale.trim()) { toast.error('A rationale is required'); return }
    propose.mutate(
      { learningId: item.id, rationale: rationale.trim() },
      {
        onSuccess: () => {
          toast.success('Proposed for canon — an owner will review it')
          setRationale('')
          onOpenChange(false)
        },
        onError: (e) => toast.error(e instanceof Error ? e.message : 'Could not propose'),
      },
    )
  }
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Propose to canon</DialogTitle>
          <DialogDescription>
            Promotion turns this {TYPE_META[item.type].label.toLowerCase()} into a verified
            <strong> Standard</strong> the whole fleet treats as authoritative. Tell the reviewer why.
          </DialogDescription>
        </DialogHeader>
        <Textarea
          value={rationale}
          onChange={(e) => setRationale(e.target.value)}
          placeholder="Why should this be canon? What does it lock in?"
          className="min-h-[120px]"
          autoFocus
        />
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={propose.isPending}>Cancel</Button>
          <Button onClick={submit} disabled={propose.isPending || !rationale.trim()}>Propose</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export function KnowledgeArticle({
  workspaceId, item, onEdit,
}: {
  workspaceId: string
  item: KnowledgeItem
  onEdit: () => void
}) {
  const navigate = useNavigate()
  const meta = TYPE_META[item.type]
  const agentName = useAgentLabel()(item.agentId)
  const retire = useRetireKnowledge(workspaceId)
  const [proposeOpen, setProposeOpen] = useState(false)
  const [confirmRetire, setConfirmRetire] = useState(false)

  const canPropose = item.status === 'active' && PROMOTABLE_TYPES.includes(item.type)
  const retired = item.status === 'retired'

  const onRetire = () => {
    retire.mutate(item.id, {
      onSuccess: () => {
        toast.success('Article retired')
        navigate(`/workspaces/${workspaceId}/knowledge`)
      },
      onError: (e) => toast.error(e instanceof Error ? e.message : 'Could not retire'),
    })
  }

  return (
    <div className="space-y-5">
      <Button
        variant="ghost"
        size="sm"
        className="gap-1.5 -ml-2 text-muted-foreground"
        onClick={() => navigate(`/workspaces/${workspaceId}/knowledge`)}
      >
        <Icon icon={ArrowLeft} />
        Knowledge
      </Button>

      <div className="flex items-start justify-between gap-4">
        <div className="flex items-start gap-3">
          <span className={cn('mt-0.5 shrink-0 rounded-md p-2', TONE_ICON_CLASS[meta.tone])}>
            <Icon icon={meta.icon} size="md" />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-2xl font-semibold leading-tight tracking-tight">
                {item.title?.trim() || 'Untitled'}
              </h1>
              {retired && <Badge variant="secondary" size="sm">Retired</Badge>}
              {item.supersededBy && (
                <Badge variant="outline" size="sm" className="border-warning/40 text-warning" aria-label="Superseded by a newer entry">
                  Superseded
                </Badge>
              )}
            </div>
            <div className="mt-1.5 flex flex-wrap items-center gap-2 text-label-xs text-muted-foreground">
              <Tag tone={meta.tone}>{meta.label}</Tag>
              {item.type === 'skill' && item.skillVersion != null && (
                <TooltipHint label="Skill catalog version">
                  <Badge variant="outline" size="xs" className="border-brand/40 text-brand" aria-label="Skill catalog version">
                    v{item.skillVersion}
                  </Badge>
                </TooltipHint>
              )}
              {agentName && (
                <span className="inline-flex items-center gap-1 text-signature" title={`Authored by agent ${agentName}`}>
                  <Icon icon={Bot} size="sm" />
                  {agentName}
                </span>
              )}
              <span>{SCOPE_LABEL[item.scope]} scope</span>
              <span aria-hidden>·</span>
              <span>Added {formatRelative(item.createdAt)}</span>
              <span aria-hidden>·</span>
              {item.trust != null && (
                <TooltipHint label={item.provenance === 'human_reviewed' ? 'S7 reliability · human-reviewed' : 'S7 reliability · self-reported'}>
                  <span className={cn('inline-flex items-center gap-0.5', item.trust < 0.7 && 'text-warning')}>
                    {item.provenance === 'human_reviewed' && <Icon icon={ShieldCheck} size="sm" />}
                    {Math.round(item.trust * 100)}% reliable
                  </span>
                </TooltipHint>
              )}
              {item.tags.map((t) => <Tag key={t} tone="neutral" mono>{t}</Tag>)}
            </div>
          </div>
        </div>
      </div>

      {!retired && (
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" className="gap-1.5" onClick={onEdit}>
            <Icon icon={Pencil} />
            Edit
          </Button>
          {canPropose && (
            <Button variant="signature-ghost" size="sm" className="gap-1.5" onClick={() => setProposeOpen(true)}>
              <Icon icon={ShieldCheck} />
              Propose to canon
            </Button>
          )}
          <Button
            variant="ghost"
            size="sm"
            className="gap-1.5 text-destructive hover:text-destructive"
            onClick={() => setConfirmRetire(true)}
          >
            <Icon icon={Trash2} />
            Retire
          </Button>
        </div>
      )}

      <Card padding="none" className="rounded-lg border-border shadow-none">
        <MarkdownPreview source={item.body} />
      </Card>

      <ProposeDialog workspaceId={workspaceId} item={item} open={proposeOpen} onOpenChange={setProposeOpen} />

      <AlertDialog open={confirmRetire} onOpenChange={setConfirmRetire}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Retire this article?</AlertDialogTitle>
            <AlertDialogDescription>
              It will stop appearing in browse and search, and agents will no longer recall it.
              This is a soft-delete — the record is kept for audit but can’t be un-retired from the UI.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={retire.isPending}>Keep it</AlertDialogCancel>
            <AlertDialogAction
              onClick={onRetire}
              disabled={retire.isPending}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              Retire
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
