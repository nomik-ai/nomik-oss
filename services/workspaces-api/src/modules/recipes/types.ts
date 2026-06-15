// Backend-canonical recipe types.
//
// A recipe is a plain-language automation brief from the catalog
// (docs/business/nomik-1000-use-cases.csv). It is NOT an executable workflow —
// picking one seeds a Nomik chat kickoff. The row carries the prose fields the
// menu shows plus the seed-time tool resolution (connector_kinds / capabilities
// / unresolved_tools) that drives the "runnable with my connectors?" badge.

import { z } from 'zod';

export const RECIPE_SETUPS = ['easy', 'medium', 'hard'] as const;
export type RecipeSetup = (typeof RECIPE_SETUPS)[number];

// Suggested autonomy level — same vocabulary as the AutonomyDial
// (apps/console-web/src/features/autonomy/types.ts) so a recipe can pre-set the
// posture at kickoff. 'Ask me first' → suggest, 'Auto with a limit' → one-click,
// 'Fully automatic' → auto.
export const RECIPE_AUTONOMY_LEVELS = ['suggest', 'one-click', 'auto'] as const;
export type RecipeAutonomyLevel = (typeof RECIPE_AUTONOMY_LEVELS)[number];

// One row of workspace.recipes (camelCase projection).
export interface RecipeRow {
  id: string;
  workspaceId: string | null;
  ordinal: number;
  slug: string;
  name: string;
  category: string;
  paidHook: number;
  flow: string;
  whoFor: string;
  pain: string;
  agentsDo: string;
  value: string;
  proof: string;
  whatYoullSee: string;
  toolsRaw: string;
  setup: RecipeSetup;
  autonomy: RecipeAutonomyLevel;
  connectorKinds: string[];
  capabilities: string[];
  unresolvedTools: string[];
  /** Optional link to a built-in workflow template (migration 176). When set,
   *  the gallery "Start" can instantiate a runnable workflow from this template
   *  instead of DM-ing Nomik a brief. NULL = Nomik-brief path (the default). */
  templateId: string | null;
  createdAt: string;
  updatedAt: string;
}

// What the list endpoint returns: the row + a per-workspace runnability overlay
// computed by joining against the workspace's active connector bindings.
export interface RecipeListItem extends RecipeRow {
  /** Every required connector kind has an active binding AND nothing unsupported. */
  runnable: boolean;
  /** Required kinds the workspace has NOT connected yet (drives "Connect X to run"). */
  missingConnectors: string[];
  /** Tools with no connector at all (drives a "not yet supported" badge). */
  unsupportedTools: string[];
}

// The shape of one entry in recipes-data.json (the CSV-derived seed).
export const RecipeSeedSchema = z.object({
  ordinal: z.number().int(),
  slug: z.string().min(1).max(96),
  name: z.string().min(1).max(200),
  category: z.string().max(120),
  paidHook: z.number().int().min(1).max(5),
  flow: z.string(),
  whoFor: z.string(),
  pain: z.string(),
  agentsDo: z.string(),
  value: z.string(),
  proof: z.string().default(''),
  whatYoullSee: z.string().default(''),
  toolsRaw: z.string(),
  setup: z.enum(RECIPE_SETUPS),
  autonomy: z.enum(RECIPE_AUTONOMY_LEVELS),
  templateId: z.string().optional(),                       // link to a built-in workflow template
});
export type RecipeSeed = z.infer<typeof RecipeSeedSchema>;

export interface RecipeListOpts {
  /** Free-text search over name/category/pain/who-for/flow/agents-do. */
  search?: string;
  /** Exact category filter. */
  category?: string;
  /** Top-level group filter — prefix match on category (e.g. "Money" matches
   *  "Money — Getting paid"). Drives the menu's category chips. */
  group?: string;
  /** Cap the result set (the menu is search-driven; default keeps payload small). */
  limit?: number;
}
