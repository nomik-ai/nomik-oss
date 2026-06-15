// 🟢 DOMAIN LAYER — board read-model repository contract. The Postgres impl runs under the request's
// app.current_workspace GUC (FORCEd RLS), so reads are workspace-isolated.

import type { BoardTaskView, ListBoardTasksOptions } from './types';

export interface BoardRepository {
  /** List board tasks from the read-model, newest activity first. Filters: goal / channel / state. */
  listTasks(opts: ListBoardTasksOptions): Promise<BoardTaskView[]>;
}
