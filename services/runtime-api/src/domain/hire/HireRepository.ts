// DOMAIN LAYER — HireRepository interface.
//
// Implementation lives in infrastructure (PostgresHireRepository). The repository
// is workspace-scoped via RLS — every call must be made inside a request context
// that has set `app.current_workspace`. Lookups without RLS will return zero rows.

import { HireRequest } from './HireRequest';
import { HireStateValue } from './HireState';

export interface HireRepository {
  save(hire: HireRequest): Promise<void>;
  findById(id: string): Promise<HireRequest | null>;
  findByApprovalId(approvalId: string): Promise<HireRequest | null>;
  findByWorkspaceAndState(workspaceId: string, state: HireStateValue): Promise<HireRequest[]>;
}
