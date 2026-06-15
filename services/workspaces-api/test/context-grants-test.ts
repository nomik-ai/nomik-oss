// F5/F6 Context Model — gate test:context-grants (CONTEXT-GENESIS-BUILD-DISPATCH §3 · F5/F6).
//
// Proves the ContextGrant + the §10.4 locks (CONTEXT-MODEL §5, §10.1 F5/F6, §10.4):
//   1. sub-agent ≤ parent — delegation attenuation NEVER widens (contexts ∩, dials floored).
//   2. effective — revoked / expired / empty grant projects NOTHING (fail-closed).
//   3. F6 egress clamp — an outbound is bounded to the NARROWEST in-scope context; special-category
//      (personal/sensitive) content NEVER egresses (§10.4-a).
//   4. §10.4-a action lock — a personal/sensitive context can NEVER drive a money/destructive action.
//   5. PROJECTION via grant — an agent's awareness IS its effective grant: it reaches the granted
//      client context, NOT personal (owner-only) nor an un-granted venture; REVOKE is instant.
//   6. §10.4-b — revoke QUARANTINES derived knowledge (flagged for "purge now", not silently deleted).
//   7. F5 access-log — every projection records who/which-agent saw which contexts (a RecordEvent).
//
//   node --import tsx test/context-grants-test.ts   (or: pnpm test:context-grants)

import pg from 'pg';
process.env.DATABASE_URL = process.env.RECORDS_TEST_DATABASE_URL || process.env.DATABASE_URL
  || 'postgresql://agentworkspace_app:postgres@localhost:15432/agentworkspace_auth';
const SUPER = process.env.SUPERUSER_DATABASE_URL
  || 'postgresql://agentworkspace:postgres@localhost:15432/agentworkspace_auth';

const logger = { info() {}, warn() {}, error() {}, debug() {} } as any;
let pass = 0, fail = 0;
const ok = (cond: boolean, msg: string, extra?: string) => {
  if (cond) { pass++; console.log('  ✓ ' + msg); }
  else { fail++; console.log('  ✗ ' + msg + (extra ? '  — ' + extra : '')); }
};

(async () => {
  const P = await import('@nomik/platform');
  const { attenuateGrant, grantWithin, isGrantEffective, clampEgress, specialCategoryBlocksAction } = P as any;
  const { Database } = P;
  const { ProjectContext } = await import('../src/modules/context/application/ProjectContext');
  const { ProjectContextUseCase } = await import('../src/modules/context/application/ProjectContextUseCase');
  const { PostgresProjectionReader } = await import('../src/modules/context/infrastructure/PostgresProjectionReader');
  const { PostgresContextRepository } = await import('../src/modules/context/infrastructure/PostgresContextRepository');
  const { PostgresContextGrantRepository } = await import('../src/modules/context/infrastructure/PostgresContextGrantRepository');
  const { PostgresRecordsRepository } = await import('../src/modules/records/infrastructure/PostgresRecordsRepository');
  const { SeedContextObjectTypes } = await import('../src/modules/context/application/SeedContextObjectTypes');
  const { AuditLogService } = await import('../src/modules/audit/AuditLogService');

  const OWNER = crypto.randomUUID(), AGENT = crypto.randomUUID(), SUB = crypto.randomUUID();

  // ════ 1. sub-agent ≤ parent (pure) ════
  console.log('\n# delegation attenuation (sub-agent ≤ parent)');
  {
    const parent = { id: 'p1', fromPrincipalId: OWNER, toScope: { kind: 'agent', id: AGENT }, parentGrantId: null, contexts: ['A', 'B'], depthCeiling: 'items', sensitivityCeiling: 'financial', actionCoupling: 'draft', expiresAt: null, revoked: false };
    const wide = attenuateGrant(parent, { toScopeId: SUB, contexts: ['A', 'B', 'C'], depthCeiling: 'facts', sensitivityCeiling: 'sensitive', actionCoupling: 'act' });
    ok(wide.contexts.length === 2 && wide.contexts.includes('A') && wide.contexts.includes('B') && !wide.contexts.includes('C'), 'a sub-agent requesting MORE contexts is clamped to the parent\'s (C dropped — never widens)');
    ok(wide.depthCeiling === 'items' && wide.sensitivityCeiling === 'financial' && wide.actionCoupling === 'draft', 'every requested-higher dial is floored to the parent');
    ok(grantWithin(wide, parent), 'grantWithin confirms the child ⊆ parent on every dial');
    const narrow = attenuateGrant(parent, { toScopeId: SUB, contexts: ['A'], depthCeiling: 'entities' });
    ok(narrow.contexts.length === 1 && narrow.depthCeiling === 'entities' && grantWithin(narrow, parent), 'a sub-agent CAN narrow below the parent');
    ok(attenuateGrant({ ...parent, revoked: true }, { toScopeId: SUB }).revoked, 'a revoked parent yields a revoked child');
  }

  // ════ 2. effective (fail-closed) ════
  console.log('\n# grant effectiveness (revoked/expired/empty → nothing)');
  {
    const g = { id: 'g', fromPrincipalId: OWNER, toScope: { kind: 'agent', id: AGENT }, parentGrantId: null, contexts: ['A'], depthCeiling: 'items', sensitivityCeiling: 'financial', actionCoupling: 'read-only', expiresAt: null, revoked: false };
    ok(isGrantEffective(g), 'a live grant is effective');
    ok(!isGrantEffective({ ...g, revoked: true }), 'a REVOKED grant is not effective');
    ok(!isGrantEffective({ ...g, expiresAt: new Date(Date.now() - 1000).toISOString() }), 'an EXPIRED grant is not effective');
    ok(!isGrantEffective({ ...g, contexts: [] }), 'an EMPTY-contexts grant is not effective (fail-closed)');
  }

  // ════ 3. F6 egress clamp ════
  console.log('\n# F6 egress clamp (narrowest context; special-category never egresses)');
  {
    const scope = [{ id: 'Acme', sensitivity: 'financial' }, { id: 'NW', sensitivity: 'normal' }, { id: 'Personal', sensitivity: 'personal' }];
    const toAcme = clampEgress(scope, 'Acme');
    ok(toAcme.allowedContexts.length === 1 && toAcme.allowedContexts[0] === 'Acme', 'an outbound TO Acme carries ONLY Acme content (no cross-context mixing)');
    ok(toAcme.blockedContexts.includes('Personal'), 'the personal context is blocked from the egress');
    const toPersonal = clampEgress(scope, 'Personal');
    ok(toPersonal.allowedContexts.length === 0, 'an outbound to a personal context carries NOTHING (§10.4-a — special-category never egresses)');
    const noTarget = clampEgress(scope);
    ok(noTarget.allowedContexts.length === 1 && noTarget.allowedContexts[0] === 'NW', 'no target → bounded to the narrowest sendable context (normal), personal blocked');
  }

  // ════ 4. §10.4-a action lock ════
  console.log('\n# §10.4-a action lock (special-category never drives money/destructive)');
  {
    ok(specialCategoryBlocksAction('personal', 'money'), 'a personal context can NEVER drive a money action');
    ok(specialCategoryBlocksAction('sensitive', 'destructive'), 'a sensitive context can NEVER drive a destructive action');
    ok(!specialCategoryBlocksAction('financial', 'money'), 'a financial context CAN drive a money action (gated, not hard-blocked)');
    ok(!specialCategoryBlocksAction('personal', 'data'), 'a personal context doesn\'t hard-block a non-consequential (data) action');
  }

  // ════ DB sections — grant-driven projection + revoke + quarantine + access-log ════
  const su = new pg.Client({ connectionString: SUPER });
  await su.connect();
  const createdCtx: string[] = [], createdRec: string[] = [], createdKn: string[] = [], createdGrant: string[] = [];
  const cleanup = async () => {
    if (createdGrant.length) await su.query(`DELETE FROM workspace.context_grant WHERE id = ANY($1::uuid[])`, [createdGrant]);
    if (createdKn.length) await su.query(`DELETE FROM workspace.knowledge_item WHERE id = ANY($1::uuid[])`, [createdKn]);
    if (createdCtx.length) await su.query(`DELETE FROM workspace.context WHERE id = ANY($1::uuid[])`, [createdCtx]);
    if (createdRec.length) await su.query(`DELETE FROM workspace.record WHERE id = ANY($1::uuid[])`, [createdRec]);
  };
  let wsRows = (await su.query(`SELECT id FROM workspace.workspaces ORDER BY created_at LIMIT 2`)).rows;
  if (wsRows.length < 2) {
    const owner = (await su.query(`INSERT INTO auth.users (email, display_name, password_hash) VALUES ('f5-grants-owner@test.local','F5 Owner','x') ON CONFLICT (email) DO UPDATE SET display_name=EXCLUDED.display_name RETURNING id`)).rows[0];
    for (let i = wsRows.length; i < 2; i++) {
      const id = crypto.randomUUID();
      await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [id]);
      await su.query(`INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1,$2,$3)`, [id, `f5-grants-${i}`, owner.id]);
    }
    await su.query(`SELECT set_config('app.current_workspace','',false)`);
    wsRows = (await su.query(`SELECT id FROM workspace.workspaces ORDER BY created_at LIMIT 2`)).rows;
  }
  const wsA = wsRows[0].id as string, wsB = wsRows[1].id as string;

  const db = new Database(undefined, logger);
  const ctxRepo = new PostgresContextRepository(db, logger);
  const records = new PostgresRecordsRepository(db, logger);
  const store = await import('../src/modules/context/infrastructure/PostgresGraphStore').then((m) => new m.PostgresGraphStore(db, logger));
  const grants = new PostgresContextGrantRepository(db, logger);
  const audit = new AuditLogService(db, logger);
  const uc = new ProjectContextUseCase(ctxRepo, new ProjectContext(new PostgresProjectionReader(db, logger), logger), grants, audit, logger);

  let ctxClient = '', ctxPersonal = '', ctxOther = '', rClient = '', knClient = '';

  try {
    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      await new SeedContextObjectTypes(records, logger).seed();
      ctxClient = (await ctxRepo.createContext({ kind: 'engagement', label: 'F5 Client', status: 'active', ownerPrincipalId: OWNER })).id;
      ctxPersonal = (await ctxRepo.createContext({ kind: 'personal', label: 'F5 Personal', status: 'active', sensitivityDefault: 'personal', ownerPrincipalId: OWNER })).id;
      ctxOther = (await ctxRepo.createContext({ kind: 'venture', label: 'F5 Other Venture', status: 'active', ownerPrincipalId: OWNER })).id;
      createdCtx.push(ctxClient, ctxPersonal, ctxOther);
      rClient = (await records.createRecord({ objectType: 'person', fields: { name: 'Client Contact' } })).id;
      createdRec.push(rClient);
      await ctxRepo.addMembership(rClient, ctxClient);
      const k = await db.query<{ id: string }>(
        `INSERT INTO workspace.knowledge_item (workspace_id, type, body, title, context_ids, status)
         VALUES (current_setting('app.current_workspace', true)::uuid, 'learning', 'client fact', 'client fact', $1::jsonb, 'active') RETURNING id`,
        [JSON.stringify([ctxClient])]);
      knClient = k.rows[0].id; createdKn.push(knClient);
    });

    // grant the agent {client, personal} — personal is owner-only so the agent should NOT see it
    let grantId = '';
    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      const g = await grants.createGrant({ fromPrincipalId: OWNER, toScope: { kind: 'agent', id: AGENT }, contexts: [ctxClient, ctxPersonal], sensitivityCeiling: 'sensitive', principalId: OWNER });
      grantId = g.id; createdGrant.push(grantId);
    });

    // ════ 5. PROJECTION via grant — reaches the client, not personal/other-venture ════
    console.log('\n# projection via grant (reaches client; not personal/other-venture)');
    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      const view = await uc.execute({ id: AGENT, type: 'agent' }, {}, { workspaceId: wsA });
      ok(view.contexts.includes(ctxClient), 'the agent reaches its GRANTED client context');
      ok(!view.contexts.includes(ctxPersonal), 'the agent does NOT reach the personal context — owner-only even though granted (§10.4-a)');
      ok(!view.contexts.includes(ctxOther), 'the agent does NOT reach the un-granted other venture');
      ok(view.clamp.contextsDropped.includes(ctxPersonal), 'the dropped personal context is recorded (legibility)');
    });

    // ════ 6. REVOKE is instant + §10.4-b quarantine ════
    console.log('\n# revoke instant + §10.4-b quarantine');
    let revokeResult: any = null;
    await db.runInWorkspace({ workspaceId: wsA }, async () => { revokeResult = await grants.revoke(grantId); });
    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      const after = await uc.execute({ id: AGENT, type: 'agent' }, {}, { workspaceId: wsA });
      ok(after.contexts.length === 0 && after.counts.entities === 0, 'after REVOKE the agent\'s awareness is empty — instantly (effective grants re-read live)');
    });
    ok(revokeResult && revokeResult.quarantinedKnowledge >= 1, 'revoke QUARANTINED the knowledge derived under the revoked contexts (§10.4-b)', `n=${revokeResult?.quarantinedKnowledge}`);
    const q = (await su.query(`SELECT quarantined_at FROM workspace.knowledge_item WHERE id = $1`, [knClient])).rows[0];
    ok(q && q.quarantined_at !== null, 'the client knowledge item is flagged quarantined (not silently deleted — "purge now" awaits the owner)');

    // ════ 7. sub-agent grant persists ⊆ parent ════
    console.log('\n# sub-agent grant persists ⊆ parent');
    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      const parent = await grants.createGrant({ fromPrincipalId: OWNER, toScope: { kind: 'agent', id: AGENT }, contexts: [ctxClient, ctxOther], depthCeiling: 'facts', principalId: OWNER });
      createdGrant.push(parent.id);
      const child = await grants.spawnAttenuated(parent.id, { toScopeId: SUB, contexts: [ctxClient, ctxOther, ctxPersonal], depthCeiling: 'facts' }, OWNER);
      if (child) createdGrant.push(child.id);
      ok(!!child && grantWithin(child, parent), 'the spawned sub-agent grant persists ⊆ its parent (the requested extra context was dropped)');
      ok(!!child && child.parentGrantId === parent.id, 'the sub-agent grant records its parent lineage');
    });

    // ════ 8. F5 access-log ════
    console.log('\n# F5 access-log (who saw what)');
    const logged = (await su.query(`SELECT count(*)::int n FROM workspace.workspace_audit_log WHERE workspace_id = $1 AND primitive = 'context.project'`, [wsA])).rows[0];
    ok(logged && Number(logged.n) >= 1, 'every projection wrote a context.project access-log row (who/agent saw which contexts)', `rows=${logged?.n}`);

    // ════ 9. RLS — context_grant is FORCE-RLS isolated per tenant (F5: human ≠ covert channel) ════
    console.log('\n# cross-workspace — context_grant isolation (FORCE-RLS)');
    let wsaGrantId = '';
    await db.runInWorkspace({ workspaceId: wsA }, async () => {
      const g = await grants.createGrant({ fromPrincipalId: OWNER, toScope: { kind: 'agent', id: AGENT }, contexts: [ctxClient], principalId: OWNER });
      wsaGrantId = g.id; createdGrant.push(g.id);
    });
    await db.runInWorkspace({ workspaceId: wsB }, async () => {
      ok((await grants.effectiveGrants(AGENT)).length === 0, 'wsB sees ZERO of wsA\'s grants for the same agent id (FORCE-RLS — the same agent in another tenant gets nothing)');
      ok((await grants.getGrant(wsaGrantId)) === null, 'wsB cannot GET wsA\'s grant by id (RLS)');
    });

    await cleanup();
  } finally {
    await db.close();
    await su.end();
  }

  console.log(`\n${fail ? '✗ FAIL' : '✓ PASS'} — ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
