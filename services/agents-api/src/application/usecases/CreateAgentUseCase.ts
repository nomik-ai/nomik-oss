// 🟢 APPLICATION LAYER - Create Agent Use Case (WS7 §2.4 / §2.5)
//
// Replaces the unowned `uuidv4()` mint path that NatsAgentMessagingGateway
// `hireAgent()` used to walk (deleted per WS7 locked decision: "no legacy,
// destructive day 1"). Every hire — UI, Nomik tool, or runtime request_agent
// rewire — flows through HERE so the agent row is workspace-scoped, persisted,
// and linked to a real runtime session at create-time (no two-step start path
// for the canonical create flow).
//
// Two shapes, one entrypoint:
//   - Direct create: caller provides explicit fields (name, type, …) → 1 agent.
//   - Template create: caller provides `templateId` → S2S fetch to
//     workspaces-api, then materialise 1 agent (kind='agent') or N agents
//     (kind='squad'). Explicit fields in the request are treated as OVERRIDES
//     for the single-agent template path; ignored for the squad path.
//
// The result shape is always `{ agents: Agent[] }` — single direct creates
// return a 1-item array. This keeps the contract uniform for the frontend
// (one POST, one shape) and lets the Oracle self-grow a whole squad without
// orchestrating N HTTP roundtrips.
//
// Self-grow guardrails (WS7 §2.5 + Step 8):
//   - Model tier: no ceiling — any model (incl. Opus) is allowed fleet-wide
//     (cost policy reversed 2026-06-06; see CLAUDE.md). Cost caps (WS3) bound spend.
//   - Count cap: the route layer's requireQuota('max_agents') already trips
//     402 plan-limit for the direct-create path. For squad templates we
//     re-check here BEFORE creating any row — N inserts could blow past the
//     ceiling that the single-row gate only saw the first slot of.
//   - Nomik uniqueness: the `uniq_agents_oracle_per_workspace` partial index
//     (migration 006) is the structural floor — a second Nomik insert fails
//     closed at the DB.

import { AgentRepository } from '@domain/repositories/AgentRepository';
import { Agent, UserId, WorkspaceId, AgentPersona } from '@domain/entities/Agent';
import { RuntimeApiClient, RuntimeProvisioningError, RequestedBy } from '@infrastructure/http/RuntimeApiClient';
import {
  TemplatesApiClient,
  TemplateNotFoundError,
  TemplateFetchError,
  type TemplateRow,
} from '@infrastructure/http/TemplatesApiClient';
import { Database, getEffectiveQuota, type TierName } from '@nomik/platform';
import type { Logger } from 'winston';

export interface CreateAgentRequest {
  // All fields below are optional when `templateId` is set on a squad template
  // (the template provides them per-agent). For a single-agent template, the
  // explicit fields override the template defaults.
  readonly name?: string;
  readonly description?: string;
  readonly type?: 'task' | 'assistant' | 'automation' | 'monitor';
  readonly priority?: 'low' | 'medium' | 'high' | 'critical';
  readonly config?: {
    readonly maxExecutions?: number;
    readonly timeout?: number;
    readonly retryAttempts?: number;
    readonly memoryLimit?: string;
    readonly environment?: Record<string, any>;
  };
  readonly tags?: string[];
  // First-class capability tags (migration 026) — what the Workflow agent_task
  // selector resolves against. Populated from `expertise` by the hire flow.
  readonly skills?: string[];
  // WS7 fleet identity (migration 006). Optional so existing UI flows that
  // don't pass them still work; Nomik + roster cutover flows DO pass them.
  readonly role?: string;
  readonly squadId?: string;
  readonly engine?: string;
  readonly model?: string;
  // next-UX P4 frame 22 (slice A1) — external-brain link (mig 030). Set together when
  // engine==='external' (the schema's superRefine requires the binding); persisted onto the agent
  // row. grantedTools is a display snapshot — dispatch (A3) re-reads the live binding under RLS.
  readonly externalBindingId?: string;
  readonly grantedTools?: string[];
  readonly persona?: AgentPersona;
  // Identity-collapse Phase 2 (mig 021): the operator-editable identity text
  // that replaces the persona JSONB's structured fields (personality/expertise/
  // skills/goals/constraints/contactFor/instructions). The use case auto-fills
  // this from those legacy template fields if the caller didn't pass it
  // (see agentTemplateToCreateRequest's concat) so existing template authors
  // keep working without re-authoring.
  readonly identityText?: string;
  // When true, the use case also provisions a runtime session in the same
  // logical operation (WS7 step 3 — POST /v1/agents → runtime-api S2S).
  // WS11 §2.3: the s2s call now uses a service token (sub=agents-api);
  // `requestedBy` carries the originating human's identity so runtime-api
  // can populate audit + ALS-scoped messaging. Defaults to false to keep
  // the legacy "metadata-only create" path working until callers opt in.
  // For squad templates this applies to EACH created agent — sequential
  // provisioning is slow, so default callers leave it false and start
  // agents on demand from the roster.
  readonly provisionSession?: boolean;
  readonly requestedBy?: RequestedBy;
  // Template-driven create. When set, the use case fetches the template from
  // workspaces-api via S2S and materialises 1 (kind='agent') or N (kind='squad')
  // agents from the spec.
  readonly templateId?: string;
  // Squad templates only: when present, OVERRIDES the template's spec.agents
  // for the materialise step. The frontend uses this to support cherry-pick
  // (subset), per-agent edit (modified specs), and add-brand-new (extra
  // entries) from the template detail page. `templateId` still rides for
  // provenance/tagging; the template itself is fetched only to validate kind.
  readonly agents?: ReadonlyArray<AgentTemplateSpec>;
}

export interface CreateAgentResult {
  readonly agents: Agent[];
}

export class TemplateInstantiationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TemplateInstantiationError';
  }
}

export class QuotaExceededError extends Error {
  constructor(public readonly limit: number, public readonly requested: number, public readonly current: number) {
    super(`Template would create ${requested} agents (current ${current}, limit ${limit})`);
    this.name = 'QuotaExceededError';
  }
}

// Narrowed shapes from workspaces-api/modules/templates/types.ts. We don't
// import the backend type to avoid a cross-service dependency — the wire
// shape is small and the use case validates what it touches.
export interface AgentTemplateSpec {
  badge: string;
  role: string;
  model: string;
  engine?: string;
  type: 'task' | 'assistant' | 'automation' | 'monitor';
  expertise: string[];
  skills?: string[];
  personality?: { traits: string[]; tone: string };
  goals?: string[];
  contactFor?: string;
  instructions?: string;
}

interface SquadTemplateSpec {
  summary: string;
  agents: AgentTemplateSpec[];
}

export class CreateAgentUseCase {
  constructor(
    private readonly agentRepository: AgentRepository,
    private readonly runtimeApi: RuntimeApiClient,
    private readonly templatesApi: TemplatesApiClient,
    private readonly db: Database,
    private readonly logger: Logger
  ) {}

  async execute(
    agentData: CreateAgentRequest,
    userId: UserId,
    workspaceId: WorkspaceId
  ): Promise<CreateAgentResult> {
    if (!userId) throw new Error('User ID is required');
    if (!workspaceId) throw new Error('Workspace ID is required (agents are workspace-scoped)');

    if (agentData.templateId) {
      return this.executeFromTemplate(agentData, userId, workspaceId);
    }

    if (!agentData.name || !agentData.name.trim()) {
      throw new Error('Agent name is required');
    }
    const agent = await this.materialise(agentData, userId, workspaceId);
    return { agents: [agent] };
  }

  // Template path. Fetches the template via S2S, then either:
  //  - kind='agent': overlay user-provided fields on top of the spec and
  //    materialise ONE agent. Useful for "start from template" in AgentForm.
  //  - kind='squad': loop spec.agents, materialise each. Used by the gallery
  //    + onboarding wizard. Pre-checks the workspace quota so we don't
  //    half-instantiate a fleet.
  // Squad-template materialisation is best-effort per-agent: a single failure
  // is logged and skipped; the result carries the agents that succeeded. The
  // route already enforces the model-tier guardrail per row; nothing crosses
  // the boundary that the single-create path doesn't already cross.
  private async executeFromTemplate(
    agentData: CreateAgentRequest,
    userId: UserId,
    workspaceId: WorkspaceId,
  ): Promise<CreateAgentResult> {
    let template: TemplateRow;
    try {
      template = await this.templatesApi.getById({
        id: agentData.templateId!,
        workspaceId,
      });
    } catch (err) {
      if (err instanceof TemplateNotFoundError) throw err;
      if (err instanceof TemplateFetchError) throw err;
      throw new TemplateInstantiationError(
        `Failed to load template ${agentData.templateId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (template.kind === 'agent') {
      const spec = template.spec as AgentTemplateSpec;
      const merged = mergeAgentTemplate(spec, agentData, template.id);
      const agent = await this.materialise(merged, userId, workspaceId);
      return { agents: [agent] };
    }

    if (template.kind === 'squad') {
      const spec = template.spec as SquadTemplateSpec;
      // Frontend can override the template's spec.agents with a cherry-picked
      // + edited + appended list (P3a). When omitted, materialise the full
      // canonical roster — that's the contract every existing caller knows.
      const agents = agentData.agents && agentData.agents.length > 0
        ? agentData.agents
        : (spec.agents ?? []);
      if (agents.length === 0) {
        throw new TemplateInstantiationError('Squad template has no agents');
      }
      validateAgentSpecs(agents);
      await this.assertQuotaForBatch(workspaceId, agents.length);

      const created: Agent[] = [];
      for (const a of agents) {
        try {
          // next-UX P4 (frame 08, fleet squad-grouping) — every agent from THIS squad instantiate
          // shares the template id as its squad id, so the fleet roster can group + label them by
          // squad. `squad_id` has no FK and `workspace_squads` is unpopulated, so the template id
          // (a uuid) is the stable, FE-resolvable group key (labelled via the template catalog).
          // Squad-only: the single-agent template path leaves squadId null.
          const req = { ...agentTemplateToCreateRequest(a, template.id), squadId: template.id };
          const agent = await this.materialise(req, userId, workspaceId);
          created.push(agent);
        } catch (err) {
          // Per-row failure — log and continue. The frontend reports the
          // delta (created.length vs agents.length) and surfaces failed names.
          this.logger.warn('Squad template agent create failed', {
            templateId: template.id,
            badge: a.badge,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      if (created.length === 0) {
        throw new TemplateInstantiationError(
          `Squad template ${template.id} produced no agents (all ${agents.length} creates failed)`,
        );
      }
      return { agents: created };
    }

    throw new TemplateInstantiationError(`Template kind "${template.kind}" cannot create agents`);
  }

  // Pre-flight quota check for batch creates. The route's requireQuota
  // middleware only gates one slot; a 16-agent squad on a workspace at 0/3
  // would slip past it and only fail on row 4. We compute the same effective
  // ceiling here and reject before any row is written.
  private async assertQuotaForBatch(workspaceId: WorkspaceId, count: number): Promise<void> {
    interface QuotaRow {
      quota_tier: TierName;
      quota_overrides: Record<string, unknown> | null;
    }
    // Read tier + overrides through the workspace's RLS context. The use case
    // runs inside the request's workspaceContext, so the GUC is bound.
    //
    // BUG-FIX (2026-05-25): tier is live-resolved from billing.subscription
    // (matching the platform `loadQuota` fix), not the cached workspace.
    // workspaces.quota_tier column. The cache went stale on direct DB writes
    // and on partial Stripe webhook syncs, leaving paid workspaces silently
    // capped at the free-tier max_agents=3 ceiling. The LEFT JOIN admits a
    // subscription row under the existing subscription_select RLS policy
    // (keyed to app.current_workspace, bound by workspaceContext above).
    const r = await this.db.query<QuotaRow>(
      `SELECT
         CASE
           WHEN s.plan_id = 'enterprise' AND s.status IN ('active','trialing') THEN 'enterprise'
           WHEN s.plan_id = 'pro'        AND s.status IN ('active','trialing') THEN 'pro'
           ELSE COALESCE(w.quota_tier, 'free')
         END                                       AS quota_tier,
         COALESCE(w.quota_overrides, '{}'::jsonb)  AS quota_overrides
       FROM workspace.workspaces w
       LEFT JOIN billing.subscription s ON s.workspace_id = w.id
       WHERE w.id = $1
       LIMIT 1`,
      [workspaceId],
    );
    const row = r.rows[0];
    if (!row) return; // workspace not visible — let downstream gates speak.
    const ceiling = getEffectiveQuota(row.quota_tier, row.quota_overrides as any, 'max_agents');
    if (typeof ceiling !== 'number') return; // unlimited
    const cur = await this.db.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM agent.agents WHERE workspace_id = $1`,
      [workspaceId],
    );
    const current = parseInt(cur.rows[0]?.n ?? '0', 10);
    if (current + count > ceiling) {
      throw new QuotaExceededError(ceiling, count, current);
    }
  }

  // Inner materialisation — used by both direct + template paths. Owns the
  // entity construction, model-tier gate, repo write, and optional runtime
  // provisioning.
  private async materialise(
    agentData: CreateAgentRequest,
    userId: UserId,
    workspaceId: WorkspaceId,
  ): Promise<Agent> {
    if (!agentData.name || !agentData.name.trim()) {
      throw new Error('Agent name is required');
    }

    // Defense-in-depth: agent.agents.role is VARCHAR(32) (mig 006) — the
    // operator-displayable label. The s2s /hire path already derives a clean
    // short label, but clamp here too so NO create path (UI, template override,
    // future caller) can 500 the column with an over-length role. Truncate, not
    // reject — a long title degrades to a short label.
    const role = agentData.role != null ? String(agentData.role).slice(0, 32) : null;

    const agent = new Agent({
      name: agentData.name.trim(),
      description: agentData.description || '',
      type: agentData.type || 'task',
      priority: agentData.priority || 'medium',
      ownerId: userId,
      workspaceId,
      config: agentData.config || {},
      tags: agentData.tags || [],
      skills: agentData.skills ?? [],
      status: 'active',
      role,
      squadId: agentData.squadId ?? null,
      engine: agentData.engine ?? null,
      model: agentData.model ?? null,
      // External-brain link (frame 22, A1). The schema's superRefine guarantees externalBindingId is
      // present when engine==='external', so a malformed pair never reaches here.
      externalBindingId: agentData.externalBindingId ?? null,
      grantedTools: agentData.grantedTools ?? null,
      persona: agentData.persona ?? {},
      // Canonical source is the top-level identityText (opened at the create boundary). Defense-in-depth:
      // a caller that embeds identity in persona.identity_text (the squad/roster harness pattern) still
      // persists — without this fallback its identity silently landed null (INCIDENT-2026-06-02).
      identityText:
        agentData.identityText
        ?? (typeof (agentData.persona as Record<string, unknown> | undefined)?.identity_text === 'string'
          ? ((agentData.persona as Record<string, unknown>).identity_text as string)
          : null),
    });

    const createdAgent = await this.agentRepository.create(agent);

    if (agentData.provisionSession) {
      if (!agentData.requestedBy) {
        throw new Error('requestedBy is required when provisionSession=true (WS11 §2.3 — runtime-api needs the originating human for audit)');
      }
      try {
        const session = await this.runtimeApi.createSession({
          agentId: createdAgent.id,
          workspaceId,
          requestedBy: agentData.requestedBy,
        });
        createdAgent.linkRuntimeSession(session.sessionId, session.containerId);
        await this.agentRepository.update(createdAgent);
        this.logger.info('Agent created + session provisioned', {
          id: createdAgent.id, sessionId: session.sessionId,
        });
      } catch (err) {
        if (err instanceof RuntimeProvisioningError) {
          this.logger.warn('Agent created but runtime provisioning failed', {
            id: createdAgent.id, error: err.message,
          });
        } else {
          throw err;
        }
      }
    }

    this.logger.info('Agent created', {
      id: createdAgent.id,
      name: createdAgent.name,
      type: createdAgent.type,
      role: createdAgent.role,
      engine: createdAgent.engine,
    });
    return createdAgent;
  }
}

// Belt-and-braces runtime check on the wire-provided `agents` overrides. The
// controller's Zod schema does the same thing, but the use case is also called
// from internal code paths (Nomik MCP tooling, future schedulers) that don't
// route through that gate.
function validateAgentSpecs(specs: ReadonlyArray<AgentTemplateSpec>): void {
  for (let i = 0; i < specs.length; i++) {
    const s = specs[i];
    if (!s || typeof s !== 'object') {
      throw new TemplateInstantiationError(`agents[${i}]: not an object`);
    }
    if (!s.badge || typeof s.badge !== 'string' || s.badge.trim().length < 2) {
      throw new TemplateInstantiationError(`agents[${i}].badge: required, min 2 chars`);
    }
    if (!s.role || typeof s.role !== 'string') {
      throw new TemplateInstantiationError(`agents[${i}].role: required string`);
    }
    if (!s.model || typeof s.model !== 'string') {
      throw new TemplateInstantiationError(`agents[${i}].model: required string`);
    }
    if (!['task', 'assistant', 'automation', 'monitor'].includes(s.type)) {
      throw new TemplateInstantiationError(`agents[${i}].type: must be task/assistant/automation/monitor`);
    }
    if (!Array.isArray(s.expertise)) {
      throw new TemplateInstantiationError(`agents[${i}].expertise: required string[]`);
    }
  }
}

// Project an AgentTemplateSpec onto a CreateAgentRequest. Used by both the
// single-agent and squad-loop paths so the field mapping stays in one place.
// Source of truth for: badge→name, role→description, model/engine ride at
// both the top-level fields AND in environment (the worker reads env;
// agents-api reads the top-level columns for routing).
function agentTemplateToCreateRequest(spec: AgentTemplateSpec, templateId: string): CreateAgentRequest {
  const environment: Record<string, string> = { AGENT_MODEL: spec.model, AGENT_ROLE: spec.role };
  if (spec.engine) environment.AGENT_ENGINE = spec.engine;
  // Identity-collapse Phase 2 (mig 021): persona JSONB shrinks to display +
  // standby fields. The 7 structured spec fields (personality/expertise/skills/
  // goals/constraints/contactFor/instructions) concat into identityText —
  // existing template authors keep working without re-authoring, and the worker
  // renders one cohesive identity block.
  const persona: AgentPersona = {
    name: spec.badge,
    role: spec.role,
    templateId,
  };
  return {
    name: spec.badge,
    description: spec.role,
    type: spec.type,
    tags: [templateId, ...spec.expertise].slice(0, 20),
    config: { environment },
    model: spec.model,
    engine: spec.engine,
    persona,
    identityText: composeIdentityFromSpec(spec),
  };
}

// Concat the legacy structured template fields into a single identity_text
// paragraph that the worker's renderPersona renders. Skips empty fields so
// minimal templates yield short identity_text.
function composeIdentityFromSpec(spec: AgentTemplateSpec): string {
  const parts: string[] = [];
  if (spec.personality?.traits?.length || spec.personality?.tone) {
    const traits = spec.personality?.traits?.filter(Boolean).join(', ') || '';
    const tone = spec.personality?.tone || '';
    parts.push(`Personality: ${[traits, tone && `Tone: ${tone}`].filter(Boolean).join('. ')}.`);
  }
  if (spec.expertise?.length) parts.push(`Expertise: ${spec.expertise.filter(Boolean).join(', ')}.`);
  if (spec.skills?.length) parts.push(`Skills: ${spec.skills.filter(Boolean).join(', ')}.`);
  if (spec.goals?.length) parts.push(`Goals: ${spec.goals.filter(Boolean).join(', ')}.`);
  if (spec.contactFor) parts.push(`Contact you for: ${spec.contactFor}.`);
  if (spec.instructions) parts.push(String(spec.instructions));
  return parts.join('\n');
}

// Single-agent template + caller overrides. The caller's explicit fields
// win on every dimension that AgentForm exposes — name, description, type,
// priority, tags, model, engine, persona, config. The template provides
// the defaults; overrides supersede when present.
//
// Earlier shape only honored a subset, which silently dropped user edits
// to model/engine/persona on a template-merge create — exactly the path
// the enriched AgentForm walks when the user picks a scaffold AND tweaks.
function mergeAgentTemplate(
  spec: AgentTemplateSpec,
  overrides: CreateAgentRequest,
  templateId: string,
): CreateAgentRequest {
  const base = agentTemplateToCreateRequest(spec, templateId);
  return {
    ...base,
    name: overrides.name?.trim() || base.name,
    description: overrides.description?.trim() || base.description,
    type: overrides.type ?? base.type,
    priority: overrides.priority ?? base.priority,
    tags: overrides.tags && overrides.tags.length > 0 ? overrides.tags : base.tags,
    role: overrides.role ?? base.role,
    squadId: overrides.squadId ?? base.squadId,
    engine: overrides.engine ?? base.engine,
    model: overrides.model ?? base.model,
    // Persona: if the caller provided ANY persona key, take theirs whole-
    // sale (they've seen the template's defaults in the form and made an
    // explicit decision). If empty, keep the template's authored persona.
    persona:
      overrides.persona && Object.keys(overrides.persona).length > 0
        ? overrides.persona
        : base.persona,
    // Identity-collapse Phase 2: overrides.identityText (explicit operator edit)
    // wins; otherwise inherit the template's composed identity.
    identityText: overrides.identityText ?? base.identityText,
    config: overrides.config ?? base.config,
    provisionSession: overrides.provisionSession,
    requestedBy: overrides.requestedBy,
  };
}
