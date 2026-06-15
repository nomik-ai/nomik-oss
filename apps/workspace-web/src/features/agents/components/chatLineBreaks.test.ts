import { describe, it, expect } from 'vitest'
import { compiler } from 'markdown-to-jsx'
import { renderToStaticMarkup } from 'react-dom/server'
import { applyChatLineBreaks } from './chatLineBreaks'

// Render exactly as ChatMarkdown does, but through the transform — proving the
// end-to-end result, not just the string rewrite. Mirrors ChatMarkdown's options.
const MD_OPTS = { forceBlock: true, disableParsingRawHTML: true } as const
const render = (md: string) =>
  renderToStaticMarkup(compiler(applyChatLineBreaks(md), MD_OPTS))
// Count rendered <br> (react-dom emits self-closing <br/>).
const brCount = (html: string) => (html.match(/<br/g) ?? []).length

describe('applyChatLineBreaks — transform', () => {
  it('turns soft newlines between prose lines into hard breaks', () => {
    expect(applyChatLineBreaks('alpha\nbeta\ngamma')).toBe('alpha  \nbeta  \ngamma')
  })

  it('reproduces + fixes the real "Pending actions" widget body', () => {
    const body =
      '🔗 **Connect GitHub** — click to authorize\n' +
      '👤 **Hire Fullstack Dev** — pending your OK\n' +
      '👤 **Hire Backend/Infra Dev** — pending your OK'
    const out = applyChatLineBreaks(body)
    // First two lines get a hard break; the last does not.
    expect(out.split('\n')).toEqual([
      '🔗 **Connect GitHub** — click to authorize  ',
      '👤 **Hire Fullstack Dev** — pending your OK  ',
      '👤 **Hire Backend/Infra Dev** — pending your OK',
    ])
  })

  it('leaves single-line input untouched', () => {
    expect(applyChatLineBreaks('just one line')).toBe('just one line')
  })

  it('preserves blank-line paragraph breaks (no break before a blank line)', () => {
    expect(applyChatLineBreaks('para one\n\npara two')).toBe('para one\n\npara two')
  })

  it('does not double-break a line that is already a hard break', () => {
    expect(applyChatLineBreaks('alpha  \nbeta')).toBe('alpha  \nbeta')
    expect(applyChatLineBreaks('alpha\\\nbeta')).toBe('alpha\\\nbeta')
  })

  it('never touches markdown list items', () => {
    expect(applyChatLineBreaks('- one\n- two\n- three')).toBe('- one\n- two\n- three')
    expect(applyChatLineBreaks('1. one\n2. two')).toBe('1. one\n2. two')
  })

  it('never touches blockquotes, headings, or thematic rules', () => {
    expect(applyChatLineBreaks('> quoted\n> more')).toBe('> quoted\n> more')
    expect(applyChatLineBreaks('# Heading\ntext')).toBe('# Heading\ntext')
    expect(applyChatLineBreaks('above\n---\nbelow')).toBe('above\n---\nbelow')
  })

  it('does not break a prose line that a following list/heading is meant to interrupt', () => {
    expect(applyChatLineBreaks('Here are the steps:\n- one\n- two')).toBe(
      'Here are the steps:\n- one\n- two',
    )
  })

  it('never injects breaks inside a fenced code block', () => {
    const src = 'before\n```\nconst a = 1\nconst b = 2\n```\nafter'
    // The two prose lines outside the fence are last-before/after a fence delimiter
    // (which counts as structural-ish via blank handling) — the code interior is verbatim.
    const out = applyChatLineBreaks(src)
    expect(out).toContain('```\nconst a = 1\nconst b = 2\n```')
  })

  it('leaves leading-pipe table rows intact', () => {
    const table = '| Name | Role |\n| --- | --- |\n| Ada | Dev |'
    expect(applyChatLineBreaks(table)).toBe(table)
  })

  it('leaves a no-leading-pipe table header above its delimiter row intact', () => {
    expect(applyChatLineBreaks('Name | Role\n--- | ---')).toBe('Name | Role\n--- | ---')
  })
})

describe('applyChatLineBreaks — rendered through markdown-to-jsx', () => {
  it('renders soft newlines as <br> (the bug is fixed end-to-end)', () => {
    const html = render('🔗 a\n👤 b\n👤 c')
    expect(brCount(html)).toBe(2)
  })

  it('renders a markdown list as <ul><li> with no spurious <br>', () => {
    const html = render('- one\n- two\n- three')
    expect(html).toContain('<li>')
    expect(brCount(html)).toBe(0)
  })

  it('keeps fenced code as <pre><code> with its interior newlines preserved', () => {
    const html = render('```\nline1\nline2\n```')
    expect(html).toContain('<pre>')
    expect(html).toContain('line1\nline2')
    expect(brCount(html)).toBe(0)
  })

  it('keeps a leading-pipe table as a <table> with no spurious <br>', () => {
    const html = render('| Name | Role |\n| --- | --- |\n| Ada | Dev |')
    expect(html).toContain('<table')
    expect(brCount(html)).toBe(0)
  })

  it('does not alter a plain single-line message', () => {
    expect(render('hello world')).toBe('<p>hello world</p>')
  })
})
