import { describe, it, expect } from 'vitest'
import { parseCsv } from './csv'

describe('parseCsv', () => {
  it('parses a simple table', () => {
    expect(parseCsv('a,b\n1,2\n3,4')).toEqual({ headers: ['a', 'b'], rows: [['1', '2'], ['3', '4']] })
  })
  it('honours quoted commas and escaped quotes', () => {
    expect(parseCsv('name,note\n"Smith, Jr","she said ""hi"""'))
      .toEqual({ headers: ['name', 'note'], rows: [['Smith, Jr', 'she said "hi"']] })
  })
  it('keeps newlines inside quoted fields', () => {
    expect(parseCsv('a,b\n"line1\nline2",x')).toEqual({ headers: ['a', 'b'], rows: [['line1\nline2', 'x']] })
  })
  it('tolerates CRLF and a trailing blank line', () => {
    expect(parseCsv('a,b\r\n1,2\r\n\r\n')).toEqual({ headers: ['a', 'b'], rows: [['1', '2']] })
  })
  it('returns empty for empty text', () => {
    expect(parseCsv('')).toEqual({ headers: [], rows: [] })
    expect(parseCsv('\n\n')).toEqual({ headers: [], rows: [] })
  })
  it('preserves short rows (fewer cells than the header)', () => {
    expect(parseCsv('a,b,c\n1,2').rows).toEqual([['1', '2']])
  })
})
