// Labelled comprehension fixtures — a thread (the text the frontier tier reads) + its GOLD facts. Covers
// the axes that move the picture: money, deadline, whose-move, commitments, matter — and a multilingual
// case (the vision: language is never a barrier). Used by both the deterministic gate and the manual
// quality run (pnpm genesis:score:comprehend) against the real model.

import type { EvalCase } from '../../src/modules/context/application/comprehensionEval';
import type { ThreadComprehension } from '../../src/modules/context/domain/comprehension';

const t = (subject: string, ...texts: string[]) => ({ subject, messages: texts.map((text) => ({ from: 'thread', text })) });

/** Fill the rich-schema defaults so each case only states the axes it's testing (lean + readable). */
const g = (e: Partial<ThreadComprehension> & Pick<ThreadComprehension, 'headline' | 'matter' | 'summary' | 'act' | 'state' | 'urgency' | 'whoseMove' | 'language' | 'sensitivity'>): ThreadComprehension => ({
  participants: [], counterpart: null, money: null, deadlines: [], commitments: [], openQuestions: [],
  suggestedNextAction: { kind: 'none' }, evidence: [], confidence: { overall: 0.9 }, ...e,
});

export const COMPREHENSION_CASES: EvalCase[] = [
  {
    name: 'overdue-invoice (money · deadline · their move)',
    thread: t('Invoice 1042', 'Hi — invoice 1042 for €4,000 was due May 1 and is now overdue. Could you confirm payment this week?'),
    expected: g({ headline: 'Overdue invoice 1042', matter: 'overdue invoice payment', summary: 'A €4,000 invoice is overdue and awaiting payment.', act: 'transaction', state: 'waiting', urgency: 'high', whoseMove: 'them', money: { amount: 4000, currency: 'EUR', direction: 'owed_to_you', what: 'invoice 1042' }, deadlines: [{ date: '2026-05-01', what: 'payment due' }], language: 'en', sensitivity: 'financial' }),
  },
  {
    name: 'meeting-request (scheduling · your move · no money)',
    thread: t('Quick sync?', 'Are you free Thursday at 3pm for a 30-min call about the rollout?'),
    expected: g({ headline: 'Rollout sync request', matter: 'scheduling a sync call', summary: 'A request to meet Thursday about the rollout.', act: 'scheduling', state: 'open', urgency: 'medium', whoseMove: 'you', language: 'en', sensitivity: 'normal' }),
  },
  {
    name: 'commitment-made (a promise · your move)',
    thread: t('Deck', "Thanks for the call — I'll send you the final deck by Friday."),
    expected: g({ headline: 'Final deck to send', matter: 'sending the final deck', summary: 'A promise to send the deck by Friday.', act: 'commitment', state: 'open', urgency: 'low', whoseMove: 'you', deadlines: [{ date: 'Friday', what: 'send deck' }], commitments: [{ who: 'you', what: 'send the final deck by Friday' }], language: 'en', sensitivity: 'normal' }),
  },
  {
    name: 'fyi-newsletter (none · no facts)',
    thread: t('Our March update', 'Here is what the team shipped in March. No action needed.'),
    expected: g({ headline: 'March product update', matter: 'monthly product update', summary: 'An informational monthly update, no action needed.', act: 'fyi', state: 'resolved', urgency: 'low', whoseMove: 'none', language: 'en', sensitivity: 'normal' }),
  },
  {
    name: 'multilingual-fr (money · their move · French)',
    thread: t('Facture en retard', 'Bonjour, votre facture de 1 200 € est en retard. Merci de régler avant vendredi.'),
    expected: g({ headline: 'Facture en retard', matter: 'facture en retard', summary: 'Une facture de 1 200 € est en retard, à régler avant vendredi.', act: 'transaction', state: 'waiting', urgency: 'high', whoseMove: 'you', money: { amount: 1200, currency: 'EUR', direction: 'owed_by_you', what: 'facture' }, deadlines: [{ date: 'vendredi', what: 'régler' }], language: 'fr', sensitivity: 'financial' }),
  },
  {
    name: 'intro-with-entity (mentions · matter)',
    thread: t('Intro', 'Connecting you with Sarah at Globex who can help with the data migration.'),
    expected: g({ headline: 'Intro to Globex', matter: 'introduction for data migration', summary: 'An introduction to Sarah at Globex for the migration.', act: 'social', state: 'open', urgency: 'low', whoseMove: 'you', participants: [{ name: 'Sarah', role: 'contact', side: 'third_party' }, { name: 'Globex', role: 'company', side: 'third_party' }], language: 'en', sensitivity: 'normal' }),
  },
];
