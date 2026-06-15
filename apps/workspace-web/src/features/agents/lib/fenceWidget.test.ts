import { describe, it, expect } from 'vitest'
import { fenceWidgetDoc } from './fenceWidget'

// Convergence: the chat ```status / ```card fences now map onto widget blocks (card.status /
// card.summary) so the ONE engine renders them. Malformed/empty JSON returns null → code-block fallback.
describe('fenceWidgetDoc', () => {
  it('maps a ```status fence to a card.status block with derived tones', () => {
    const doc = fenceWidgetDoc('status', JSON.stringify({
      title: 'Crew',
      rows: [
        { agent: 'Atlas', role: 'CFO', state: 'working' },
        { agent: 'Dana', role: 'Eng', state: 'connecting' },
        { agent: 'Rey', state: 'offline' },
        { agent: 'Sol' },
      ],
    }))
    expect(doc?.blocks[0]).toMatchObject({ type: 'card.status', title: 'Crew' })
    const rows = (doc!.blocks[0] as unknown as { rows: Array<{ label: string; sublabel?: string; tone?: string }> }).rows
    expect(rows[0]).toMatchObject({ label: 'Atlas', sublabel: 'CFO', tone: 'success' }) // working → success
    expect(rows[1].tone).toBe('warning')  // connecting → warning
    expect(rows[2].tone).toBe('offline')  // offline
    expect(rows[3]).toMatchObject({ label: 'Sol', tone: 'neutral' }) // unknown/bare → neutral
  })

  it('maps a ```card fence to a card.summary block with fields', () => {
    const doc = fenceWidgetDoc('card', JSON.stringify({
      title: 'Invoice', body: 'Paid', fields: [{ label: 'Amount', value: '$10' }],
    }))
    expect(doc?.blocks[0]).toMatchObject({
      type: 'card.summary', title: 'Invoice', body: 'Paid', fields: [{ label: 'Amount', value: '$10' }],
    })
  })

  it('returns null for malformed JSON (→ caller falls back to a code block)', () => {
    expect(fenceWidgetDoc('status', '{not json')).toBeNull()
    expect(fenceWidgetDoc('card', 'nope')).toBeNull()
  })

  it('returns null for a status fence with no rows and a card fence with nothing', () => {
    expect(fenceWidgetDoc('status', JSON.stringify({ title: 'x' }))).toBeNull()
    expect(fenceWidgetDoc('card', JSON.stringify({}))).toBeNull()
  })

  it('returns null for an unknown lang', () => {
    expect(fenceWidgetDoc('mermaid', '{}')).toBeNull()
  })
})
