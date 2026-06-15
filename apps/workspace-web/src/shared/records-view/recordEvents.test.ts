import { describe, it, expect } from 'vitest'
import { eventSummary } from './recordEvents'

describe('eventSummary', () => {
  it('names the record with the noun on created / updated', () => {
    expect(eventSummary({ kind: 'created' }, 'invoice')).toEqual({ kind: 'created', text: 'Created the invoice', isComment: false })
    expect(eventSummary({ kind: 'updated' }, 'ticket')).toEqual({ kind: 'updated', text: 'Updated the ticket', isComment: false })
  })
  it('carries a comment body and flags it; status shows the transition', () => {
    expect(eventSummary({ kind: 'comment', payload: { body: 'hi' } }, 'contact')).toEqual({ kind: 'comment', text: 'hi', isComment: true })
    expect(eventSummary({ kind: 'status', payload: { to: 'paid' } }, 'invoice').text).toBe('Status → paid')
  })
  it('summarizes connector_sync / agent_action, and falls back to the kind', () => {
    expect(eventSummary({ kind: 'connector_sync', payload: { connector: 'Stripe' } }, 'invoice').text).toBe('Synced from Stripe')
    expect(eventSummary({ kind: 'agent_action', payload: { summary: 'Drafted' } }, 'invoice').text).toBe('Drafted')
    expect(eventSummary({ kind: 'weird' }, 'contact').text).toBe('weird')
  })
})
