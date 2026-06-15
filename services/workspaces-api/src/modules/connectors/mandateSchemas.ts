// 🔵 PRESENTATION — the wire contract for SIGNING a spend mandate.
//
// Extracted from ConnectorsController so the SAFETY FLOOR is independently
// lockable by a test (mandate-create-schema-test). A mandate authorizes an
// agent to pay AUTONOMOUSLY (no per-payment approval), so the floor is the most
// safety-critical contract in the connector surface.
//
// FLOOR (operator decision, 2026-06-03 — strongest envelope, SCA/VRP-aligned):
// every signed mandate MUST be bounded
//   • per-payment   (amountCap > 0)
//   • per-window    (windowCap > 0 + windowKind day|week|month)
//   • in a currency (so the cap is unambiguous — the consume gate matches on it)
//   • to a NAMED-PAYEE allowlist (mode='allowlist' + ≥1 payee)
// Enforced HERE at the API, not just in the sign UI, so an agent or script can
// never mint a weaker authority. tryConsume's atomic CTE actually gates on all
// of these, so the floor is real, not advisory.
//
// `agentId` is the OPERATOR-FACING agent metadata id (a UUID); the controller
// resolves it to the agent's principal id (the dispatcher's consume key) before
// storing — the two MUST be the same id or a signed mandate never fires.

import { z } from 'zod';

export const MANDATE_CREATE_SCHEMA = z
  .object({
    agentId: z.string().uuid(),
    connectorKind: z.string().min(1),
    actionName: z.string().min(1),
    verb: z.string().min(1).default('write'),
    amountCap: z.number().positive(),
    windowCap: z.number().positive(),
    windowKind: z.enum(['day', 'week', 'month']),
    currency: z.string().min(1),
    payeeMatch: z
      .object({ mode: z.literal('allowlist'), payees: z.array(z.string().min(1)).min(1) })
      .strict(),
    expiresAt: z.string().datetime().optional(),
  })
  .strict();

export type MandateCreateInput = z.infer<typeof MANDATE_CREATE_SCHEMA>;
