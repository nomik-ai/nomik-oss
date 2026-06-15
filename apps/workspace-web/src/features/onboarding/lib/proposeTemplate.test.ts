import { describe, it, expect } from 'vitest'
import { proposeTemplate, tokenize, draftGoalFromDescription } from './proposeTemplate'
import type { FleetTemplate } from '@/features/templates/types'

// The real system catalog, trimmed to what the proposer reads (name · tagline · summary · agents-len).
const POSTURE = { money: 'suggest', releases: 'suggest', outbound: 'suggest', code: 'suggest', data: 'suggest', routine: 'auto' } as const
const sq = (name: string, tagline: string, summary: string, agents = 5, available = true): FleetTemplate => ({
  id: name.toLowerCase(), kind: 'squad', name, tagline, available,
  spec: { summary, proposedAutonomy: { ...POSTURE }, agents: Array.from({ length: agents }, () => ({})) as never },
})

const CATALOG: FleetTemplate[] = [
  sq('Engineering', 'Ship product faster', 'A lean product team: a tech lead, a full-stack engineer, a designer, QA & release, a PM.'),
  sq('Growth', 'Grow the funnel', 'A marketing team: a growth lead, a content writer, an SEO specialist, a lifecycle/email marketer, an analyst.'),
  sq('Support', 'Keep customers happy', 'A customer team: a support lead owning triage, a support agent, customer success, a docs writer, a feedback analyst.'),
  sq('Operations', 'Run the back office', 'A back-office team: a chief of staff, a bookkeeper, an exec assistant, a legal & compliance helper, a business analyst.'),
  sq('Start blank', 'No seeded agents.', '', 0),
]

describe('tokenize', () => {
  it('lowercases, strips punctuation + stopwords + short noise', () => {
    expect([...tokenize('We need to build a mobile App!')]).toEqual(['build', 'mobile', 'app'])
  })
})

describe('proposeTemplate', () => {
  it('matches a software founder to Engineering (strong, with the rationale terms)', () => {
    const p = proposeTemplate('I’m building a SaaS app and need to ship features fast', CATALOG)!
    expect(p.template.name).toBe('Engineering')
    expect(p.confidence).toBe('strong')
    expect(p.matched).toEqual(expect.arrayContaining(['saas', 'app', 'ship']))
  })
  it('matches a marketer to Growth', () => {
    expect(proposeTemplate('I run email campaigns and SEO content for leads', CATALOG)!.template.name).toBe('Growth')
  })
  it('matches a support-heavy description to Support', () => {
    expect(proposeTemplate('we get tons of customer tickets and need helpdesk coverage', CATALOG)!.template.name).toBe('Support')
  })
  it('matches bookkeeping/admin to Operations', () => {
    expect(proposeTemplate('mostly invoices, bookkeeping and compliance paperwork', CATALOG)!.template.name).toBe('Operations')
  })
  it('returns null when nothing matches (caller keeps the grid + default)', () => {
    expect(proposeTemplate('asdfgh qwerty zxcvb', CATALOG)).toBeNull()
    expect(proposeTemplate('   ', CATALOG)).toBeNull()
  })
  it('never auto-proposes the blank template even on a corpus hit', () => {
    // "seeded" appears only in Start blank's tagline — a corpus hit there must not win.
    const p = proposeTemplate('seeded agents', CATALOG)
    expect(p?.template.name).not.toBe('Start blank')
  })
  it('falls back to corpus scoring for a template with no curated intent', () => {
    const custom = [sq('Legal', 'Contracts and litigation support', 'A contracts team.')]
    const p = proposeTemplate('we need help with contracts', custom)!
    expect(p.template.name).toBe('Legal')
    expect(p.confidence).toBe('weak') // matched the corpus, not a curated keyword
  })
})

describe('draftGoalFromDescription', () => {
  it('echoes the user’s words into a goal, trimming lead-ins + trailing punctuation', () => {
    expect(draftGoalFromDescription('I want to launch a podcast')).toBe('Help me launch a podcast.')
    expect(draftGoalFromDescription('ship the iOS app!')).toBe('Help me ship the ios app.')
    expect(draftGoalFromDescription('  ')).toBe('')
  })
})
