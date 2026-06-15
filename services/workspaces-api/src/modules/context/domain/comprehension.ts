// 🟢 DOMAIN LAYER — P3 Context Genesis: thread COMPREHENSION (CONTEXT-MODEL Step 4 / "what to look for
// inside"). The frontier tier reads the FULL ATTRIBUTED thread and returns STRUCTURED DATA against this
// schema — never a hard-coded string. The schema fixes the shape; the model fills it from the person's
// actual life; the app renders + CITES data. The SOTA shape nails "who is who" (participants with roles +
// sides oriented around the owner) and what's going on, with evidence pointing at the source message.
//
// Pure: the zod contract + the equivalent JSON Schema the model's forced tool is constrained to. No I/O.

import { z } from 'zod';

/** One participant of the thread, ROLE'd and SIDED relative to the owner. `side` is the orientation that
 *  fixes the owner-identity split-brain: 'you' = the owner + their household/aliases; 'counterparty' = the
 *  principal other party; 'third_party' = everyone else (a contractor, a syndic, a cc'd colleague). */
export const ParticipantSchema = z.object({
  name: z.string().min(1),
  email: z.string().nullable().optional(),
  role: z.string().min(1),                                  // in the owner's words: landlord, tenant, contractor, your spouse, client…
  side: z.enum(['you', 'counterparty', 'third_party']),
});
export type Participant = z.infer<typeof ParticipantSchema>;

/** The small, exact set of facts that MOVE the picture (vision "what you're looking for inside"), now
 *  oriented around the owner and CITED. `headline`/`matter`/`summary` are FRESH generated language; the
 *  rest are mostly closed dimensions. Arrays may be empty; money/counterpart may be null — a sparse but
 *  honest read still validates (never invent to fill a slot). */
export const ThreadComprehensionSchema = z.object({
  headline: z.string().min(1),               // 3–6 word title of the whole matter, in the owner's language
  matter: z.string().min(1),                 // what it's truly about, beneath the subject — one phrase
  summary: z.string().min(1),                // one fresh sentence: what this is + where it stands for the owner
  participants: z.array(ParticipantSchema),  // who is who — every party, role + side relative to the owner
  counterpart: z.object({ name: z.string(), role: z.string() }).nullable(), // the principal OTHER party
  act: z.enum(['request', 'question', 'fyi', 'proposal', 'commitment', 'issue', 'scheduling', 'transaction', 'social']),
  state: z.enum(['open', 'waiting', 'blocked', 'resolved', 'dormant']),
  urgency: z.enum(['low', 'medium', 'high']),
  whoseMove: z.enum(['you', 'them', 'none']),
  money: z.object({
    amount: z.number(), currency: z.string(),
    direction: z.enum(['owed_to_you', 'owed_by_you']),      // which way it flows, oriented around the owner
    what: z.string(),                                       // what the money is for
  }).nullable(),
  deadlines: z.array(z.object({ date: z.string(), what: z.string() })),     // each: ISO date or phrase + what
  commitments: z.array(z.object({ who: z.string(), what: z.string(), due: z.string().nullable().optional() })),
  openQuestions: z.array(z.string()),        // unresolved questions hanging over the matter
  suggestedNextAction: z.object({ kind: z.enum(['reply', 'schedule', 'pay', 'escalate', 'none']), draft: z.string().nullable().optional() }),
  sensitivity: z.enum(['normal', 'financial', 'personal', 'sensitive']),
  language: z.string(),                       // ISO 639-1 of the thread (vision: language is never a barrier)
  evidence: z.array(z.object({ fact: z.string(), fromMessage: z.string() })), // every claim → its source message
  confidence: z.object({ overall: z.number(), byField: z.record(z.string(), z.number()).optional() }),
});

export type ThreadComprehension = z.infer<typeof ThreadComprehensionSchema>;

/** The JSON Schema the model's forced tool is constrained to (Anthropic tool `input_schema`). Kept in
 *  lock-step with the zod schema above — zod validates; this constrains. Hand-authored to avoid a dep. */
export const COMPREHENSION_TOOL_SCHEMA = {
  type: 'object',
  properties: {
    headline: { type: 'string', description: 'A 3–6 word title of the whole matter, in the owner\'s language (e.g. "Apartment lease dispute").' },
    matter: { type: 'string', description: 'What the thread is truly about, beneath the subject line — a short phrase.' },
    summary: { type: 'string', description: 'One fresh sentence: what this is and where it stands for the owner. Specific to THIS thread, never generic.' },
    participants: {
      type: 'array', description: 'EVERY person/company in the thread, each with a role IN THE OWNER\'S WORDS and a side relative to the owner.',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          email: { type: ['string', 'null'] },
          role: { type: 'string', description: 'Their role relative to the owner: landlord, tenant, contractor, your spouse, client, syndic…' },
          side: { type: 'string', enum: ['you', 'counterparty', 'third_party'], description: '"you" = the owner and their household/aliases; "counterparty" = the principal other party; "third_party" = everyone else.' },
        },
        required: ['name', 'role', 'side'],
      },
    },
    counterpart: { type: ['object', 'null'], description: 'The principal OTHER party (not the owner\'s side), or null.', properties: { name: { type: 'string' }, role: { type: 'string' } }, required: ['name', 'role'] },
    act: { type: 'string', enum: ['request', 'question', 'fyi', 'proposal', 'commitment', 'issue', 'scheduling', 'transaction', 'social'], description: 'The dominant speech-act of the latest meaningful message.' },
    state: { type: 'string', enum: ['open', 'waiting', 'blocked', 'resolved', 'dormant'], description: 'Where the thread stands.' },
    urgency: { type: 'string', enum: ['low', 'medium', 'high'] },
    whoseMove: { type: 'string', enum: ['you', 'them', 'none'], description: 'Whose move is next — "you" = the owner owes the reply/action.' },
    money: { type: ['object', 'null'], description: 'Any amount in play, or null.', properties: { amount: { type: 'number' }, currency: { type: 'string', description: 'ISO 4217, e.g. EUR/USD/MUR.' }, direction: { type: 'string', enum: ['owed_to_you', 'owed_by_you'], description: 'Which way the money flows, from the owner\'s point of view.' }, what: { type: 'string' } }, required: ['amount', 'currency', 'direction', 'what'] },
    deadlines: { type: 'array', description: 'Time-sensitive dates.', items: { type: 'object', properties: { date: { type: 'string', description: 'ISO (YYYY-MM-DD) when known, else a short natural phrase.' }, what: { type: 'string' } }, required: ['date', 'what'] } },
    commitments: { type: 'array', description: 'Concrete things a party promised to do.', items: { type: 'object', properties: { who: { type: 'string' }, what: { type: 'string' }, due: { type: ['string', 'null'] } }, required: ['who', 'what'] } },
    openQuestions: { type: 'array', items: { type: 'string' }, description: 'Unresolved questions hanging over the matter.' },
    suggestedNextAction: { type: 'object', properties: { kind: { type: 'string', enum: ['reply', 'schedule', 'pay', 'escalate', 'none'] }, draft: { type: ['string', 'null'], description: 'An optional short draft for the owner to send, in the counterpart\'s language.' } }, required: ['kind'] },
    sensitivity: { type: 'string', enum: ['normal', 'financial', 'personal', 'sensitive'], description: 'sensitive = health/legal/private — handle owner-only.' },
    language: { type: 'string', description: 'ISO 639-1 code of the thread language (e.g. en, fr, de).' },
    evidence: { type: 'array', description: 'Each non-trivial fact tied to the message it came from.', items: { type: 'object', properties: { fact: { type: 'string' }, fromMessage: { type: 'string', description: 'A short quote/identifier of the source message (sender or date).' } }, required: ['fact', 'fromMessage'] } },
    confidence: { type: 'object', properties: { overall: { type: 'number', description: '0..1 overall confidence.' }, byField: { type: 'object', additionalProperties: { type: 'number' }, description: 'Optional per-field 0..1 confidence.' } }, required: ['overall'] },
  },
  required: ['headline', 'matter', 'summary', 'participants', 'counterpart', 'act', 'state', 'urgency', 'whoseMove', 'money', 'deadlines', 'commitments', 'openQuestions', 'suggestedNextAction', 'sensitivity', 'language', 'evidence', 'confidence'],
} as const;
