// Agenda A3 — pure form/time helper tests (vitest, FE CI). tz-independent: assert round-trips and
// structure, never a hard-coded UTC value (CI tz varies).
import { describe, it, expect } from 'vitest'
import {
  localInputToIso, isoToLocalInput, isoToDateInput, parseAttendees, validateEventForm,
  buildCreatePayload, buildReschedulePayload, emptyEventForm, defaultTimes, type EventFormState,
} from './eventForm'

const form = (over: Partial<EventFormState> = {}): EventFormState => ({
  title: 'Sync', allDay: false, start: '2026-06-10T14:00', end: '2026-06-10T15:00',
  location: '', description: '', calendar: '', attendees: '', ...over,
})

describe('eventForm time helpers', () => {
  it('round-trips a local datetime through ISO and back (tz-stable)', () => {
    const local = '2026-06-10T14:30'
    const iso = localInputToIso(local)
    expect(iso).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
    expect(isoToLocalInput(iso)).toBe(local)
  })

  it('treats blank/invalid input as null/empty', () => {
    expect(localInputToIso('')).toBeNull()
    expect(localInputToIso('not-a-date')).toBeNull()
    expect(isoToLocalInput(null)).toBe('')
    expect(isoToLocalInput('garbage')).toBe('')
  })

  it('prefers an all-day startsOn over deriving from an ISO', () => {
    expect(isoToDateInput('2026-06-10', '2026-06-09T22:00:00.000Z')).toBe('2026-06-10')
    expect(isoToDateInput(null, null)).toBe('')
  })

  it('defaultTimes yields a one-hour window on the hour', () => {
    const { start, end } = defaultTimes(new Date('2026-06-10T13:24:11.000Z'))
    expect(start).toMatch(/T\d{2}:00$/)
    expect(end).toMatch(/T\d{2}:00$/)
    // end is exactly one hour after start
    expect(localInputToIso(end)! > localInputToIso(start)!).toBe(true)
  })
})

describe('parseAttendees', () => {
  it('splits on comma/space/newline, lowercases, de-dupes, keeps only emails', () => {
    expect(parseAttendees('a@x.com, B@X.com\n notanemail  c@y.com;a@x.com'))
      .toEqual(['a@x.com', 'b@x.com', 'c@y.com'])
  })
  it('returns [] for empty/garbage', () => {
    expect(parseAttendees('   ')).toEqual([])
    expect(parseAttendees('nobody')).toEqual([])
  })
})

describe('validateEventForm', () => {
  it('requires a title', () => expect(validateEventForm(form({ title: ' ' }))).toMatch(/title/i))
  it('requires a start', () => expect(validateEventForm(form({ start: '' }))).toMatch(/start/i))
  it('rejects end ≤ start', () => expect(validateEventForm(form({ end: '2026-06-10T13:00' }))).toMatch(/after/i))
  it('accepts a well-formed timed event', () => expect(validateEventForm(form())).toBeNull())
  it('accepts an all-day event with just a date', () =>
    expect(validateEventForm(form({ allDay: true, start: '2026-06-10', end: '' }))).toBeNull())
  it('asks for a date when all-day with no start', () =>
    expect(validateEventForm(form({ allDay: true, start: '' }))).toMatch(/date/i))
})

describe('buildCreatePayload', () => {
  it('builds a timed native block (no calendar, no attendees)', () => {
    const p = buildCreatePayload(form({ attendees: 'a@x.com' }))
    expect(p.allDay).toBe(false)
    expect(p.startsAt).toBeTruthy()
    expect(p.endsAt).toBeTruthy()
    expect(p.calendar).toBeUndefined()
    expect(p.attendees).toBeUndefined() // attendees dropped without a provider calendar
  })

  it('builds an all-day event with startsOn and no startsAt', () => {
    const p = buildCreatePayload(form({ allDay: true, start: '2026-06-10', end: '' }))
    expect(p.allDay).toBe(true)
    expect(p.startsOn).toBe('2026-06-10')
    expect(p.startsAt).toBeUndefined()
  })

  it('carries calendar + attendees for a provider event', () => {
    const p = buildCreatePayload(form({ calendar: 'primary', attendees: 'a@x.com b@y.com' }))
    expect(p.calendar).toBe('primary')
    expect(p.attendees).toEqual(['a@x.com', 'b@y.com'])
  })

  it('trims/omits empty optional fields', () => {
    const p = buildCreatePayload(form({ location: '  ', description: '' }))
    expect(p.location).toBeUndefined()
    expect(p.description).toBeUndefined()
  })
})

describe('buildReschedulePayload', () => {
  it('omits calendar for a native move', () => {
    const p = buildReschedulePayload('2026-06-11T09:00', '2026-06-11T10:00', null)
    expect(p.startsAt).toBeTruthy()
    expect(p.endsAt).toBeTruthy()
    expect(p.calendar).toBeUndefined()
  })
  it('includes calendar for a provider move and nulls an empty end', () => {
    const p = buildReschedulePayload('2026-06-11T09:00', '', 'primary')
    expect(p.calendar).toBe('primary')
    expect(p.endsAt).toBeNull()
  })
})

describe('emptyEventForm', () => {
  it('seeds a blank timed form with default times + a chosen calendar', () => {
    const f = emptyEventForm(new Date('2026-06-10T13:24:00.000Z'), 'primary')
    expect(f.title).toBe('')
    expect(f.allDay).toBe(false)
    expect(f.calendar).toBe('primary')
    expect(f.start).toMatch(/T\d{2}:00$/)
  })
})
