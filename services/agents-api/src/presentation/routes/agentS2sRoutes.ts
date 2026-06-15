// 🔴 PRESENTATION LAYER — internal s2s router for agents-api.
import express, { Router } from 'express';
import { ApiResponse, Database, requireServiceAuth } from '@nomik/platform';
import { DIContainer, TYPES } from '@infrastructure/container/Container';
import type { StartAgentUseCase } from '@application/usecases/StartAgentUseCase';
import type { CreateAgentUseCase } from '@application/usecases/CreateAgentUseCase';
import type { AgentRepository } from '@domain/repositories/AgentRepository';
import type { RuntimeApiClient } from '@infrastructure/http/RuntimeApiClient';
import type { AgentId } from '@domain/entities/Agent';
import { pickHumanizedName } from '@domain/humanizedNames';

/** WS11 §2.3 — internal s2s router. Mounted by setupRoutes() BEFORE the user-auth
 *  router so Express's registration-order prefix-match reaches these handlers; if
 *  /api/agents catches /api/agents/_s2s/* first, every service-token request 401s
 *  via the user-auth chain (the dead-letter bug that hid the auto-hire flow).
 *
 *  Callers (pinned per-route — router-level requireServiceAuth would force one
 *  caller per router):
 *    - POST /lifecycle ← runtime-api   (container crash/idle/rebuild/evict)
 *    - POST /start     ← workspaces-api (WS2 Nomik reconciler re-fire)
 *    - POST /hire      ← runtime-api   (D-APPROVAL-HIRE auto-create on operator approve) */
export function createAgentS2sRoutes(container: DIContainer, bootLogger: { info: (msg: string, meta?: object) => void; error: (msg: string, meta?: object) => void }): Router {
    const s2sRouter = Router();

    s2sRouter.post(
      '/lifecycle',
      requireServiceAuth('runtime-api'),
      express.json(),
      (req, res) => {
        const { agentId, event } = req.body ?? {};
        bootLogger.info('s2s lifecycle event', { source: 'runtime-api', agentId, event });
        res.status(202).json(ApiResponse.success({ accepted: true, agentId, event }));
      },
    );

    // WS2 reconciler — workspaces-api re-fires start for a Nomik whose
    // runtime_session_id is still null after auto-start failed at create time.
    s2sRouter.post(
      '/start',
      requireServiceAuth('workspaces-api'),
      express.json(),
      async (req, res) => {
        const { agentId, workspaceId, requestedBy } = req.body ?? {};
        if (!agentId || !workspaceId || !requestedBy?.userId || !requestedBy?.displayName) {
          res.status(422).json(ApiResponse.problemDetails('bad-request', 'Bad Request', 422,
            's2s/start requires body.agentId, body.workspaceId, body.requestedBy.{userId,displayName}', req.path, { code: 'BAD_REQUEST' }));
          return;
        }
        try {
          const startUseCase = container.get<StartAgentUseCase>(TYPES.StartAgentUseCase);
          const dbConnection = container.get<Database>(TYPES.Database);
          const agent = await dbConnection.runInWorkspace({ workspaceId }, () =>
            startUseCase.execute({
              agentId,
              ownerId: requestedBy.userId,
              requestedBy: {
                userId: requestedBy.userId,
                displayName: requestedBy.displayName,
                email: requestedBy.email,
              },
              workspaceId,
            }),
          );
          res.status(202).json(ApiResponse.success({ accepted: true, agent: agent.toPublicData() }));
        } catch (err: any) {
          bootLogger.error('s2s start failed', { source: 'workspaces-api', agentId, workspaceId, err: err?.message });
          if (err?.name === 'AgentNotFoundError' || err?.code === 'AGENT_NOT_FOUND') {
            res.status(404).json(ApiResponse.problemDetails('agent-not-found', 'Agent Not Found', 404, err.message || 'agent not found', req.path, { code: 'AGENT_NOT_FOUND' }));
            return;
          }
          res.status(500).json(ApiResponse.problemDetails('s2s-start-failed', 'Agent Start Failed', 500, err?.message || 'start failed', req.path, { code: 'S2S_START_FAILED' }));
        }
      },
    );

    // D-APPROVAL-HIRE — auto-create + start agent when the operator approves a
    // hire-flagged approval. Closes the previous dead-letter gap (request_agent
    // wrote the approval, operator clicked Approve, but no code path actually
    // created the agent → "still no CFO has been hired" UX bug).
    s2sRouter.post(
      '/hire',
      requireServiceAuth('runtime-api'),
      express.json(),
      async (req, res) => {
        const { workspaceId, requestedBy, role, expertise, name, description } = req.body ?? {};
        if (!workspaceId || !role || !requestedBy?.userId || !requestedBy?.displayName) {
          res.status(422).json(ApiResponse.problemDetails('bad-request', 'Bad Request', 422,
            's2s/hire requires body.workspaceId, body.role, body.requestedBy.{userId,displayName}', req.path, { code: 'BAD_REQUEST' }));
          return;
        }
        try {
          const createUseCase = container.get<CreateAgentUseCase>(TYPES.CreateAgentUseCase);
          const dbConnection = container.get<Database>(TYPES.Database);
          // An agent is a TEAMMATE with a person-like NAME (Nomik, Kit, Sage…);
          // `role` is the displayed job TITLE. The seeded fleet + squad templates
          // already split them (badge=name, role=title). The runtime request_agent
          // hire path only carries a `role` (the discipline the squad needs), so:
          //   • `role` column ← a clean SHORT title derived from the role. The
          //     column is VARCHAR(32) (migration 006) — a label, not a job spec —
          //     so a verbose title ("Fullstack Developer (Frontend-leaning)") is
          //     word-boundary-truncated to a nice label ("Fullstack Developer")
          //     instead of 500-ing on the column bound (the prod S2S_HIRE_FAILED
          //     "value too long for type character varying(32)").
          //   • `name` ← a HUMANIZED name from a curated pool, collision-avoided
          //     against the workspace roster, so the teammate is "Max", not
          //     "Fullstack Developer". An explicit, real body.name (future
          //     callers) wins; a caller echoing the role as the name is ignored.
          // The FULL title rides `description` + `persona.contactFor` for context
          // and help-routing.
          const ROLE_MAX = 32;
          const sanitizeName = (raw: string): string => raw
            .replace(/[‐-―−]/g, '-')          // unicode dashes → ASCII hyphen
            .replace(/[^A-Za-z0-9 -]/g, ' ')   // other disallowed chars → space
            .replace(/\s+/g, ' ')
            .trim();
          const toLabel = (raw: string): string => {
            const clean = sanitizeName(raw);
            if (clean.length <= ROLE_MAX) return clean;
            // Over the cap. If the cut lands on a clean word break, take it whole;
            // otherwise back off to the last whole word — unless the first word
            // alone already fills the cap, in which case hard-cut.
            if (clean[ROLE_MAX] === ' ') return clean.slice(0, ROLE_MAX);
            const cut = clean.slice(0, ROLE_MAX);
            const sp = cut.lastIndexOf(' ');
            return (sp > 0 ? cut.slice(0, sp) : cut).replace(/[\s-]+$/, '').trim();
          };
          const fullRole = String(role).trim();
          const titleLabel = toLabel(role);
          const roleTitle = titleLabel.length >= 2 ? titleLabel : 'Member';
          // A real, distinct name from the caller wins; echoing the role as the
          // name is treated as "no name given" → auto-assign a humanized one.
          const explicitRaw = (typeof name === 'string' && name.trim()) ? name.trim() : '';
          const explicitName = explicitRaw && explicitRaw !== fullRole
            ? toLabel(explicitRaw)
            : '';
          const result = await dbConnection.runInWorkspace({ workspaceId }, async () => {
            let agentName = explicitName;
            if (agentName.length < 2) {
              // Humanized name, collision-avoided against the existing roster.
              // Runs inside the workspace RLS context bound by runInWorkspace.
              const existing = await dbConnection.query<{ name: string }>(
                'SELECT name FROM agent.agents WHERE workspace_id = $1',
                [workspaceId],
              );
              const taken = existing.rows.map((r) => r.name);
              agentName = pickHumanizedName(taken, taken.length);
            }
            return createUseCase.execute(
              {
                name: agentName,
                description: typeof description === 'string' && description.trim()
                  ? description.trim()
                  : `${fullRole}${Array.isArray(expertise) && expertise.length ? ` — ${expertise.slice(0, 5).join(', ')}` : ''}`,
                type: 'assistant',
                priority: 'medium',
                role: roleTitle,
                // First-class capability tags (migration 026) — the Workflow
                // agent_task selector resolves {skill:...} against these; same
                // source as the persona.expertise the roster surfaces.
                skills: Array.isArray(expertise) ? expertise.map(String) : [],
                // Mirror OracleSeeder persona shape so the worker's situation-header roster
                // surfaces the new agent on parity with hand-seeded fleet members.
                // `contactFor` keeps the FULL title so help-routing still matches on it.
                persona: {
                  name: agentName,
                  role: roleTitle,
                  ...(Array.isArray(expertise) && expertise.length ? { expertise } : {}),
                  contactFor: fullRole,
                } as any,
                // Provision the runtime session inline so the operator sees a live agent
                // the instant they approve — no second click required.
                provisionSession: true,
                requestedBy,
              },
              requestedBy.userId,
              workspaceId,
            );
          });
          const created = (result as { agents: Array<{ toPublicData?: () => unknown }> }).agents[0];
          res.status(201).json(ApiResponse.success({
            created: created?.toPublicData?.() ?? created,
          }));
        } catch (err: any) {
          bootLogger.error('s2s hire failed', { source: 'runtime-api', workspaceId, role, err: err?.message });
          res.status(500).json(ApiResponse.problemDetails('s2s-hire-failed', 'Agent Hire Failed', 500, err?.message || 'hire failed', req.path, { code: 'S2S_HIRE_FAILED' }));
        }
      },
    );

    // Runtime-identity reconciliation. Nomik runs whatever NOMIK_ORACLE_*
    // env on the runtime-api host resolves to, but the agents.{engine,model}
    // columns carry the seed-time placeholder (`claude` / `claude-sonnet-4-6`
    // — see OracleSeeder.ts:65). On every Oracle sandbox spawn, runtime-api
    // POSTs the actually-resolved pair here and the repo's idempotent UPDATE
    // closes the drift. No-op when already in sync.
    s2sRouter.post(
      '/runtime-config',
      requireServiceAuth('runtime-api'),
      express.json(),
      async (req, res) => {
        const { agentId, workspaceId, engine, model, provider } = req.body ?? {};
        if (!agentId || !workspaceId || !engine || !model) {
          res.status(422).json(ApiResponse.problemDetails('bad-request', 'Bad Request', 422,
            's2s/runtime-config requires body.{agentId, workspaceId, engine, model}', req.path, { code: 'BAD_REQUEST' }));
          return;
        }
        if (typeof engine !== 'string' || typeof model !== 'string') {
          res.status(422).json(ApiResponse.problemDetails('bad-request', 'Bad Request', 422,
            'engine and model must be strings', req.path, { code: 'BAD_REQUEST' }));
          return;
        }
        // LLM-INTEGRATION-UNIFIED — optional per-agent LLM connector pin, persisted
        // into agent.persona.provider so it survives respawn. Ignored unless a string.
        const providerPin = typeof provider === 'string' ? provider : undefined;
        try {
          const agentRepository = container.get<AgentRepository>(TYPES.AgentRepository);
          const dbConnection = container.get<Database>(TYPES.Database);
          const changed = await dbConnection.runInWorkspace({ workspaceId }, () =>
            agentRepository.reconcileRuntimeIdentity(agentId as AgentId, engine, model, providerPin),
          );
          res.status(200).json(ApiResponse.success({ changed }));
        } catch (err: any) {
          bootLogger.error('s2s runtime-config failed', {
            source: 'runtime-api', agentId, workspaceId, engine, model, err: err?.message,
          });
          res.status(500).json(ApiResponse.problemDetails('s2s-runtime-config-failed', 'Runtime Config Reconcile Failed', 500, err?.message || 'reconcile failed', req.path, { code: 'S2S_RUNTIME_CONFIG_FAILED' }));
        }
      },
    );

    // ── Oracle fleet-management surface (NomiOracle "full tool belt") ──────────
    // The Oracle (kind='oracle') curates the fleet via its MCP tools; the MCP
    // layer enforces Oracle-only authority (mcp-agent-server isOracle()), then
    // proxies through runtime-api (which owns the Docker/NATS teardown) to these
    // s2s routes. agents-api owns the agent schema, so the durable column/persona
    // writes + the row drop happen HERE under the workspace's RLS context.

    // POST /profile — rename (name) / retitle (role). Updates the queryable
    // columns AND mirrors name/role into persona JSONB (Agent.editIdentity), so
    // console UI + recreate-env (columns) and the live peer registry (persona)
    // converge. runtime-api fires the persona.updated hot-reload after this
    // returns so the running worker re-renders without a recreate.
    s2sRouter.post(
      '/profile',
      requireServiceAuth('runtime-api'),
      express.json(),
      async (req, res) => {
        const { agentId, workspaceId, name, role, reason, actorAgentId } = req.body ?? {};
        if (!agentId || !workspaceId || (name === undefined && role === undefined)) {
          res.status(422).json(ApiResponse.problemDetails('bad-request', 'Bad Request', 422,
            's2s/profile requires body.{agentId, workspaceId} and at least one of {name, role}', req.path, { code: 'BAD_REQUEST' }));
          return;
        }
        try {
          const agentRepository = container.get<AgentRepository>(TYPES.AgentRepository);
          const dbConnection = container.get<Database>(TYPES.Database);
          const updated = await dbConnection.runInWorkspace({ workspaceId }, async () => {
            const agent = await agentRepository.findById(agentId as AgentId);
            if (!agent) return null;
            const before = { ...agent.persona };
            agent.editIdentity({
              ...(typeof name === 'string' ? { name } : {}),
              ...(typeof role === 'string' ? { role } : {}),
            });
            const saved = await agentRepository.update(agent);
            // Best-effort persona-edit audit (same log the persona PATCH writes) —
            // a failure here must not fail the rename/retitle.
            try {
              await dbConnection.query(
                `INSERT INTO agent.persona_change_log (workspace_id, agent_id, actor_kind, actor_id, op, patch, before, after, reason)
                 VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8::jsonb, $9)`,
                [
                  workspaceId, agentId, 'agent',
                  typeof actorAgentId === 'string' && actorAgentId ? actorAgentId : agentId,
                  'merge',
                  JSON.stringify({ ...(typeof name === 'string' ? { name: saved.name } : {}), ...(typeof role === 'string' ? { role: saved.role } : {}) }),
                  JSON.stringify(before), JSON.stringify(saved.persona),
                  typeof reason === 'string' ? reason.slice(0, 500) : null,
                ],
              );
            } catch (auditErr: any) {
              bootLogger.error('s2s profile — audit insert failed (non-blocking)', { agentId, err: auditErr?.message });
            }
            return saved;
          });
          if (!updated) {
            res.status(404).json(ApiResponse.problemDetails('agent-not-found', 'Agent Not Found', 404, 'agent not found in this workspace', req.path, { code: 'AGENT_NOT_FOUND' }));
            return;
          }
          bootLogger.info('s2s profile updated', { source: 'runtime-api', agentId, workspaceId, name: updated.name, role: updated.role });
          res.status(200).json(ApiResponse.success({ agent: updated.toPublicData() }));
        } catch (err: any) {
          // Domain validation (bad name / empty role) → 400, not 500.
          if (typeof err?.message === 'string' && /invalid agent (name|role)/i.test(err.message)) {
            res.status(422).json(ApiResponse.problemDetails('validation-failed', 'Validation Failed', 422, err.message, req.path, { code: 'VALIDATION_FAILED' }));
            return;
          }
          bootLogger.error('s2s profile failed', { source: 'runtime-api', agentId, workspaceId, err: err?.message });
          res.status(500).json(ApiResponse.problemDetails('s2s-profile-failed', 'Agent Profile Update Failed', 500, err?.message || 'profile update failed', req.path, { code: 'S2S_PROFILE_FAILED' }));
        }
      },
    );

    // POST /lifecycle-state — stop | start | standby | wake at the DATA level
    // (status column + session). runtime-api additionally drives the live worker
    // quiesce (control standby/wake) for the reversible pair; `stop` releases the
    // session here (terminate + status=stopped) and `start` re-provisions it.
    s2sRouter.post(
      '/lifecycle-state',
      requireServiceAuth('runtime-api'),
      express.json(),
      async (req, res) => {
        const { agentId, workspaceId, action, requestedBy } = req.body ?? {};
        const ACTIONS = new Set(['stop', 'start', 'standby', 'wake']);
        if (!agentId || !workspaceId || !ACTIONS.has(action)) {
          res.status(422).json(ApiResponse.problemDetails('bad-request', 'Bad Request', 422,
            "s2s/lifecycle-state requires body.{agentId, workspaceId} and action ∈ {stop,start,standby,wake}", req.path, { code: 'BAD_REQUEST' }));
          return;
        }
        if (action === 'start' && (!requestedBy?.userId || !requestedBy?.displayName)) {
          res.status(422).json(ApiResponse.problemDetails('bad-request', 'Bad Request', 422,
            's2s/lifecycle-state action=start requires body.requestedBy.{userId, displayName}', req.path, { code: 'BAD_REQUEST' }));
          return;
        }
        try {
          const agentRepository = container.get<AgentRepository>(TYPES.AgentRepository);
          const dbConnection = container.get<Database>(TYPES.Database);
          const runtimeApiClient = container.get<RuntimeApiClient>(TYPES.RuntimeApiClient);

          if (action === 'start') {
            const startUseCase = container.get<StartAgentUseCase>(TYPES.StartAgentUseCase);
            const agent = await dbConnection.runInWorkspace({ workspaceId }, async () => {
              const a = await agentRepository.findById(agentId as AgentId);
              if (!a) return null;
              return startUseCase.execute({
                agentId: agentId as AgentId,
                ownerId: a.ownerId,
                requestedBy: { userId: requestedBy.userId, displayName: requestedBy.displayName, email: requestedBy.email },
                workspaceId,
              });
            });
            if (!agent) { res.status(404).json(ApiResponse.problemDetails('agent-not-found', 'Agent Not Found', 404, 'agent not found', req.path, { code: 'AGENT_NOT_FOUND' })); return; }
            res.status(200).json(ApiResponse.success({ agentId, status: agent.status }));
            return;
          }

          const updated = await dbConnection.runInWorkspace({ workspaceId }, async () => {
            const agent = await agentRepository.findById(agentId as AgentId);
            if (!agent) return null;
            if (action === 'stop') {
              // Mirror the backoffice force-stop: terminate is best-effort — a
              // stuck container must not strand the row in a running state.
              try {
                await runtimeApiClient.terminateAllSessionsForAgent(agent.id);
              } catch (termErr: any) {
                bootLogger.error('s2s lifecycle stop — terminate failed (stopping anyway)', { agentId, err: termErr?.message });
              }
              agent.stop();
              agent.clearRuntimeSession();
            } else if (action === 'standby') {
              agent.rest();
            } else {
              agent.wake();
            }
            return agentRepository.update(agent);
          });
          if (!updated) { res.status(404).json(ApiResponse.problemDetails('agent-not-found', 'Agent Not Found', 404, 'agent not found', req.path, { code: 'AGENT_NOT_FOUND' })); return; }
          bootLogger.info('s2s lifecycle-state', { source: 'runtime-api', agentId, workspaceId, action, status: updated.status });
          res.status(200).json(ApiResponse.success({ agentId, status: updated.status }));
        } catch (err: any) {
          // Known domain transition messages → 409; anything else stays generic 500.
          if (typeof err?.message === 'string' && /cannot (wake|start) agent in error state/i.test(err.message)) {
            res.status(409).json(ApiResponse.problemDetails('invalid-transition', 'Invalid Transition', 409, err.message, req.path, { code: 'INVALID_TRANSITION' }));
            return;
          }
          bootLogger.error('s2s lifecycle-state failed', { source: 'runtime-api', agentId, workspaceId, action, err: err?.message });
          res.status(500).json(ApiResponse.problemDetails('s2s-lifecycle-failed', 'Agent Lifecycle Change Failed', 500, err?.message || 'lifecycle change failed', req.path, { code: 'S2S_LIFECYCLE_FAILED' }));
        }
      },
    );

    // POST /delete — DROP the agent.agents row. runtime-api has already torn down
    // the sandbox (container/sessions/host-dir/NATS) via forgetAgent before
    // calling this, so this is purely the durable-record removal. Hard delete:
    // cost_event / message_log / audit_log rows referencing agent_id are orphaned
    // (no cross-schema FK — services are intentionally decoupled), same trade-off
    // the backoffice delete accepts.
    s2sRouter.post(
      '/delete',
      requireServiceAuth('runtime-api'),
      express.json(),
      async (req, res) => {
        const { agentId, workspaceId } = req.body ?? {};
        if (!agentId || !workspaceId) {
          res.status(422).json(ApiResponse.problemDetails('bad-request', 'Bad Request', 422, 's2s/delete requires body.{agentId, workspaceId}', req.path, { code: 'BAD_REQUEST' }));
          return;
        }
        try {
          const agentRepository = container.get<AgentRepository>(TYPES.AgentRepository);
          const dbConnection = container.get<Database>(TYPES.Database);
          const deleted = await dbConnection.runInWorkspace({ workspaceId }, () =>
            agentRepository.delete(agentId as AgentId),
          );
          if (!deleted) {
            res.status(404).json(ApiResponse.problemDetails('agent-not-found', 'Agent Not Found', 404, 'agent not found in this workspace', req.path, { code: 'AGENT_NOT_FOUND' }));
            return;
          }
          bootLogger.info('s2s agent deleted', { source: 'runtime-api', agentId, workspaceId });
          res.status(200).json(ApiResponse.success({ agentId, deleted: true }));
        } catch (err: any) {
          bootLogger.error('s2s delete failed', { source: 'runtime-api', agentId, workspaceId, err: err?.message });
          res.status(500).json(ApiResponse.problemDetails('s2s-delete-failed', 'Agent Delete Failed', 500, err?.message || 'delete failed', req.path, { code: 'S2S_DELETE_FAILED' }));
        }
      },
    );

    return s2sRouter;
}
