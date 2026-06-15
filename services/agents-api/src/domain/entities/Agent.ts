// 🔵 DOMAIN LAYER - Agent Entity with Business Rules

import { v4 as uuidv4 } from 'uuid';

export type AgentId = string & { readonly __brand: 'AgentId' };
export type UserId = string & { readonly __brand: 'UserId' };
export type WorkspaceId = string & { readonly __brand: 'WorkspaceId' };

// 'resting' = standby/wake first-class state (migration 006 expanded the CHECK).
// 'retired' = stopped + role gone; the row stays for audit, the session is released.
export type AgentStatus = 'active' | 'paused' | 'stopped' | 'error' | 'resting' | 'retired';
export type AgentType = 'task' | 'assistant' | 'automation' | 'monitor';
export type AgentPriority = 'low' | 'medium' | 'high' | 'critical';
// WS7 fleet identity. role is free-form (oracle|lead|member|…) — the registry pins
// per-role capability projection. engine is the SDK lane the worker runs.
export type AgentRole = 'oracle' | 'lead' | 'member' | string;
export type AgentEngine = 'claude' | 'codex' | 'gemini' | string;

// Identity-collapse Phase 1 (mig 020): typed enum that replaces the
// quadruple-ontology Nomik detection. Every layer reads agent.kind:
//   oracle       — workspace capability oracle (was 'oracle'). Schema-enforced
//                  single-per-workspace via partial UNIQUE on (workspace_id) WHERE kind='oracle'.
//   orchestrator — reserved for the structure-role tier (lead/manager/principal).
//                  NOT backfilled in Phase 1.
//   specialist   — default IC.
// `role` stays as the operator-displayable label.
export type AgentKind = 'oracle' | 'specialist' | 'orchestrator';

export interface AgentConfig {
  readonly maxExecutions?: number;
  readonly timeout?: number;
  readonly retryAttempts?: number;
  readonly memoryLimit?: string;
  readonly environment?: Record<string, any>;
}

// Free-form persona blob the worker reads (name/role/expertise/contactFor/instructions/…).
// Schema is intentionally loose — see OracleSeeder + the engineering template for shape.
export type AgentPersona = Record<string, unknown>;

export interface AgentData {
  readonly id?: AgentId;
  readonly name: string;
  readonly description?: string;
  readonly type?: AgentType;
  readonly status?: AgentStatus;
  readonly priority?: AgentPriority;
  readonly ownerId: UserId;
  // WS-ISO: the agent is workspace-scoped (D7/D8); workspaceId is the tenant boundary
  // and is set once at creation from the request's active workspace context. Required.
  readonly workspaceId: WorkspaceId;
  readonly config?: AgentConfig;
  readonly tags?: string[];
  // First-class, queryable capability tags (migration 026). Distinct from `tags`
  // (free-form UI labels): `skills` is what the Workflow agent_task selector
  // resolves against (skills && ARRAY[...]). Populated from `expertise` at hire.
  readonly skills?: string[];
  readonly lastExecution?: Date;
  readonly runtimeSessionId?: string | null;
  readonly runtimeContainerId?: string | null;
  // WS7 fleet identity. All nullable so legacy rows + non-Nomik agents stay
  // valid; the worker reads `persona` and the registry projects by `role`.
  readonly role?: AgentRole | null;
  readonly squadId?: string | null;
  // next-UX P4 (frame 22) — external-brain link (mig 030). `externalBindingId` points at a
  // workspace.external_agent binding (the off-sandbox endpoint); `grantedTools` snapshots the
  // reach it was granted. Both NULL for in-sandbox agents; set by the engine:'external' projection.
  readonly externalBindingId?: string | null;
  readonly grantedTools?: string[] | null;
  readonly engine?: AgentEngine | null;
  readonly model?: string | null;
  readonly persona?: AgentPersona | null;
  // Identity-collapse Phase 1: schema-canonical type discriminator. Defaults to
  // 'specialist' at the DB layer (mig 020) when omitted by callers.
  readonly kind?: AgentKind;
  // Identity-collapse Phase 2 (mig 021): the operator-editable identity text.
  // Replaces the collapsed persona fields (personality/expertise/skills/goals/
  // constraints/contactFor/instructions). NULL → force-re-edit for specialists;
  // Oracles auto-recover via the migration's OracleSeeder-canonical backfill.
  readonly identityText?: string | null;
  // Identity-collapse Phase 2 (mig 021): optimistic-concurrency token.
  // Bumped by the persona PATCH path (P2b) on every write — operators using
  // If-Match catch silent UI-vs-MCP clobbers.
  readonly personaVersion?: number;
  readonly createdAt?: Date;
  readonly updatedAt?: Date;
}

export class Agent {
  public readonly id: AgentId;
  public name: string;
  public description: string;
  public readonly type: AgentType;
  public status: AgentStatus;
  public priority: AgentPriority;
  public readonly ownerId: UserId;
  public readonly workspaceId: WorkspaceId;
  public config: AgentConfig;
  public tags: string[];
  public skills: string[];
  public lastExecution: Date | null;
  // WS1 Phase 3 — link to the live runtime session (set when the control plane provisions a real
  // container, cleared on stop). Logical cross-DB refs to sandbox_service; never an FK.
  public runtimeSessionId: string | null;
  public runtimeContainerId: string | null;
  // WS7 — fleet identity (migration 006). The persona drives the worker; role
  // pins the registry's per-actor capability projection.
  public role: AgentRole | null;
  public squadId: string | null;
  // next-UX P4 (frame 22, mig 030) — external-brain link. NULL for in-sandbox agents.
  public externalBindingId: string | null;
  public grantedTools: string[] | null;
  public engine: AgentEngine | null;
  public model: string | null;
  public persona: AgentPersona;
  public kind: AgentKind;
  public identityText: string | null;
  public personaVersion: number;
  public readonly createdAt: Date;
  public updatedAt: Date;

  constructor(data: AgentData) {
    this.validateRequiredFields(data);

    this.id = data.id || (uuidv4() as AgentId);
    this.name = data.name.trim();
    this.description = data.description?.trim() || '';
    this.type = data.type || 'task';
    this.status = data.status || 'active';
    this.priority = data.priority || 'medium';
    this.ownerId = data.ownerId;
    this.workspaceId = data.workspaceId;
    this.config = data.config || {};
    this.tags = data.tags || [];
    this.skills = data.skills ?? [];
    this.lastExecution = data.lastExecution || null;
    this.runtimeSessionId = data.runtimeSessionId ?? null;
    this.runtimeContainerId = data.runtimeContainerId ?? null;
    this.role = data.role ?? null;
    this.squadId = data.squadId ?? null;
    this.externalBindingId = data.externalBindingId ?? null;
    this.grantedTools = data.grantedTools ?? null;
    this.engine = data.engine ?? null;
    this.model = data.model ?? null;
    this.persona = data.persona ?? {};
    // If caller omitted kind, infer from role='oracle' so seed paths that pre-date
    // mig 020 still produce a correctly-typed Oracle. New code MUST set kind explicitly.
    this.kind = data.kind ?? (data.role === 'oracle' ? 'oracle' : 'specialist');
    this.identityText = data.identityText ?? null;
    this.personaVersion = data.personaVersion ?? 1;
    this.createdAt = data.createdAt || new Date();
    this.updatedAt = data.updatedAt || new Date();
  }

  // WS7 §2.4 — retire stops the session and marks the row historical. Org-change
  // gate (capability registry) is enforced at the route layer; this is the state
  // transition itself.
  public retire(): void {
    this.status = 'retired';
    this.runtimeSessionId = null;
    this.runtimeContainerId = null;
    this.updatedAt = new Date();
  }

  // WS7 — standby/wake. `rest()` parks an agent without releasing identity; `wake()`
  // brings it back so a freshly-provisioned session can re-link. The session id is
  // intentionally not cleared on rest — the runtime gateway may keep the channel
  // active while the worker quiesces.
  public rest(): void {
    this.status = 'resting';
    this.updatedAt = new Date();
  }

  public wake(): void {
    if (this.status === 'error') {
      throw new Error('Cannot wake agent in error state');
    }
    this.status = 'active';
    this.updatedAt = new Date();
  }

  private validateRequiredFields(data: AgentData): void {
    if (!data.name || !data.name.trim()) {
      throw new Error('Agent name is required');
    }

    if (!Agent.isValidName(data.name)) {
      throw new Error('Agent name must be 2-100 characters and contain only letters, numbers, spaces, and hyphens');
    }

    if (!data.ownerId) {
      throw new Error('Owner ID is required');
    }

    if (!data.workspaceId) {
      throw new Error('Workspace ID is required (agents are workspace-scoped)');
    }
  }

  public static isValidName(name: string): boolean {
    if (!name || typeof name !== 'string') return false;
    const trimmed = name.trim();
    return trimmed.length >= 2 &&
           trimmed.length <= 100 &&
           /^[a-zA-Z0-9\s\-_]+$/.test(trimmed);
  }

  public updateName(newName: string): void {
    if (!Agent.isValidName(newName)) {
      throw new Error('Invalid agent name');
    }
    this.name = newName.trim();
    this.updatedAt = new Date();
  }

  public updateDescription(newDescription: string): void {
    this.description = newDescription.trim();
    this.updatedAt = new Date();
  }

  public updateConfig(newConfig: Partial<AgentConfig>): void {
    this.config = { ...this.config, ...newConfig };
    this.updatedAt = new Date();
  }

  // Machine-routing skills array (agents.skills TEXT[], mig 026). Validates the
  // same bounds as createAgentSchema (≤64 entries, each a 1–64-char string) +
  // trims/dedupes, so the edit path can't write a malformed array. Throws a
  // domain validation error (→ 422 at the controller) on a bad shape.
  public updateSkills(newSkills: string[]): void {
    if (!Array.isArray(newSkills)) {
      throw new Error('Invalid skills: expected an array of strings');
    }
    const cleaned: string[] = [];
    const seen = new Set<string>();
    for (const raw of newSkills) {
      if (typeof raw !== 'string') throw new Error('Invalid skills: each skill must be a string');
      const s = raw.trim();
      if (!s) continue;
      if (s.length > 64) throw new Error('Invalid skills: each skill must be 64 characters or fewer');
      if (seen.has(s.toLowerCase())) continue;
      seen.add(s.toLowerCase());
      cleaned.push(s);
    }
    if (cleaned.length > 64) throw new Error('Invalid skills: at most 64 skills');
    this.skills = cleaned;
    this.updatedAt = new Date();
  }

  // `role` is the operator-displayable job TITLE — VARCHAR(32) in the DB
  // (migration 006), a short label not a job spec. A verbose title is
  // word-boundary-truncated to a clean label instead of 500-ing on the column
  // bound (the same shape the s2s hire path uses for `role`).
  private static readonly ROLE_MAX = 32;
  public static toRoleLabel(raw: string): string {
    const clean = String(raw)
      .replace(/[‐-―−]/g, '-')          // unicode dashes → ASCII hyphen
      .replace(/[^A-Za-z0-9 -]/g, ' ')   // other disallowed chars → space
      .replace(/\s+/g, ' ')
      .trim();
    if (clean.length <= Agent.ROLE_MAX) return clean;
    if (clean[Agent.ROLE_MAX] === ' ') return clean.slice(0, Agent.ROLE_MAX);
    const cut = clean.slice(0, Agent.ROLE_MAX);
    const sp = cut.lastIndexOf(' ');
    return (sp > 0 ? cut.slice(0, sp) : cut).replace(/[\s-]+$/, '').trim();
  }

  // Oracle-directed profile edit (rename / retitle). Updates the queryable
  // `name`/`role` columns AND mirrors them into the persona JSONB so the
  // worker's AGENT_REGISTRY projection + system-prompt re-render stay in sync
  // on the next hot-reload — the columns are the durable record (console UI,
  // recreate env), persona.{name,role} is what peers read live. Throws on an
  // invalid name (entity regex) or an empty post-sanitise role.
  public editIdentity(input: { name?: string; role?: string }): void {
    if (input.name !== undefined) {
      this.updateName(input.name); // validates the 2–100 name regex
      this.persona = { ...this.persona, name: this.name };
    }
    if (input.role !== undefined) {
      const label = Agent.toRoleLabel(input.role);
      if (label.length < 2) {
        throw new Error('Invalid agent role (needs at least 2 usable characters)');
      }
      this.role = label;
      this.persona = { ...this.persona, role: label };
    }
    this.updatedAt = new Date();
  }

  public start(): void {
    if (this.status === 'error') {
      throw new Error('Cannot start agent in error state');
    }
    this.status = 'active';
    this.updatedAt = new Date();
  }

  public stop(): void {
    this.status = 'stopped';
    this.updatedAt = new Date();
  }

  public updateLastExecution(): void {
    this.lastExecution = new Date();
    this.updatedAt = new Date();
  }

  public linkRuntimeSession(sessionId: string, containerId?: string | null): void {
    this.runtimeSessionId = sessionId;
    this.runtimeContainerId = containerId ?? null;
    this.updatedAt = new Date();
  }

  public clearRuntimeSession(): void {
    this.runtimeSessionId = null;
    this.runtimeContainerId = null;
    this.updatedAt = new Date();
  }

  public toPublicData() {
    return {
      id: this.id,
      name: this.name,
      description: this.description,
      type: this.type,
      status: this.status,
      priority: this.priority,
      workspaceId: this.workspaceId,
      config: this.config,
      tags: this.tags,
      skills: this.skills,
      lastExecution: this.lastExecution?.toISOString() || null,
      runtimeSessionId: this.runtimeSessionId,
      runtimeContainerId: this.runtimeContainerId,
      role: this.role,
      squadId: this.squadId,
      externalBindingId: this.externalBindingId,
      grantedTools: this.grantedTools,
      engine: this.engine,
      model: this.model,
      // 🧭 AUTO MODEL ROUTING — project the per-agent routing choice for the FE selector + read-back.
      // modelMode is the 3-way (auto/eco/fixed); autoModel is the legacy boolean kept for back-compat.
      // See docs/specs/AUTO-MODEL-ROUTING.md.
      autoModel: (this.persona as { autoModel?: boolean } | null | undefined)?.autoModel,
      modelMode: ((this.persona as { modelMode?: string } | null | undefined)?.modelMode
        ?? ((this.persona as { autoModel?: boolean } | null | undefined)?.autoModel === false ? 'fixed' : 'auto')) as 'auto' | 'eco' | 'fixed',
      persona: this.persona,
      kind: this.kind,
      identityText: this.identityText,
      personaVersion: this.personaVersion,
      createdAt: this.createdAt.toISOString(),
      updatedAt: this.updatedAt.toISOString()
    };
  }
}