// Type surface for @nomik/skills (source-mode JS package).

export interface BaselineSkill {
  /** kebab-case id, derived from the catalog filename (e.g. "chase-overdue-invoices"). */
  readonly name: string;
  /** Human title from frontmatter; used as the knowledge_item title on seed. */
  readonly title: string;
  /** Monotonic version (frontmatter `version`, default 1). Bumped when the RULES block changes. */
  readonly version: number;
  /** Closed-taxonomy category (frontmatter `category`, e.g. "money/receivables") or null. */
  readonly category: string | null;
  /** Frontmatter tags (drive the runtime inline-push token match). */
  readonly tags: readonly string[];
  /** Full markdown body, including the `RULES (follow exactly):` block. */
  readonly body: string;
  /** true ⇒ seeded into every workspace; false ⇒ experimental (in the catalog, not auto-seeded). */
  readonly baseline: boolean;
  /** sha256 of the extracted RULES block — the load-bearing part; the unit scored + diffed. */
  readonly rulesHash: string;
}

/** The FULL catalog — every catalog/*.md (proven + experimental), stable filename order. */
export const CATALOG_SKILLS: readonly BaselineSkill[];

/** The SEED set — only `baseline:true` skills (what SkillSeeder seeds into every workspace). */
export const BASELINE_SKILLS: readonly BaselineSkill[];

/** Accessor for the full catalog. */
export function getCatalogSkills(): readonly BaselineSkill[];

/** Accessor for the seed set (baseline:true). */
export function getBaselineSkills(): readonly BaselineSkill[];

/** Regenerate the derived companions (catalog.lock.json + catalog/INDEX.md). */
export function buildCatalog(): { lock: string; index: string; count: number };
