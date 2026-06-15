import { Bot } from 'lucide-react'
import { useWatch, type Control } from 'react-hook-form'
import { Badge, Card, CardContent, CardHeader, CardTitle, Icon } from '@nomik/ui'
import type { AgentFormValues } from '../hooks/useAgentForm'

interface PersonaPreviewProps {
  control: Control<AgentFormValues>
}

const splitList = (s: string): string[] => s.split(',').map((x) => x.trim()).filter(Boolean)

// Compact card mirroring what the agent will look like in the list + chat
// roster. Subscribes to the form's control via useWatch so only this pane
// re-renders on each keystroke — the rest of AgentForm stays still.
//
// Identity-collapse Phase 4: previews identityText + tags (the post-collapse
// editable surface) instead of the retired structured fields.
export function PersonaPreview({ control }: PersonaPreviewProps) {
  const [name, description, type, priority, model, engine, identityText, tags] = useWatch({
    control,
    name: ['name', 'description', 'type', 'priority', 'model', 'engine', 'identityText', 'tags'],
  })

  const displayName = name.trim() || 'New agent'
  const tagline = description.trim() || 'Set a description so this agent reads as a teammate, not a blank slot.'
  const tagList = splitList(tags)
  const identityPreview = identityText.trim()

  return (
    <Card className="border-signature/30">
      <CardHeader>
        <div className="flex items-start gap-3">
          <div className="shrink-0 h-10 w-10 rounded-md bg-signature/15 grid place-items-center text-signature">
            <Icon icon={Bot} size="md" />
          </div>
          <div className="min-w-0">
            <CardTitle className="text-base truncate">{displayName}</CardTitle>
            <p className="text-xs text-muted-foreground mt-0.5 line-clamp-2">{tagline}</p>
          </div>
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant="outline">{type}</Badge>
          <Badge variant="secondary">{priority}</Badge>
          {engine && <Badge variant="outline" className="font-mono text-label-xs">{engine}</Badge>}
          {model && <Badge variant="secondary" className="font-mono text-label-xs">{model}</Badge>}
        </div>

        {tagList.length > 0 && (
          <div>
            <p className="text-code-xs uppercase tracking-wide text-muted-foreground mb-1">Tags</p>
            <p className="text-sm">{tagList.map((s) => `#${s}`).join(' ')}</p>
          </div>
        )}

        {identityPreview && (
          <div className="rounded-md border border-border bg-muted/30 p-3 text-sm">
            <p className="text-code-xs uppercase tracking-wide text-muted-foreground mb-1">Identity</p>
            <p className="whitespace-pre-wrap line-clamp-8">{identityPreview}</p>
          </div>
        )}
      </CardContent>
    </Card>
  )
}
