import { describe, it, expect } from 'vitest'
import { readingLabel } from './readingLabel'

describe('readingLabel', () => {
  it('returns empty string when nobody is deciding', () => {
    expect(readingLabel([])).toBe('')
  })

  it('names a single decider', () => {
    expect(readingLabel(['Nomik'])).toBe('Nomik is reading…')
  })

  it('joins two deciders with "and"', () => {
    expect(readingLabel(['Nomik', 'Atlas'])).toBe('Nomik and Atlas are reading…')
  })

  it('summarizes three or more as two names + an "N others" tail', () => {
    expect(readingLabel(['Nomik', 'Atlas', 'Iris', 'Vale'])).toBe('Nomik, Atlas and 2 others are reading…')
  })
})
