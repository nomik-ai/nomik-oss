#!/usr/bin/env tsx
// Live smoke: AgentJwtMinter against the dev DB. Proves mig 152's SECURITY
// DEFINER wrapper returns the (principal_id, role) row under the
// agentworkspace_app role with no app.current_principal set — exactly the
// posture the runtime-api session-create background path runs under.
//
// Pre-fix: identity.principals RLS filters every row → minter returns null →
// AGENT_API_TOKEN env empty → squad MCP child dies on spawn → agents see
// tools=26 (deferred catalog only) instead of the full 75+. Post-fix: mint
// succeeds, payload carries the agent principal + capability set.
//
// Run from services/runtime-api:
//   pnpm exec tsx test/jwt-minter-live-smoke.ts

import { Database } from '@nomik/platform';
import { AgentJwtMinter } from '../src/infrastructure/auth/AgentJwtMinter';
import { createLogger, transports } from 'winston';

// App-role pool — exactly the posture AgentJwtMinter runs under in production.
// Looking up the Oracle agentId requires superuser (agent.agents is RLS-scoped)
// — that's done via a separate one-shot pg client below, then handed to the
// minter, which runs against the app role + SECDEF wrapper.
const appUrl = process.env.DATABASE_URL
  || 'postgresql://agentworkspace_app:postgres@localhost:15432/agentworkspace_auth';
const superUrl = process.env.SUPERUSER_DATABASE_URL
  || 'postgresql://agentworkspace:postgres@localhost:15432/agentworkspace_auth';
const m = appUrl.match(/postgresql:\/\/([^:]+):([^@]+)@([^:]+):(\d+)\/(.+)$/);
if (!m) throw new Error('bad DATABASE_URL');
const logger = createLogger({ level: 'warn', transports: [new transports.Console({ silent: true })] });
const db = new Database({
  host: m[3], port: Number(m[4]), database: m[5], username: m[1], password: m[2],
}, logger);

const decodeJwtPayload = (token: string): Record<string, unknown> => {
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('not a JWT');
  const json = Buffer.from(parts[1], 'base64url').toString('utf8');
  return JSON.parse(json) as Record<string, unknown>;
};

const main = async () => {
  await db.connect();
  const minter = new AgentJwtMinter(db);

  // Look up a Oracle agent id via superuser (RLS on agent.agents would hide
  // them from the app role with no current_principal set — exactly the bug
  // mig 152 closes for principals_select).
  const { Pool } = await import('pg');
  const superPool = new Pool({ connectionString: superUrl });
  const r = await superPool.query<{ id: string; workspace_id: string; name: string }>(
    `SELECT id, workspace_id, name
       FROM agent.agents
      WHERE role = 'oracle'
      ORDER BY created_at
      LIMIT 1`
  );
  await superPool.end();
  const row = r.rows[0];
  if (!row) throw new Error('no Oracle agent in DB');

  const minted = await minter.mintForAgent(row.id, row.workspace_id, row.name);
  if (!minted) throw new Error('minter returned null — SECDEF fix did not land');
  const { token, principalId } = minted;
  if (!principalId) throw new Error('minter returned no principalId');

  const payload = decodeJwtPayload(token);
  const caps = Array.isArray(payload.capabilities) ? (payload.capabilities as string[]) : [];

  console.log('agent.id            ', row.id);
  console.log('agent.workspace_id  ', row.workspace_id);
  console.log('token (head)        ', token.slice(0, 40) + '…');
  console.log('payload.aud         ', payload.aud);
  console.log('payload.iss         ', payload.iss);
  console.log('payload.principalType', payload.principalType);
  console.log('payload.principalId ', payload.principalId);
  console.log('returned principalId', principalId);
  console.log('payload.workspaceId ', payload.workspaceId);
  console.log('payload.displayName ', payload.displayName);
  console.log('payload.isActive    ', payload.isActive);
  console.log('payload.sessionId   ', payload.sessionId);
  console.log('payload.capabilities count', caps.length);
  console.log('payload.capabilities head ', caps.slice(0, 8));
  if (caps.length === 0) throw new Error('oracle capability set was empty');

  const bogus = await minter.mintForAgent('00000000-0000-0000-0000-000000000000', row.workspace_id, 'bogus');
  if (bogus !== null) throw new Error('expected null for bogus agent id, got token');

  console.log('');
  console.log('✓ MINT OK (Nomik token issued)');
  console.log('✓ no-leak (bogus agentId → null)');

  await db.close();
};

main().catch((e) => { console.error('SMOKE FAILED:', e); process.exit(1); });
