import { describe, it, expect } from 'vitest'
import type { BlockKitDoc } from '@nomik/widgets/types'
import { widgetWantsPanel } from './widgetSurface'

// widgetWantsPanel reads only doc.blocks[*].type + doc.display (it defers to the engine's pure
// resolveWidgetSurface), so a loose doc shape is enough to exercise the branching that decides
// the inline "Open in panel" affordance.
const doc = (types: string[], display?: 'inline' | 'panel' | 'full'): BlockKitDoc =>
  ({ blocks: types.map((type) => ({ type })), display, source: {} } as unknown as BlockKitDoc)

describe('widgetWantsPanel', () => {
  it('a panel-defaulting kind (chart/graph/embed) wants the panel', () => {
    expect(widgetWantsPanel(doc(['chart']))).toBe(true)
    expect(widgetWantsPanel(doc(['graph']))).toBe(true)
    expect(widgetWantsPanel(doc(['embed']))).toBe(true)
  })
  it('an explicit display:panel wins even for an inline kind', () => {
    expect(widgetWantsPanel(doc(['text'], 'panel'))).toBe(true)
  })
  it('a plain inline doc (text/table) stays inline', () => {
    expect(widgetWantsPanel(doc(['text']))).toBe(false)
    expect(widgetWantsPanel(doc(['table']))).toBe(false)
  })
  it('picks the first panel-defaulting block even when it is not first', () => {
    expect(widgetWantsPanel(doc(['text', 'chart']))).toBe(true)
  })
})
