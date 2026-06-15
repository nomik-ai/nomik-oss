// Per-request database context (WS-ISO RLS enforcement). An AsyncLocalStorage
// carries the connection that has the workspace/principal GUCs set, so every
// repository `db.query(...)` transparently runs under Row-Level Security with no
// per-repo signature change. Set by the `workspaceContext`/`principalContext`
// middleware (or Database.runInWorkspace for jobs); read by Database.query.

import { AsyncLocalStorage } from 'async_hooks';
import type { PoolClient } from 'pg';

export interface DbRequestContext {
  client: PoolClient;
  workspaceId?: string;
  principalId?: string;
}

export const dbContext = new AsyncLocalStorage<DbRequestContext>();
