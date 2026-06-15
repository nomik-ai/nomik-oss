import { describe, it, expect } from 'vitest'
import { TICKET_FIELDS, ticketTypeDefinition } from './supportView'

describe('ticketTypeDefinition', () => {
  it('registers the ticket type with its field schema', () => {
    const def = ticketTypeDefinition()
    expect(def.key).toBe('ticket')
    expect(def.label).toBe('Ticket')
    expect(def.fields).toBe(TICKET_FIELDS)
  })
  it('promotes subject / requester / status / priority to the list path (sortable|filterable)', () => {
    const promoted = TICKET_FIELDS.filter((f) => f.sortable || f.filterable).map((f) => f.key)
    expect(promoted).toEqual(['subject', 'requester', 'status', 'priority'])
  })
})
