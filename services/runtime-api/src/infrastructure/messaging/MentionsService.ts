// 🟡 INFRASTRUCTURE LAYER — Mentions roster + resolver.
//
// Thin wrapper around the pure `resolveMentions` from `./mentions` that builds
// the roster from gateway state (workspace agents + known humans + the channel's
// agent members + the Oracle id + the request operator). Extracted from the
// gateway so the mentions surface is one file, not interleaved with chat sends.

import type { AgentRef, AgentSummary } from '../../domain/messaging/AgentMessage';
import { resolveMentions as resolveMentionsPure, type MentionRoster } from './mentions';
import type { Channel } from '../../domain/messaging/Channel';
import { currentOperator } from './operatorContext';

export interface MentionsDeps {
  listAgents: () => Promise<AgentSummary[]>;
  aliasOf: (id: string) => string;
}

export class MentionsService {
  constructor(private readonly deps: MentionsDeps) {}

  /**
   * MENTIONS-PROTOCOL — build the resolver's input roster from gateway state.
   * Includes EVERY agent in the workspace (live + stuck/offline), every known
   * human, the current channel's agent members (for @all/@here/@channel),
   * the Oracle id by alias lookup (for @nomik), and the request-scope's
   * `currentOperator()` (for the @you reserved alias).
   */
  async buildRoster(channel: Channel, prefetchedAgents?: AgentSummary[]): Promise<MentionRoster> {
    // `prefetchedAgents` lets a caller that already has the listAgents() result
    // share it instead of re-fetching. The F4 cache still defends bursts from
    // other paths. See LATENCY-AUDIT-AND-FIXES.md WIN-6.
    const list = prefetchedAgents ?? await this.deps.listAgents();
    const agents = list.map((a) => ({ id: a.id, alias: a.alias || a.id }));
    // Identity-collapse Phase 1 invariant: the oracle agent (agents.kind='oracle') is ALWAYS
    // aliased 'Nomik' by OracleSeeder (services/workspaces-api/.../OracleSeeder.ts), so the
    // alias-match resolves the unique oracle per workspace (UNIQUE index
    // uniq_agents_oracle_per_workspace makes this 0-or-1). Match BOTH the character name
    // ('nomik') and the role name ('oracle') — the two are interchangeable reserved mention
    // tokens (mentions.ts ReservedToken), and matching only 'oracle' silently failed every
    // @Nomik mention because the seeded alias is 'Nomik'. Phase 2 (AgentSummary refactor) will
    // plumb kind onto the roster and replace the alias-match with `a.kind === 'oracle'`.
    const oracleId = agents.find((a) => {
      const alias = a.alias.toLowerCase();
      return alias === 'nomik' || alias === 'oracle';
    })?.id;
    const channelAgentIds = new Set(channel.members.filter((m) => m.kind === 'agent').map((m) => m.id));

    // §6a.4 cross-workspace leak fix: the source of "mentionable humans in this channel"
    // is `channel.members` (workspace-scoped via the persisted channel row) plus the
    // current operator (the @you reserved alias). The gateway's process-global
    // humanPrincipals Set was previously enumerated here too, surfacing cross-tenant
    // principal ids into the mention roster on any channel whose membership list itself
    // came from a leaked path. Removed — channel.members is the authoritative source.
    const humanIds = new Set<string>();
    for (const m of channel.members) if (m.kind === 'human') humanIds.add(m.id);
    const me = currentOperator();
    if (me) humanIds.add(me.principalId);
    const humans = [...humanIds].map((id) => ({ id, alias: this.deps.aliasOf(id) }));

    return { agents, humans, channelAgentIds, oracleId, currentOperatorId: me?.principalId };
  }

  /** Thin call into the pure resolver — builds the roster, then resolves. */
  async resolveFor(
    content: string,
    structured: ReadonlyArray<string> | undefined,
    channel: Channel,
    prefetchedAgents?: AgentSummary[],
  ): Promise<AgentRef[]> {
    const roster = await this.buildRoster(channel, prefetchedAgents);
    return resolveMentionsPure({ content, structured, roster });
  }
}
