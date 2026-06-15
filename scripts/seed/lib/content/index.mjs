// 🌱 Content-pack registry — maps a manifest `content: [...]` key to its seeder.
// Each seeder takes { client, wsId, ws, log } (an authenticated client + the
// resolved workspace UUID + the workspaces-api base URL) and is idempotent.

import { seedModules } from './modules.mjs'
import { seedRecords } from './records.mjs'
import { seedGoals } from './goals.mjs'

// Order matters: modules first (CRM provisions the deal pipeline records fills).
export const CONTENT_PACKS = {
  modules: seedModules,
  records: seedRecords,
  goals: seedGoals,
}
