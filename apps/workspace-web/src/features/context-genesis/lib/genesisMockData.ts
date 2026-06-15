// Context Genesis — shared demo data. Gabriel Klein's world (the wireframe's worked example), fed
// through the REAL pure derivations (buildWorlds/buildGraph/buildProfile) so the /__preview catalog
// AND the in-app playground (demo mode) render shipping output, not a parallel mock. Offline, no API.

import type {
  SweepEvent, SenderProfile, ProjectedView, ContextRow, ProjectedEdge,
  NeedsYouList, OverdueInvoice, SaasTool, ContextDeltaTick, ThreadIntent,
} from './types'

const sender = (p: Partial<SenderProfile> & Pick<SenderProfile, 'name' | 'email' | 'bucket' | 'role'>): SenderProfile => ({
  emails: [p.email], domain: p.email.split('@')[1] ?? 'x.com', inbound: 3, outbound: 1, replied: false, bulk: false,
  firstSeen: 0, lastSeen: 0, sensitivity: 'normal', human: p.role === 'person', noise: false, priority: 5, ...p,
})

export const MOCK_SENDERS: SenderProfile[] = [
  sender({ name: 'Monika Klein', email: 'monika@home.fr', bucket: 'personal', role: 'person', replied: true, priority: 9 }),
  sender({ name: 'École du Nord', email: 'admin@ecoledunord.fr', bucket: 'personal', role: 'organization', priority: 6 }),
  sender({ name: 'Dr Aboobakar', email: 'cabinet@ccare.mu', bucket: 'personal', role: 'organization', sensitivity: 'sensitive', priority: 7 }),
  sender({ name: 'BoursoBank', email: 'noreply@boursobank.com', bucket: 'personal', role: 'organization', sensitivity: 'financial', priority: 4 }),
  sender({ name: 'Nomik', email: 'casey@example.com', bucket: 'business', role: 'person', replied: true, priority: 10 }),
  sender({ name: 'Mako Innovations', email: 'ap@mako.co', bucket: 'business', role: 'organization', sensitivity: 'financial', replied: true, priority: 9 }),
  sender({ name: 'Stripe', email: 'receipts@stripe.com', bucket: 'business', role: 'organization', sensitivity: 'financial', priority: 5 }),
  sender({ name: 'Kima Ventures', email: 'alexis@kimaventures.com', bucket: 'business', role: 'person', replied: true, priority: 8 }),
  sender({ name: 'Webflow', email: 'billing@webflow.com', bucket: 'business', role: 'bulk', bulk: true, priority: 2 }),
]

export const MOCK_EVENTS: SweepEvent[] = [
  { type: 'shape', ms: 1200, email: 'jordan@example.com', messages: 91280, threads: 67312 },
  { type: 'snapshot', ms: 2500, fetched: 9, totalSenders: 2140, senders: MOCK_SENDERS, myName: 'Gabriel Klein', ttfr: 2500 },
  { type: 'bodies', ms: 6000, done: 30, total: 30 },
  { type: 'done', ms: 8000, fetched: 9, totalSenders: 2140, senders: MOCK_SENDERS, bodiesRead: 30 },
]

function ctx(id: string, kind: ContextRow['kind'], label: string, sens: ContextRow['sensitivityDefault'] = 'normal'): ContextRow {
  return { id, kind, label, ownerPrincipalId: 'owner', status: 'active', sensitivityDefault: sens, confidence: 0.9, workspaceRef: null, mergedInto: null, discovery: {}, validFrom: '', validTo: null, createdAt: '', updatedAt: '' }
}
export const MOCK_CONTEXTS: ContextRow[] = [
  ctx('ctx-personal', 'personal', 'Personal', 'personal'),
  ctx('ctx-nomik', 'venture', 'Nomik'),
  ctx('ctx-mako', 'client', 'Mako'),
]

const e = (id: string, subject: string, predicate: string, rest: Partial<ProjectedEdge> = {}): ProjectedEdge => ({ id, subject, predicate, object: null, value: null, ...rest })
export const MOCK_VIEW: ProjectedView = {
  scope: { principalId: 'owner', principalType: 'human', contexts: ['ctx-personal', 'ctx-nomik', 'ctx-mako'], topicRecordId: null, depth: 'facts', sensitivityCeiling: 'sensitive', temporal: 'current', ownerPrincipalId: 'owner', excludeOwnerOnly: false },
  contexts: ['ctx-personal', 'ctx-nomik', 'ctx-mako'],
  counts: { entities: 4, edges: 8, knowledge: 0 },
  entities: [
    { recordId: 'monika', objectType: 'person', contexts: ['ctx-personal'] },
    { recordId: 'nomik', objectType: 'organization', contexts: ['ctx-nomik'] },
    { recordId: 'mako', objectType: 'organization', contexts: ['ctx-mako'] },
    { recordId: 'kima', objectType: 'organization', contexts: ['ctx-nomik'] },
  ],
  edges: [
    e('l-monika', 'monika', 'name', { value: 'Monika Klein' }),
    e('l-nomik', 'nomik', 'company_name', { value: 'Nomik' }),
    e('l-mako', 'mako', 'company_name', { value: 'Mako Innovations' }),
    e('l-kima', 'kima', 'company_name', { value: 'Kima Ventures' }),
    e('r-spouse', 'monika', 'spouse', { object: 'nomik', trust: 'verified', confidence: 0.95 }),
    e('r-client', 'mako', 'client of', { object: 'nomik', trust: 'verified', confidence: 0.92 }),
    e('r-vc', 'kima', 'backed by', { object: 'nomik', trust: 'known', confidence: 0.8 }),
    e('p-home', 'monika', 'home', { value: 'Grand Baie, Mauritius', confidence: 0.7 }),
    e('p-role', 'nomik', 'role', { value: 'founder', trust: 'verified', confidence: 0.96 }),
    e('p-balance', 'mako', 'balance', { value: '+$4,800 owed to you', trust: 'verified', confidence: 0.9 }),
  ],
  knowledge: [],
  clamp: { contextsDropped: [], hopsClamped: 2 },
}

const ti = (threadId: string, subject: string, counterpartName: string, ballInCourt: 'you' | 'them', idleDays: number, fromHuman: boolean, priority: number): ThreadIntent =>
  ({ threadId, subject, counterpartName, counterpartEmail: 'x@y.com', direction: 'reach-in', ballInCourt, idleDays, messageCount: 3, fromHuman, priority })
export const MOCK_NEEDS_YOU: NeedsYouList = {
  needsYou: [
    ti('t-mako', 'Invoice INV-1042 — March retainer', 'Mako Innovations', 'you', 11, true, 8.4),
    ti('t-raise', '$3M raise — investor update', 'Alexis (Kima)', 'you', 4, true, 6.1),
  ],
  admin: [ti('t-bank', 'Account-balance issue', 'BoursoBank', 'you', 1, false, 1.2)],
  waitingOnThem: [ti('t-keys', 'Clés & caves — handover', 'A. Bocquet', 'them', 2, true, 0)],
}
export const MOCK_ONE_WIN: OverdueInvoice = {
  invoiceRecordId: 'inv-1042', invoiceRef: 'INV-1042', counterpartName: 'Mako Innovations', counterpartEmail: 'ap@mako.co',
  amount: '$4,800', daysOverdue: 11, gmailBindingId: 'binding-1', contextSensitivity: 'financial',
}

export const MOCK_TOOLS: SaasTool[] = [
  { name: 'Stripe', domain: 'stripe.com', status: 'active', lastSeenDays: 3, spend: true, connectorKind: 'stripe' },
  { name: 'Qonto', domain: 'qonto.com', status: 'active', lastSeenDays: 5, spend: true, connectorKind: 'qonto' },
  { name: 'Notion', domain: 'notion.so', status: 'active', lastSeenDays: 1, spend: true, connectorKind: 'notion' },
  { name: 'Webflow', domain: 'webflow.com', status: 'dormant', lastSeenDays: 270, spend: true, connectorKind: null },
  { name: 'Loom', domain: 'loom.com', status: 'dormant', lastSeenDays: 365, spend: true, connectorKind: null },
]
export const MOCK_TICKS: ContextDeltaTick[] = [
  { type: 'grows', label: 'Connector enriched Nomik', detail: 'Stripe connected → 3 live subscriptions, MRR now known', when: 'today' },
  { type: 'supersedes', label: 'Home superseded', detail: 'Vincennes → Grand Baie; the old fact closed with a date, kept in history', when: 'Jun 4' },
  { type: 'decays', label: 'Datlas went dormant', detail: 'no activity in 12 mo; stopped projecting (recoverable)', when: 'Jun 1' },
  { type: 'dormant_tool', label: 'Webflow', detail: 'still charging you? $39/mo, 9mo idle', when: 'Jun 1' },
  { type: 'born', label: 'Context born', detail: 'first sweep organised 91k emails into 5 worlds', when: 'Jun 8' },
]
