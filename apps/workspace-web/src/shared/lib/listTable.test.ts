import { describe, it, expect } from 'vitest'
import { nextSort, flattenPages } from './listTable'

describe('nextSort', () => {
  it('flips direction on the same field, resets to asc on a new field', () => {
    expect(nextSort({ field: 'name', dir: 'asc' }, 'name')).toEqual({ field: 'name', dir: 'desc' })
    expect(nextSort({ field: 'name', dir: 'desc' }, 'name')).toEqual({ field: 'name', dir: 'asc' })
    expect(nextSort({ field: 'name', dir: 'desc' }, 'amount')).toEqual({ field: 'amount', dir: 'asc' })
  })
})

describe('flattenPages', () => {
  it('concatenates page items in order; undefined → []', () => {
    expect(flattenPages([{ items: [1, 2] }, { items: [3] }])).toEqual([1, 2, 3])
    expect(flattenPages(undefined)).toEqual([])
    expect(flattenPages([{ items: [] }])).toEqual([])
  })
})
