// 🟡 INFRASTRUCTURE LAYER - WS4 Phase 1: automation_rule repo.
//
// Backs workspace.automation_rule (migration 081). Same RLS posture as the
// binding repo — all queries run on the workspaceContext-scoped connection.
//
// Two read shapes:
//   - listForWorkspace()  — operator/UI listing (every rule, enabled or not).
//   - listEnabledForClass(class) — the AutomationRunner's hot path; uses the
//     idx_automation_rule_ws_class index to find candidate rules in O(log n).

import { Database } from '@nomik/platform';
import type { EventClass } from '@nomik/platform/events';
import type {
  AutomationAction,
  AutomationCondition,
  AutomationRuleInsert,
  AutomationRuleRow,
  GateClass,
} from './types';
import type { AutomationRepository } from './domain/AutomationRepository';

interface AutomationRuleDbRow {
  id: string;
  workspace_id: string;
  name: string;
  trigger_event_class: EventClass;
  condition: AutomationCondition;
  action: AutomationAction;
  gate_class: GateClass | null;
  enabled: boolean;
  created_by_principal_id: string;
  created_at: string;
}

function toRow(r: AutomationRuleDbRow): AutomationRuleRow {
  return {
    id: r.id,
    workspaceId: r.workspace_id,
    name: r.name,
    triggerEventClass: r.trigger_event_class,
    condition: r.condition,
    action: r.action,
    gateClass: r.gate_class,
    enabled: r.enabled,
    createdByPrincipalId: r.created_by_principal_id,
    createdAt: new Date(r.created_at),
  };
}

export class PostgresAutomationRepository implements AutomationRepository {
  constructor(private readonly db: Database) {}

  async insert(input: AutomationRuleInsert): Promise<AutomationRuleRow> {
    const r = await this.db.query<AutomationRuleDbRow>(
      `INSERT INTO workspace.automation_rule
         (workspace_id, name, trigger_event_class, condition, action,
          gate_class, enabled, created_by_principal_id)
       VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7, $8)
       RETURNING id, workspace_id, name, trigger_event_class, condition,
                 action, gate_class, enabled, created_by_principal_id, created_at`,
      [
        input.workspaceId,
        input.name,
        input.triggerEventClass,
        JSON.stringify(input.condition),
        JSON.stringify(input.action),
        input.gateClass,
        input.enabled,
        input.createdByPrincipalId,
      ],
    );
    return toRow(r.rows[0]);
  }

  async listForWorkspace(): Promise<AutomationRuleRow[]> {
    const r = await this.db.query<AutomationRuleDbRow>(
      `SELECT id, workspace_id, name, trigger_event_class, condition,
              action, gate_class, enabled, created_by_principal_id, created_at
         FROM workspace.automation_rule
         ORDER BY created_at DESC`,
    );
    return r.rows.map(toRow);
  }

  /** Hot path for the AutomationRunner — only enabled rules whose
   *  trigger_event_class matches. Index idx_automation_rule_ws_class covers
   *  this exactly. */
  async listEnabledForClass(eventClass: EventClass): Promise<AutomationRuleRow[]> {
    const r = await this.db.query<AutomationRuleDbRow>(
      `SELECT id, workspace_id, name, trigger_event_class, condition,
              action, gate_class, enabled, created_by_principal_id, created_at
         FROM workspace.automation_rule
         WHERE enabled = true AND trigger_event_class = $1
         ORDER BY created_at ASC`,
      [eventClass],
    );
    return r.rows.map(toRow);
  }

  async setEnabled(id: string, enabled: boolean): Promise<AutomationRuleRow | null> {
    const r = await this.db.query<AutomationRuleDbRow>(
      `UPDATE workspace.automation_rule
          SET enabled = $2
        WHERE id = $1
        RETURNING id, workspace_id, name, trigger_event_class, condition,
                  action, gate_class, enabled, created_by_principal_id, created_at`,
      [id, enabled],
    );
    return r.rows[0] ? toRow(r.rows[0]) : null;
  }
}
