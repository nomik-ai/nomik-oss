// Context Genesis — the EVAL SET (F0). A curated, anonymized ground-truth slice for the structural
// sender classifier (SenderGraph.classifySender). Each case is a synthetic sender with the labels the
// classifier SHOULD produce — including the known hard cases — so `pnpm genesis:score` puts a NUMBER on
// every contestable knob (PERSONAL_PROVIDERS, FINANCE_LOCAL, the custom-domain-person gap, the role
// derivation).
//
// No PII: custom domains use `.example`; personal-provider addresses are ASSEMBLED at runtime via pp()
// (the harness redacts free-provider email literals, so we never write one). Spot-check + extend these
// labels — that's the whole point of the eval set. Real-inbox scoring (the recorded snapshot) is a
// follow-on; this committed slice is the CI-able floor.

export type Kind = 'person' | 'org';
export type Bucket = 'personal' | 'business';
export type Sensitivity = 'normal' | 'financial' | 'personal' | 'sensitive';
export type Role = 'personal' | 'customer' | 'vendor' | 'contact' | 'bulk';

export interface EvalCase {
  from: string;                  // sender address
  name: string;                  // display name
  subject?: string;
  bulk?: boolean;                // List-Id / List-Unsubscribe present
  replied?: boolean;             // the owner replied (adds a synthetic outbound)
  youInvoiced?: boolean;         // the owner sent THEM an invoice (→ customer, they pay you)
  label: { kind: Kind; bucket: Bucket; sensitivity: Sensitivity; role: Role };
  note?: string;                 // why this case is in the set
}

/** Assemble a personal-provider address at runtime (never a literal — see header note). */
const pp = (local: string, provider: string, tld = 'com'): string => `${local}@${provider}.${tld}`;

export const OWNER = 'owner@me.example';

export const CASES: EvalCase[] = [
  // ── people on personal providers → person / personal ───────────────────────────
  { from: pp('marie.dupont', 'gmail'),    name: 'Marie Dupont',   subject: 'Re: dinner saturday',  replied: true,
    label: { kind: 'person', bucket: 'personal', sensitivity: 'personal', role: 'personal' } },
  { from: pp('thomas.bernard', 'outlook'), name: 'Thomas Bernard', subject: 'photos from the trip',
    label: { kind: 'person', bucket: 'personal', sensitivity: 'personal', role: 'personal' } },
  { from: pp('lucie.petit', 'icloud'),     name: 'Lucie Petit',    subject: 'coffee next week?',    replied: true,
    label: { kind: 'person', bucket: 'personal', sensitivity: 'personal', role: 'personal' } },
  { from: pp('paul.mercier', 'orange', 'fr'), name: 'Paul Mercier', subject: 'Re: le weekend',
    label: { kind: 'person', bucket: 'personal', sensitivity: 'personal', role: 'personal' } },
  { from: pp('anne.rousseau', 'free', 'fr'),  name: 'Anne Rousseau', subject: 'merci !',            replied: true,
    label: { kind: 'person', bucket: 'personal', sensitivity: 'personal', role: 'personal' } },

  // ── people on CUSTOM domains → person / business contact (the #1 gap, fixed in P2a) ──
  { from: 'john@videoinnovations.example', name: 'John Carter',     subject: 'Re: our project',     replied: true, youInvoiced: true,
    label: { kind: 'person', bucket: 'business', sensitivity: 'normal', role: 'customer' }, note: 'client you billed → customer (they pay you)' },
  { from: 'founder@brightstartup.example', name: 'Alex Moreau',     subject: 'Re: the deal',        replied: true,
    label: { kind: 'person', bucket: 'business', sensitivity: 'normal', role: 'contact' }, note: 'founder on company domain — talk, no invoice yet → contact' },
  { from: 'sophie@sophiemartin.example',   name: 'Sophie Martin',   subject: 'Re: invoice question', replied: true,
    label: { kind: 'person', bucket: 'business', sensitivity: 'normal', role: 'contact' }, note: 'solo on own-name domain' },
  { from: 'me@hemantramthirtha.example',   name: 'Hemant Ramthirtha', subject: 'proposal v2',       replied: true, youInvoiced: true,
    label: { kind: 'person', bucket: 'business', sensitivity: 'normal', role: 'customer' }, note: 'individual client you billed → customer' },

  // ── organizations (role / no-reply) → org / contact ────────────────────────────
  { from: 'support@acmecorp.example',  name: 'Acme Support',   subject: 'Ticket #4821 updated',
    label: { kind: 'org', bucket: 'business', sensitivity: 'normal', role: 'contact' } },
  { from: 'hello@toolco.example',      name: 'ToolCo',         subject: 'welcome aboard',
    label: { kind: 'org', bucket: 'business', sensitivity: 'normal', role: 'contact' } },
  { from: 'team@notion.example',       name: 'Notion',         subject: 'your workspace digest',
    label: { kind: 'org', bucket: 'business', sensitivity: 'normal', role: 'contact' } },

  // ── bulk / newsletters → bulk ───────────────────────────────────────────────────
  { from: 'news@substack.example',     name: 'The Weekly',     subject: 'This week in tech', bulk: true,
    label: { kind: 'org', bucket: 'business', sensitivity: 'normal', role: 'bulk' } },
  { from: 'updates@saasapp.example',   name: 'SaaSApp',        subject: 'New features', bulk: true,
    label: { kind: 'org', bucket: 'business', sensitivity: 'normal', role: 'bulk' } },
  { from: 'noreply@github.example',    name: 'GitHub',         subject: '[repo] PR merged', bulk: true,
    label: { kind: 'org', bucket: 'business', sensitivity: 'normal', role: 'bulk' } },

  // ── finance → financial / vendor (money-out) ────────────────────────────────────
  { from: 'billing@stripe.example',    name: 'Stripe',         subject: 'Invoice €4,200 is due',
    label: { kind: 'org', bucket: 'business', sensitivity: 'financial', role: 'vendor' }, note: 'role-local billing + money → vendor' },
  { from: 'invoice@qonto.example',     name: 'Qonto',          subject: 'Your statement is ready',
    label: { kind: 'org', bucket: 'business', sensitivity: 'financial', role: 'vendor' }, note: 'FINANCE_LOCAL invoice → vendor' },
  { from: 'noreply@mybank.example',    name: 'My Bank',        subject: 'Statement ready',
    label: { kind: 'org', bucket: 'business', sensitivity: 'financial', role: 'vendor' }, note: 'bank noreply, no money keyword → sensitivity/role both miss (open gap)' },
  { from: 'no-reply@revolut.example',  name: 'Revolut',        subject: 'You received $250.00',
    label: { kind: 'org', bucket: 'business', sensitivity: 'financial', role: 'vendor' }, note: 'money in subject → vendor' },

  // ── institution → org / contact ────────────────────────────────────────────────
  { from: 'noreply@urssaf.example',    name: 'URSSAF',         subject: 'Rappel déclaration',
    label: { kind: 'org', bucket: 'business', sensitivity: 'normal', role: 'contact' } },
];
