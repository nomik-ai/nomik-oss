import { useState, type KeyboardEvent } from 'react'
import { X } from 'lucide-react'
import { Badge, Icon, Input, cn } from '@nomik/ui'

// next-UX P4 (gap 3.5) — the agent skills[] editor. Skills are the machine-routing array
// (agents.skills TEXT[], GIN-indexed) the Workflow agent_task selector matches against — distinct
// from the free-text tags and the identityText prose. A chip input: type a skill + Enter/comma to
// add, click ✕ or Backspace-on-empty to remove. Deduped (case-insensitive), capped at `max`.
export function SkillsEditor({
  value,
  onChange,
  id,
  max = 64,
  placeholder = 'Add a skill — e.g. invoice-reconciliation, sql, code-review',
  disabled = false,
}: {
  value: string[]
  onChange: (next: string[]) => void
  id?: string
  max?: number
  placeholder?: string
  disabled?: boolean
}) {
  const [draft, setDraft] = useState('')
  const atMax = value.length >= max

  const add = (raw: string) => {
    const tokens = raw
      .split(',')
      .map((t) => t.trim().slice(0, 64))
      .filter(Boolean)
    if (tokens.length === 0) return
    const seen = new Set(value.map((s) => s.toLowerCase()))
    const next = [...value]
    for (const t of tokens) {
      if (next.length >= max) break
      if (seen.has(t.toLowerCase())) continue
      seen.add(t.toLowerCase())
      next.push(t)
    }
    if (next.length !== value.length) onChange(next)
    setDraft('')
  }

  const removeAt = (i: number) => onChange(value.filter((_, idx) => idx !== i))

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' || e.key === ',') {
      e.preventDefault()
      add(draft)
    } else if (e.key === 'Backspace' && draft === '' && value.length > 0) {
      removeAt(value.length - 1)
    }
  }

  return (
    <div className={cn('space-y-2', disabled && 'opacity-60')}>
      {value.length > 0 && (
        <ul className="flex flex-wrap gap-1.5" aria-label="Selected skills">
          {value.map((s, i) => (
            <li key={`${s}-${i}`}>
              <Badge className="inline-flex items-center gap-1 bg-muted text-muted-foreground">
                <span className="max-w-[14rem] truncate">{s}</span>
                {!disabled && (
                  <button
                    type="button"
                    onClick={() => removeAt(i)}
                    aria-label={`Remove skill ${s}`}
                    className="-mr-0.5 rounded-sm hover:text-foreground"
                  >
                    <Icon icon={X} className="size-3" />
                  </button>
                )}
              </Badge>
            </li>
          ))}
        </ul>
      )}
      <Input
        id={id}
        value={draft}
        disabled={disabled || atMax}
        placeholder={atMax ? `Maximum ${max} skills` : placeholder}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={onKeyDown}
        onBlur={() => draft.trim() && add(draft)}
        aria-label="Add a skill"
      />
    </div>
  )
}
