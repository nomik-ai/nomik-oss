// 🟢 DOMAIN LAYER — P3 self-naming (Step 5 / Principle 1 "projects name themselves"). The frontier tier
// names a discovered group in the PERSON'S OWN WORDS — structured output, never a hard-coded label or a
// domain. The schema fixes the shape; the model fills it from the group's real members.

import { z } from 'zod';

export const ContextNameSchema = z.object({
  name: z.string().min(1).max(64),          // what this group really is, in the person's words
  description: z.string().min(1).max(320),  // what it is + WHO the players are (named, with their role)
});
export type ContextName = z.infer<typeof ContextNameSchema>;

export const CONTEXT_NAME_TOOL_SCHEMA = {
  type: 'object',
  properties: {
    name: { type: 'string', description: 'A short, SPECIFIC name for this group in the person\'s own words — what it actually IS (e.g. "Apartment purchase — rue Royale", "Datlas fundraise", "Tax & accounting", "Mauritius work permit"). Use the language of the members\' subjects. Never a raw domain, an email, a timezone/word fragment ("Invitation", "Gmt", "Gmail"), or a generic bucket like "Business"/"Personal".' },
    description: { type: 'string', description: 'ONE specific sentence: what this is AND who the key players are, named with their role — e.g. "Buying the apartment on rue Royale — your lawyer (GLF) opposite the seller\'s counsel (Berger), via the property agency Régie de l\'Opéra." Identify each org\'s role from its domain/name (avocats=lawyer, régie=property agency, a VC fund=investor, a bank, the tax authority). If you cannot tell who someone is, say so plainly — never invent.' },
  },
  required: ['name', 'description'],
} as const;
