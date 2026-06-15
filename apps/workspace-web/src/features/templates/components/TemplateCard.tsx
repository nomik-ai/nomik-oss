import { Badge, Card, CardContent, CardDescription, CardHeader, CardTitle, cn, Icon } from '@nomik/ui'
import { Bot, Sparkles } from 'lucide-react'
import type { FleetTemplate } from '../types'

interface TemplateCardProps {
  template: FleetTemplate
  selected?: boolean
  onSelect?: (template: FleetTemplate) => void
}

export function TemplateCard({ template, selected, onSelect }: TemplateCardProps) {
  const disabled = !template.available
  const count = template.spec.agents.length

  return (
    <Card
      role={onSelect ? 'button' : undefined}
      tabIndex={onSelect && !disabled ? 0 : undefined}
      aria-disabled={disabled}
      aria-pressed={onSelect ? !!selected : undefined}
      onClick={() => !disabled && onSelect?.(template)}
      onKeyDown={(e) => {
        if (!disabled && onSelect && (e.key === 'Enter' || e.key === ' ')) {
          e.preventDefault()
          onSelect(template)
        }
      }}
      className={cn(
        'transition-colors',
        onSelect && !disabled && 'cursor-pointer hover:border-signature/60',
        selected && 'border-signature ring-1 ring-signature',
        disabled && 'opacity-60',
      )}
    >
      <CardHeader>
        <div className="flex items-center justify-between gap-2">
          <CardTitle className="flex items-center gap-2 text-lg">
            {template.id === 'blank' ? <Icon icon={Sparkles} size="md" /> : <Icon icon={Bot} size="md" />}
            {template.name}
          </CardTitle>
          {template.available ? (
            count > 0 ? (
              <Badge variant="secondary">{count} agents</Badge>
            ) : (
              <Badge variant="outline">Empty</Badge>
            )
          ) : (
            <Badge variant="outline">Coming soon</Badge>
          )}
        </div>
        <CardDescription>{template.tagline}</CardDescription>
      </CardHeader>
      {selected && (
        <CardContent>
          <p className="text-sm text-muted-foreground">{template.spec.summary}</p>
        </CardContent>
      )}
    </Card>
  )
}
