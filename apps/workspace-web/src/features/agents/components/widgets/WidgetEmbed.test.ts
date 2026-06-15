import { describe, it, expect } from 'vitest'
import { buildCanvasDoc } from './WidgetEmbed'

// buildCanvasDoc wraps an agent-authored canvas into a sealed srcdoc that runs the height beacon +
// carries the app theme, robust to BOTH shapes an agent may emit (a fragment, or a full document).
describe('buildCanvasDoc', () => {
  it('wraps a FRAGMENT in a standards-mode document with theme + beacon', () => {
    const out = buildCanvasDoc('<h3>hi</h3>', 'dark')
    expect(out.startsWith('<!DOCTYPE html>')).toBe(true)   // standards mode (srcdoc w/o doctype = quirks)
    expect(out).toContain('color-scheme:dark')               // app theme injected
    expect(out).toContain('<h3>hi</h3>')                     // agent content preserved
    expect(out).toContain('__nomikCanvas')                   // height beacon present
  })

  it('honours the light theme', () => {
    expect(buildCanvasDoc('<p>x</p>', 'light')).toContain('color-scheme:light')
  })

  it('injects the beacon NON-DESTRUCTIVELY into a full document (no double doctype / no quirks)', () => {
    const full = '<!DOCTYPE html><html><head><title>t</title></head><body><main>dash</main></body></html>'
    const out = buildCanvasDoc(full, 'dark')
    // exactly one doctype — we did NOT prepend before the agent's (which would force quirks mode)
    expect(out.match(/<!DOCTYPE/gi)?.length).toBe(1)
    expect(out.toLowerCase().indexOf('<!doctype')).toBe(0)   // agent's doctype stays first
    // beacon injected just before </body>, agent content intact
    expect(out).toContain('__nomikCanvas')
    expect(out.indexOf('__nomikCanvas')).toBeLessThan(out.indexOf('</body>'))
    expect(out).toContain('<main>dash</main>')
    expect(out).toContain('<title>t</title>')
  })

  it('falls back to appending the beacon when a full doc has no </body>', () => {
    const out = buildCanvasDoc('<html><body-less/></html>', 'dark')
    expect(out).toContain('__nomikCanvas')
    expect(out.indexOf('__nomikCanvas')).toBeGreaterThan(out.indexOf('body-less'))
  })

  it('the beacon DEDUPES — it only posts when the height changes (no resize chatter / feedback loop)', () => {
    const out = buildCanvasDoc('<div/>', 'dark')
    expect(out).toContain('h!==last')   // change-guard on the posted height
  })
})
