// Tool-plane SEAM — the eager/deferred projection point. Engine-AGNOSTIC by design:
//
//   - MECHANISM (here + in claude.engine/serverTools): the defer-loading wire mechanics
//     (defer_loading, tool_search_tool_*, the beta header) + this thin projection seam.
//   - POLICY (host-injected): WHICH named tools ride eager vs defer. The platform's tier policy
//     (oracle/specialist + the squad tool lists + the count/token caps) lives in the HOST
//     (agent-runtime/agent-worker/src/eagerPolicy.ts) and is bound via EngineHost.eagerPolicy.
//     nomik-local omits it — its small local surface needs no projection.
//
// This keeps platform/squad/oracle concepts OUT of the shared engine (§8 decoupling): the package
// no longer knows what an "oracle" is or what the cap is — it only asks the host's policy, and
// defaults to "everything eager" when no policy is bound.

import { engineHost } from '../host';

/** Project the session's available tool names to the EAGER set (the rest defer behind the Tool
 *  Search Tool). Delegates to the host's `eagerPolicy`; with no policy bound, every available tool
 *  is eager (the small-surface default — correct for nomik-local and for any host that doesn't cap). */
export function eagerToolNames(available: readonly string[], kindHint?: string): Set<string> {
  const policy = engineHost().eagerPolicy;
  return policy ? policy(available, kindHint) : new Set(available);
}
