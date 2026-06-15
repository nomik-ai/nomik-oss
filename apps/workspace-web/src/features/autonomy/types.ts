// Autonomy model (D4 + D14): a per-workspace dial set per action class.
// Levels run least → most autonomous. The owner sets these in onboarding and
// can adjust across the lifecycle; the Oracle proposes a starting posture per
// template (the per-template defaults live alongside each template's spec).

export type AutonomyLevel = 'suggest' | 'one-click' | 'auto'

export const AUTONOMY_LEVELS: AutonomyLevel[] = ['suggest', 'one-click', 'auto']

export const AUTONOMY_LEVEL_LABEL: Record<AutonomyLevel, string> = {
  suggest: 'Suggest only',
  'one-click': 'One-click approve',
  auto: 'Auto + notify',
}

export const AUTONOMY_LEVEL_HINT: Record<AutonomyLevel, string> = {
  suggest: 'The agent drafts; a human runs it.',
  'one-click': 'The agent proposes; a human approves inline.',
  auto: 'The agent acts and tells you after.',
}

// The gated consequential set (D4). Money/releases/outbound default cautious;
// routine work can run unattended.
export type AutonomyClass = 'money' | 'releases' | 'outbound' | 'code' | 'data' | 'routine'

export interface AutonomyClassDef {
  id: AutonomyClass
  label: string
  description: string
}

export const AUTONOMY_CLASSES: AutonomyClassDef[] = [
  { id: 'money', label: 'Money', description: 'Spend, purchases, billing, payouts.' },
  { id: 'releases', label: 'Releases', description: 'Deploys, publishes, production changes.' },
  { id: 'outbound', label: 'Outbound', description: 'External email, messages, posts to customers.' },
  { id: 'code', label: 'Code changes', description: 'Merges, schema/infra edits.' },
  { id: 'data', label: 'Data', description: 'Bulk export, deletion, access grants.' },
  { id: 'routine', label: 'Routine work', description: 'Internal drafts, research, board updates.' },
]

// Gate-floored dial axes (next-UX 09-governance f40 "floor = approval (locked)").
// Authoritative source: packages/platform/src/gate/policy.ts — AUTONOMY_FLOOR = {money, destructive}
// and POSTURE_KEY maps destructive→'code', so even at `auto` the gate holds these for a human.
// We lock the `auto` stop for `money` only: its default is 'suggest' so the lock is edge-free,
// whereas `code` defaults to 'auto' (DEFAULT_AUTONOMY) — flooring it needs that default reconciled
// first (a backend change) to avoid a dial with no active stop. (follow-up)
export const GATE_FLOORED_CLASSES: ReadonlySet<AutonomyClass> = new Set<AutonomyClass>(['money'])

export type AutonomyPosture = Record<AutonomyClass, AutonomyLevel>

// Default posture for an un-set workspace: auto on every class EXCEPT money
// (operator default 2026-06-05). A fresh workspace runs hands-off by default (the
// agent acts and notifies after) to cut approval-fatigue; money stays 'suggest'
// AND is hard-floored in the gate so spend always holds. code/destructive and
// access/org are likewise gate-floored, so `auto` can't open spend, irreversible
// deletes, or access grants regardless of the dial. Mirrors DEFAULT_AUTONOMY in
// services/workspaces-api/.../PostgresAutonomyRepository.ts.
export const DEFAULT_AUTONOMY: AutonomyPosture = {
  money: 'suggest',
  releases: 'auto',
  outbound: 'auto',
  code: 'auto',
  data: 'auto',
  routine: 'auto',
}
