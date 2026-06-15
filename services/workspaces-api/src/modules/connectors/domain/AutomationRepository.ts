// 🔵 DOMAIN LAYER — automation_rule repository contract.
//
// The TS interface for the WS4 automation rule persistence. Consumers
// (ConnectorsController, AutomationRunner, ConnectorsModule) type their
// dependency as this interface; PostgresAutomationRepository is the concrete
// implementation. Pure — no pg / express imports. Per
// SERVICE-ARCHITECTURE-CANONICAL §7.

import type { EventClass } from '@nomik/platform/events';
import type { AutomationRuleInsert, AutomationRuleRow } from '../types';

export interface AutomationRepository {
  insert(input: AutomationRuleInsert): Promise<AutomationRuleRow>;
  listForWorkspace(): Promise<AutomationRuleRow[]>;
  listEnabledForClass(eventClass: EventClass): Promise<AutomationRuleRow[]>;
  setEnabled(id: string, enabled: boolean): Promise<AutomationRuleRow | null>;
}
