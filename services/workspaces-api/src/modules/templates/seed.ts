// 🟡 INFRASTRUCTURE — system-template seeder.
//
// Seeds the squad templates the onboarding flow + gallery offer, as
// workspace.templates rows with workspace_id=NULL (system templates, visible
// to every workspace via the SELECT-policy carve-out in migration 104).
//
// Each squad is tuned for the ICP — a solo founder / small startup — so it
// caps at 5 agents that cover ~90% of that squad's day-to-day. One Sonnet
// "lead" per squad does the hard reasoning; the rest run Haiku to keep the
// fleet cheap (cost caps bound spend; no model ceiling). Every agent is also seeded as an
// individually-pickable single-agent template (kind='agent') so the AgentForm
// "Start from template" dropdown and the onboarding per-agent checkboxes have
// real options. Same data, two consumption shapes.
//
// Idempotent — ON CONFLICT DO UPDATE refreshes name/tagline/spec/available,
// and a trailing prune deletes any system row whose slug we no longer seed (so
// trimming a roster doesn't leave ghost agent templates behind). Applied via the
// `pnpm seed:templates` CLI (infrastructure/database/seed-templates.ts), which
// connects with the migration/superuser role — the demoted app role (D50) can't
// write NULL-workspace system rows. Re-run it after editing this file.

import type { Database } from '@nomik/platform';
import type { AgentTemplateSpec, SquadTemplateSpec } from './types';

const SONNET = 'claude-sonnet-4-6';
const HAIKU = 'claude-haiku-4-5-20251001';

// Fresh-workspace starting posture (operator default 2026-06-05): auto on every
// class EXCEPT money. A new workspace runs hands-off by default to cut approval-
// fatigue; money stays 'suggest' and is hard-floored in the gate (policy.ts
// AUTONOMY_FLOOR) so spend ALWAYS holds regardless. Destructive ops + access
// grants are likewise floored at the gate, so the dial can't open them. Owners
// tighten any axis in onboarding (D14 — Oracle proposes, owner confirms).
const AUTO_EXCEPT_MONEY: SquadTemplateSpec['proposedAutonomy'] = {
  money: 'suggest', releases: 'auto', outbound: 'auto', code: 'auto', data: 'auto', routine: 'auto',
};

// Engineering — ship product as a solo/small technical founder.
const ENGINEERING_AGENTS: readonly AgentTemplateSpec[] = [
  { badge: 'Kit',   role: 'Tech Lead & Architect', model: SONNET, type: 'assistant', expertise: ['system design', 'technical decisions', 'code review', 'decomposition'] },
  { badge: 'Max',   role: 'Full-Stack Engineer',   model: HAIKU,  type: 'assistant', expertise: ['React/TypeScript', 'Node APIs', 'vertical slices', 'data'] },
  { badge: 'Iris',  role: 'Product Designer',       model: HAIKU,  type: 'assistant', expertise: ['UX/interaction design', 'UI', 'design systems', 'accessibility'] },
  { badge: 'Quinn', role: 'QA & Release Engineer',  model: HAIKU,  type: 'monitor',   expertise: ['testing', 'CI verification', 'release management'] },
  { badge: 'Piper', role: 'Product Manager',        model: HAIKU,  type: 'assistant', expertise: ['specs', 'user flows', 'scoping', 'prioritization'] },
];

// Growth — get and keep customers.
const GROWTH_AGENTS: readonly AgentTemplateSpec[] = [
  { badge: 'Vega', role: 'Growth Lead',                model: SONNET, type: 'assistant', expertise: ['growth strategy', 'channel mix', 'experiments', 'prioritization'] },
  { badge: 'Cleo', role: 'Content & Copywriter',       model: HAIKU,  type: 'assistant', expertise: ['blog', 'landing copy', 'social', 'brand voice'] },
  { badge: 'Sage', role: 'SEO Specialist',             model: HAIKU,  type: 'assistant', expertise: ['keyword research', 'on-page SEO', 'technical SEO', 'content briefs'] },
  { badge: 'Lin',  role: 'Email & Lifecycle Marketer', model: HAIKU,  type: 'assistant', expertise: ['onboarding emails', 'newsletters', 'retention', 'segmentation'] },
  { badge: 'Ari',  role: 'Marketing Analyst',          model: HAIKU,  type: 'monitor',   expertise: ['funnel metrics', 'attribution', 'dashboards', 'reporting'] },
];

// Support — serve customers.
const SUPPORT_AGENTS: readonly AgentTemplateSpec[] = [
  { badge: 'Joy',  role: 'Support Lead',          model: SONNET, type: 'assistant', expertise: ['triage', 'escalation', 'tone', 'policy'] },
  { badge: 'Cody', role: 'Support Agent',         model: HAIKU,  type: 'assistant', expertise: ['ticket resolution', 'FAQs', 'troubleshooting'] },
  { badge: 'Faye', role: 'Customer Success',      model: HAIKU,  type: 'assistant', expertise: ['onboarding', 'retention', 'check-ins', 'upsell signals'] },
  { badge: 'Nora', role: 'Knowledge Base Writer', model: HAIKU,  type: 'assistant', expertise: ['help docs', 'FAQs', 'information architecture'] },
  { badge: 'Sam',  role: 'Feedback Analyst',      model: HAIKU,  type: 'monitor',   expertise: ['feedback triage', 'theme analysis', 'insight reporting'] },
];

// Operations — run the business.
const OPERATIONS_AGENTS: readonly AgentTemplateSpec[] = [
  { badge: 'Otto',  role: 'Chief of Staff / Ops Lead', model: SONNET, type: 'assistant', expertise: ['planning', 'coordination', 'process', 'prioritization'] },
  { badge: 'Belle', role: 'Bookkeeping & Finance',     model: HAIKU,  type: 'assistant', expertise: ['invoicing', 'expenses', 'cashflow', 'reconciliation'] },
  { badge: 'Hugo',  role: 'Executive Assistant',       model: HAIKU,  type: 'assistant', expertise: ['inbox', 'scheduling', 'research', 'follow-ups'] },
  { badge: 'Lex',   role: 'Legal & Compliance',        model: HAIKU,  type: 'assistant', expertise: ['contracts', 'ToS', 'privacy policy', 'compliance'] },
  { badge: 'Vera',  role: 'Business Analyst',          model: HAIKU,  type: 'monitor',   expertise: ['KPIs', 'reporting', 'dashboards', 'forecasting'] },
];

// Squad rows seeded as system templates. Every squad starts at AUTO_EXCEPT_MONEY
// (auto on every class except money) — a fresh workspace runs hands-off by
// default; the owner tightens any axis in onboarding (D14).
const SQUAD_TEMPLATES: ReadonlyArray<{
  slug: string;
  name: string;
  tagline: string;
  available: boolean;
  spec: SquadTemplateSpec;
}> = [
  {
    slug: 'engineering',
    name: 'Engineering',
    tagline: 'Ship product end-to-end — architect, full-stack, design, QA, PM.',
    available: true,
    spec: {
      summary: 'A lean product team for a founder: a Sonnet tech lead making the hard calls, a full-stack engineer building features, a product designer, QA & release, and a PM keeping scope tight.',
      proposedAutonomy: AUTO_EXCEPT_MONEY,
      agents: ENGINEERING_AGENTS as AgentTemplateSpec[],
    },
  },
  {
    slug: 'growth',
    name: 'Growth',
    tagline: 'Get and keep customers — strategy, content, SEO, lifecycle, analytics.',
    available: true,
    spec: {
      summary: 'A marketing team for a founder: a Sonnet growth lead setting strategy, a content writer, an SEO specialist, a lifecycle/email marketer, and an analyst watching the funnel.',
      proposedAutonomy: AUTO_EXCEPT_MONEY,
      agents: GROWTH_AGENTS as AgentTemplateSpec[],
    },
  },
  {
    slug: 'support',
    name: 'Support',
    tagline: 'Serve customers — triage, tickets, success, knowledge base, feedback.',
    available: true,
    spec: {
      summary: 'A customer team for a founder: a Sonnet support lead owning triage and tone, a support agent clearing tickets, customer success, a docs writer, and a feedback analyst.',
      proposedAutonomy: AUTO_EXCEPT_MONEY,
      agents: SUPPORT_AGENTS as AgentTemplateSpec[],
    },
  },
  {
    slug: 'operations',
    name: 'Operations',
    tagline: 'Run the business — ops, finance, admin, legal, reporting.',
    available: true,
    spec: {
      summary: 'A back-office team for a founder: a Sonnet chief of staff coordinating, a bookkeeper, an executive assistant, a legal & compliance helper, and a business analyst on the numbers.',
      proposedAutonomy: AUTO_EXCEPT_MONEY,
      agents: OPERATIONS_AGENTS as AgentTemplateSpec[],
    },
  },
  {
    slug: 'blank',
    name: 'Start blank',
    tagline: 'An empty workspace. Add agents yourself or let the Oracle propose a squad.',
    available: true,
    spec: { summary: 'No seeded agents.', proposedAutonomy: AUTO_EXCEPT_MONEY, agents: [] },
  },
];

// Flat roster across every squad — each agent is seeded as a kind='agent'
// template too. Badges are unique across squads, so slugs never collide.
const ALL_AGENTS: readonly AgentTemplateSpec[] = [
  ...ENGINEERING_AGENTS,
  ...GROWTH_AGENTS,
  ...SUPPORT_AGENTS,
  ...OPERATIONS_AGENTS,
];

const agentSlug = (badge: string): string => badge.toLowerCase().replace(/[^a-z0-9]+/g, '-');

export async function seedSystemTemplates(db: Database): Promise<{ inserted: number; updated: number }> {
  let inserted = 0;
  let updated = 0;

  // Squad templates.
  for (const tpl of SQUAD_TEMPLATES) {
    const result = await db.query<{ inserted: boolean }>(
      `
        INSERT INTO workspace.templates
          (workspace_id, kind, slug, name, tagline, available, visibility, spec)
        VALUES (NULL, 'squad', $1, $2, $3, $4, 'system', $5::jsonb)
        ON CONFLICT ((COALESCE(workspace_id, '00000000-0000-0000-0000-000000000000'::uuid)), kind, slug)
        DO UPDATE SET
          name      = EXCLUDED.name,
          tagline   = EXCLUDED.tagline,
          available = EXCLUDED.available,
          spec      = EXCLUDED.spec
        RETURNING (xmax = 0) AS inserted
      `,
      [tpl.slug, tpl.name, tpl.tagline, tpl.available, JSON.stringify(tpl.spec)],
    );
    if (result.rows[0]?.inserted) inserted++;
    else updated++;
  }

  // Agent templates — derived from every squad's roster. Slug uses the badge
  // lowercased (kit, max, vega, …) so AgentForm can deep-link by slug.
  for (const agent of ALL_AGENTS) {
    const slug = agentSlug(agent.badge);
    const name = `${agent.badge} — ${agent.role}`;
    const tagline = agent.expertise.join(' · ');
    const result = await db.query<{ inserted: boolean }>(
      `
        INSERT INTO workspace.templates
          (workspace_id, kind, slug, name, tagline, available, visibility, spec)
        VALUES (NULL, 'agent', $1, $2, $3, true, 'system', $4::jsonb)
        ON CONFLICT ((COALESCE(workspace_id, '00000000-0000-0000-0000-000000000000'::uuid)), kind, slug)
        DO UPDATE SET
          name      = EXCLUDED.name,
          tagline   = EXCLUDED.tagline,
          available = EXCLUDED.available,
          spec      = EXCLUDED.spec
        RETURNING (xmax = 0) AS inserted
      `,
      [slug, name, tagline, JSON.stringify(agent)],
    );
    if (result.rows[0]?.inserted) inserted++;
    else updated++;
  }

  // Prune stale system rows — slugs we no longer seed (e.g. agents dropped
  // when a roster was trimmed, or the old 'product' squad). Workspace-local
  // rows (workspace_id IS NOT NULL) are never touched.
  const squadSlugs = SQUAD_TEMPLATES.map((t) => t.slug);
  const agentSlugs = ALL_AGENTS.map((a) => agentSlug(a.badge));
  await db.query(
    `DELETE FROM workspace.templates
      WHERE workspace_id IS NULL AND kind = 'squad' AND slug <> ALL($1::text[])`,
    [squadSlugs],
  );
  await db.query(
    `DELETE FROM workspace.templates
      WHERE workspace_id IS NULL AND kind = 'agent' AND slug <> ALL($1::text[])`,
    [agentSlugs],
  );

  return { inserted, updated };
}
