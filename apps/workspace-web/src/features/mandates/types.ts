// Mandate Center — types mirroring the workspaces-api signed-grant (mandate)
// shape. A mandate authorizes an agent to pay AUTONOMOUSLY through a connector,
// bounded by the safety floor (per-payment + per-window + currency + named-payee
// allowlist). See services/workspaces-api .../mandateSchemas.ts.

export type WindowKind = 'day' | 'week' | 'month'

export interface PayeeMatch {
  mode: 'allowlist'
  payees: string[]
}

// A signed mandate row. `requesterId` is the agent's PRINCIPAL id (the consume
// key); `agentDisplayName` is the server-enriched human label (may be undefined
// if the read couldn't resolve it).
export interface Mandate {
  id: string
  requesterId: string
  agentDisplayName?: string
  connectorKind: string
  actionName: string
  verb: string
  amountCap?: number
  windowCap?: number
  windowKind?: WindowKind
  consumed: number
  currency?: string
  payeeMatch?: PayeeMatch
  source: 'auto' | 'signed'
  grantedAt?: string
  expiresAt?: string
}

// One payment a mandate made — a spend-ledger row. `reversed` = the consume was
// later reversed (a failed/rolled-back payment), shown struck-through in the UI.
export interface Debit {
  id: string
  amount: number
  currency?: string
  payee?: string
  connectorKind: string
  actionName: string
  createdAt: string
  reversed: boolean
}

// The sign request. `agentId` is the OPERATOR-FACING agent metadata id; the
// backend resolves it to the principal id and enforces the safety floor — verb
// is omitted (a money POST classifies as 'write', the backend default).
export interface SignMandateRequest {
  agentId: string
  connectorKind: string
  actionName: string
  amountCap: number
  windowCap: number
  windowKind: WindowKind
  currency: string
  payeeMatch: PayeeMatch
}

// The mandate-capable connector list + window options now live with the shared
// sign form (@nomik/ui SignMandateForm), so both apps stay in lock-step. (They
// used to be duplicated here for console-web's own form.)
