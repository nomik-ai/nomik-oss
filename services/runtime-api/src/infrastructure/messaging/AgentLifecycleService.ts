// 🟡 INFRASTRUCTURE LAYER — Agent lifecycle: forget / purge / online-announce.
//
// Three flows that share NATS-state mutations:
//  • forgetAgent     — full teardown (containers/sessions/host dir +
//                      inbox purge + DM purge + consumer delete + alias
//                      clear + roster tombstone). Used when an agent
//                      is being permanently removed.
//  • purgeAgentChat  — chat history wipe only (inbox + DM transcripts +
//                      durable consumer + alias clear). Used by the
//                      recreate "wipe" path; NO tombstone so the freshly-
//                      rebuilt container shows in the roster immediately.
//  • publishAgentOnlineNotification — fire-once `notification.agent_online.<ws>`
//                      so workspaces-api's notifications module can surface
//                      "Nomik is online" inbox rows.
//
// Round-9: forgetAgent + purgeAgentChat share a 16-LOC NATS-purge slice
// byte-equivalent (inbox purge + DM-subject enumeration + DM purge loop +
// consumer delete). Extracted to private `purgeAgentNats()` helper here.

import { promises as fs } from 'fs';
import {
  parseSubject,
  inboxSubject as buildInboxSubject,
  subj,
  createLogger,
} from '@nomik/platform';
import type { NatsConnectionProvider } from './NatsConnectionProvider';
import type { ChannelStore } from './ChannelStore';
import type { RosterRepository } from './RosterRepository';
import type { SandboxSessionRepository } from '../../domain/repositories/SandboxSessionRepository';
import type { ContainerService } from '../../domain/services/ContainerService';
import type { PtyService } from '../pty/PtyService';
import { AGENT_WORKSPACE_RESOLVER } from '../../config/AgentWorkspaceResolver';
import { SHARED_WORKSPACE_CONFIG } from '../../config/SharedWorkspaceConfig';

const logger = createLogger({ service: 'runtime-api' }).child({ component: 'AgentLifecycleService' });

/** Best-effort teardown — the operation MAY fail because its target is already gone (the common
 *  case during recreate/forget) OR for an unusual reason (permission, resource). Either way, we
 *  press on with teardown. Logged at DEBUG so it's available when an operator triages without
 *  flooding INFO under normal operation. Was `.catch(() => {})` pre-2026-05; the upgrade makes the
 *  "unusual reason" case observable. */
const silentTeardown = (op: string) => (err: unknown) => {
  logger.debug(`${op} failed during teardown (ignored)`, {
    err: err instanceof Error ? err.message : String(err),
  });
};

import { MESSAGES_STREAM, INBOX_STREAM } from './agentStreams';

export class AgentLifecycleService {
  constructor(
    private readonly pool: NatsConnectionProvider,
    private readonly sessionRepository: SandboxSessionRepository,
    private readonly ptyService: PtyService,
    private readonly containerService: ContainerService,
    private readonly store: ChannelStore,
    private readonly roster: RosterRepository,
    private readonly wsIdFor: (agentId: string) => string,
  ) {}

  /** Tear down + forget an agent: kill container/sessions, purge its NATS state, clear its name. */
  async forgetAgent(agentId: string): Promise<void> {
    try {
      const sessions = await this.sessionRepository.findByAgentId(agentId);
      for (const s of sessions) {
        if (s.ptyId) await this.ptyService.killPty(s.ptyId).catch(silentTeardown('ptyService.killPty'));
        if (s.containerId) {
          await this.containerService.stopContainer(s.containerId).catch(silentTeardown('containerService.stopContainer'));
          await this.containerService.removeContainer(s.containerId).catch(silentTeardown('containerService.removeContainer'));
        }
      }
      // BROWSER-CONTROL: co-reap any browser-unit sidecar for this agent — a decrypted
      // browser profile must never outlive its agent. Best-effort, by label.
      if (this.containerService.reapBrowserUnits) {
        await this.containerService.reapBrowserUnits({ agentId }).catch(silentTeardown('containerService.reapBrowserUnits'));
      }
      await this.sessionRepository.deleteByAgentId(agentId).catch(silentTeardown('sessionRepository.deleteByAgentId'));
      // Full cleanup: remove the whole per-agent host dir — now the single durable footprint
      // (persona, resumable session, transcripts, worker.log, AND deliverables). runtime-api
      // runs on the host, so it deletes the bind directly. Only safe once the containers above are
      // gone; without this, re-adding the same agentId would resurrect its old memory/persona/files.
      // FIX-2 F-HIGH-1: workspace-scoped delete only. If the resolver can't find a mapping
      // (deleted agent / never had one), skip the rm — there's nothing for us to clean up.
      try {
        const ws = await AGENT_WORKSPACE_RESOLVER.getOrLoad(agentId);
        await fs.rm(SHARED_WORKSPACE_CONFIG.getAgentPath(agentId, ws), { recursive: true, force: true }).catch(silentTeardown('fs.rm agentDir'));
      } catch { /* unresolvable agent — nothing to clean */ }
    } catch (e) {
      logger.warn(`forgetAgent teardown warning for ${agentId}`, e);
    }

    try {
      const agentWs = this.wsIdFor(agentId);
      await this.purgeAgentNats(agentId, agentWs);
    } catch (e) {
      logger.warn(`forgetAgent purge warning for ${agentId}`, e);
    }

    await this.store.setAlias(this.wsIdFor(agentId), agentId, '').catch(silentTeardown('store.setAlias'));
    this.roster.forgetAgent(this.wsIdFor(agentId), agentId);
  }

  /**
   * Purge an agent's chat history (NATS inbox + DM transcripts + its durable consumer)
   * and clear its alias — but do NOT tear down its container and do NOT tombstone it.
   * Used by the recreate "wipe" path, which rebuilds the agent immediately afterward
   * (a tombstone would otherwise hide the fresh container from the roster for 60s).
   */
  async purgeAgentChat(agentId: string): Promise<void> {
    try {
      const agentWs = this.wsIdFor(agentId);
      await this.purgeAgentNats(agentId, agentWs);
    } catch (e) {
      logger.warn(`purgeAgentChat warning for ${agentId}`, e);
    }
    await this.store.setAlias(this.wsIdFor(agentId), agentId, '').catch(silentTeardown('store.setAlias'));
  }

  /** Notify peers that this agent came online — fire-once when an agent's first
   *  heartbeat arrives in this process. Lets workspaces-api's notifications module
   *  surface "Nomik is online" inbox rows. Best-effort core-NATS publish. */
  async publishAgentOnlineNotification(wsId: string, agentId: string, displayName?: string): Promise<void> {
    try {
      const ws = await this.pool.get(wsId);
      // Envelope shape matches @nomik/platform/events EventEnvelopeSchema —
      // safeParseEnvelope rejects anything else. class='routine' (low-noise
      // status update); needs_judgment=false; priority='low'.
      const envelope = {
        type: 'agent.online',
        class: 'routine' as const,
        workspaceId: wsId,
        actor: { type: 'agent' as const, id: agentId },
        needs_judgment: false,
        priority: 'low' as const,
        emittedAt: new Date().toISOString(),
        payload: { agentId, displayName: displayName ?? null },
      };
      ws.connection().publish(`notification.agent_online.${wsId}`, ws.sc.encode(JSON.stringify(envelope)));
    } catch (e) {
      logger.warn(`agent_online notification publish failed for ws=${wsId} agent=${agentId}`, e);
    }
  }

  /** Round-9: shared 16-LOC NATS-purge slice (inbox purge + DM-subject enumeration
   *  + DM purge loop + consumer delete). Used by both forgetAgent and purgeAgentChat. */
  private async purgeAgentNats(agentId: string, agentWs: string): Promise<void> {
    const ws = await this.pool.get(agentWs);
    const jsm = ws.manager();
    await jsm.streams.purge(INBOX_STREAM, { filter: buildInboxSubject(agentWs, agentId) }).catch(silentTeardown('jsm.streams.purge INBOX'));
    // Scope the DM enumeration to the agent's workspace — no cross-tenant scan.
    const info = await jsm.streams.info(MESSAGES_STREAM, { subjects_filter: subj(agentWs, 'dm') + '.>' }).catch(() => null);
    for (const subject of Object.keys(info?.state.subjects ?? {})) {
      const parsed = parseSubject(subject);
      if (!parsed || parsed.type !== 'dm') continue;
      if (parsed.rest.includes(agentId)) {
        await jsm.streams.purge(MESSAGES_STREAM, { filter: subject }).catch(silentTeardown('jsm.streams.purge MESSAGES dm'));
      }
    }
    const durable = 'worker-' + agentId.replace(/[^A-Za-z0-9_]/g, '_');
    await jsm.consumers.delete(INBOX_STREAM, durable).catch(silentTeardown('jsm.consumers.delete worker'));
  }
}
