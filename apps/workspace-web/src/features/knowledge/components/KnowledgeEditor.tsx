// Author (create) or edit a knowledge article. On create the author picks
// type + scope; on edit those are immutable (promotion is the only path to
// type='standard', scope is a security decision) so they render read-only and
// the API would 422 a change anyway.

import { useState } from 'react'
import { toast } from 'sonner'
import { Button, Callout, Field, Icon, Input, Label, SimpleSelect, Tag, Textarea, cn } from '@nomik/ui'
import { Save, X } from 'lucide-react'
import { useCreateKnowledge, useUpdateKnowledge } from '../hooks/useKnowledge'
import {
  WRITABLE_TYPES,
  type KnowledgeItem,
  type KnowledgeScope,
  type KnowledgeType,
} from '../api/types'
import { SCOPE_LABEL, TYPE_META } from '../lib/knowledgeMeta'

// Humans author at workspace or fleet scope; `agent` scope is per-agent working
// memory, written by the runtime, not a human authoring choice.
const AUTHOR_SCOPES: KnowledgeScope[] = ['workspace', 'fleet']

function parseTags(raw: string): string[] {
  return Array.from(
    new Set(
      raw
        .split(/[,\n]/)
        .map((t) => t.trim().slice(0, 64))
        .filter(Boolean),
    ),
  ).slice(0, 20)
}

interface Props {
  workspaceId: string
  mode: 'create' | 'edit'
  item?: KnowledgeItem
  onSaved: (item: KnowledgeItem) => void
  onCancel: () => void
}

export function KnowledgeEditor({ workspaceId, mode, item, onSaved, onCancel }: Props) {
  const [type, setType] = useState<KnowledgeType>(item?.type ?? 'skill')
  const [scope, setScope] = useState<KnowledgeScope>(item?.scope ?? 'workspace')
  const [title, setTitle] = useState(item?.title ?? '')
  const [body, setBody] = useState(item?.body ?? '')
  const [tags, setTags] = useState((item?.tags ?? []).join(', '))

  const create = useCreateKnowledge(workspaceId)
  const update = useUpdateKnowledge(workspaceId, item?.id ?? '')
  const saving = create.isPending || update.isPending

  const bodyValid = body.trim().length > 0

  const onSubmit = () => {
    if (!bodyValid) {
      toast.error('Body is required')
      return
    }
    const parsedTags = parseTags(tags)
    if (mode === 'create') {
      create.mutate(
        { type, scope, title: title.trim() || null, body: body.trim(), tags: parsedTags },
        {
          onSuccess: (saved) => { toast.success('Article created'); onSaved(saved) },
          onError: (e) => toast.error(e instanceof Error ? e.message : 'Could not create article'),
        },
      )
    } else {
      update.mutate(
        { title: title.trim() || null, body: body.trim(), tags: parsedTags },
        {
          onSuccess: (saved) => { toast.success('Saved'); onSaved(saved) },
          onError: (e) => toast.error(e instanceof Error ? e.message : 'Could not save'),
        },
      )
    }
  }

  return (
    <div className="space-y-5">
      {mode === 'create' ? (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field>
            <Label htmlFor="k-type">Type</Label>
            <SimpleSelect
              id="k-type"
              value={type}
              onValueChange={(v) => setType(v as KnowledgeType)}
              options={WRITABLE_TYPES.map((t) => ({ value: t, label: TYPE_META[t].label }))}
            />
            <p className="text-label-xs text-muted-foreground">{TYPE_META[type].blurb}</p>
          </Field>
          <Field>
            <Label htmlFor="k-scope">Scope</Label>
            <SimpleSelect
              id="k-scope"
              value={scope}
              onValueChange={(v) => setScope(v as KnowledgeScope)}
              options={AUTHOR_SCOPES.map((s) => ({ value: s, label: SCOPE_LABEL[s] }))}
            />
            <p className="text-label-xs text-muted-foreground">
              {scope === 'fleet' ? 'Visible to every agent across the fleet.' : 'Scoped to this workspace.'}
            </p>
          </Field>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <Tag tone={TYPE_META[type].tone}>{TYPE_META[type].label}</Tag>
          <span className="text-label-xs text-muted-foreground">{SCOPE_LABEL[scope]} scope</span>
          <span className="text-label-xs text-muted-foreground/70">· type &amp; scope are immutable</span>
        </div>
      )}

      <Field>
        <Label htmlFor="k-title">Title</Label>
        <Input
          id="k-title"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="A short, findable name"
          maxLength={200}
        />
      </Field>

      <Field>
        <Label htmlFor="k-body">Body</Label>
        <Textarea
          id="k-body"
          value={body}
          onChange={(e) => setBody(e.target.value)}
          placeholder="Markdown supported. Write it the way you'd explain it to a new teammate."
          className={cn('min-h-[280px] font-mono text-[0.85rem]', !bodyValid && body.length > 0 && 'border-destructive')}
        />
        <p className="text-label-xs text-muted-foreground">Markdown supported — headings, lists, code, tables.</p>
      </Field>

      <Field>
        <Label htmlFor="k-tags">Tags</Label>
        <Input
          id="k-tags"
          value={tags}
          onChange={(e) => setTags(e.target.value)}
          placeholder="comma, separated, tags"
        />
      </Field>

      {mode === 'edit' && (
        <Callout variant="info" size="sm">
          To turn this into a verified <strong>Standard</strong>, save your edits then use
          “Propose to canon” — an owner reviews and promotes it.
        </Callout>
      )}

      <div className="flex items-center gap-2">
        <Button onClick={onSubmit} disabled={saving || !bodyValid} className="gap-1.5">
          <Icon icon={Save} />
          {mode === 'create' ? 'Create article' : 'Save changes'}
        </Button>
        <Button variant="ghost" onClick={onCancel} disabled={saving} className="gap-1.5">
          <Icon icon={X} />
          Cancel
        </Button>
      </div>
    </div>
  )
}
