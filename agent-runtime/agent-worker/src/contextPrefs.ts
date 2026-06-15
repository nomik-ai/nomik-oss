// Operator context-prefs loader — closes "the single biggest hidden fiction"
// (SPEC-VS-CODE-GAP §"single biggest hidden fiction"): D45 prefs are stored,
// surfaced in WS-WEB, exported and erased — but the worker never read them, so
// replies were independent of the human's detail_level / altitude / quiet_hours
// / autonomy_dial / nudges_opt_in. This module is the consumer side.
//
// Shape mirrors @nomik/platform ContextPrefs (the validator's truth: modality
// 'skim'|'summary'|'chat'; detail_level 'low'|'medium'|'high'; altitude 'auto'|
// 'org'|'squad'|'task'; quiet_hours [{start,end,tz}]; autonomy_dial 'low'|
// 'tuned'|'high'; nudges_opt_in boolean). Validation already happened at write
// time; the loader is permissive and the renderer is field-by-field defensive.
//
// Source order — first non-null wins, all soft-fail to null (no prefs ⇒ the
// system prompt is byte-identical to before, zero regression risk):
//   1. process.env.OPERATOR_CONTEXT_PREFS_JSON  — inline pre-injection. The
//      future Session-1 wiring sets this at session-create so the agent boots
//      with the operator's prefs already in env.
//   2. <AGENT_MEMORY>/operator-context-prefs.json  — on-host bind path. Lets
//      the dispatcher/Nomik refresh prefs between turns without recreating
//      the container; also the test fixture path.
//   3. HTTP GET <WORKSPACES_API_URL>/v1/workspaces/<wsId>/members/me/context-prefs
//      with `Authorization: Bearer <WORKER_AUTH_TOKEN>`  — best-effort; null on
//      any error. Activates ONLY when both envs are set (Session 1 mints a
//      worker JWT).

import { readFileSync, existsSync } from 'node:fs';

export function loadContextPrefsSync({ memory, env = process.env }: { memory?: string; env?: NodeJS.ProcessEnv } = {}) {
  const mem = memory || env.AGENT_MEMORY || '/workspace/agent/workspace/.memory';

  if (env.OPERATOR_CONTEXT_PREFS_JSON) {
    try { return normalize(JSON.parse(env.OPERATOR_CONTEXT_PREFS_JSON)); } catch { /* fall through */ }
  }

  const path = `${mem}/operator-context-prefs.json`;
  if (existsSync(path)) {
    try { return normalize(JSON.parse(readFileSync(path, 'utf8'))); } catch { /* fall through */ }
  }

  return null;
}

// HTTP fallback — async. Activates only when WORKSPACES_API_URL + WORKER_AUTH_TOKEN
// + WORKSPACE_ID are all set (Session 1 wires the JWT mint). Soft-fail to null
// on any error so a worker without HTTP access boots cleanly.
export async function loadContextPrefsHttp({ env = process.env, fetchImpl = globalThis.fetch } = {}) {
  const url = env.WORKSPACES_API_URL;
  const token = env.WORKER_AUTH_TOKEN;
  const wsId = env.WORKSPACE_ID;
  if (!url || !token || !wsId || typeof fetchImpl !== 'function') return null;

  try {
    const r = await fetchImpl(`${url}/v1/workspaces/${wsId}/members/me/context-prefs`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    if (!r?.ok) return null;
    const body: any = await r.json();
    // ApiResponse.success wraps as { data: { context_prefs: {...} }, ... };
    // tolerate plain shapes too in case the wire format changes.
    const prefs = body?.data?.context_prefs ?? body?.context_prefs ?? body;
    return normalize(prefs);
  } catch {
    return null;
  }
}

function normalize(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return null;
  return p;
}
