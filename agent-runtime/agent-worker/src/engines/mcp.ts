// The MCP servers an engine connects — single source of truth (AGENT-MULTI-SDK-ENGINE-DESIGN.md §3.3/§4.2).
// MCP is a wire protocol over stdio, so each engine may use its own MCP client lib/version against these.
//
//   SQUAD_MCP     — coordination (board/floor/send_message/memory_*/knowledge_*/retro). Already auto-loaded by the Claude SDK via
//                   docker/.claude.json mcpServers.squad; exposed here so NON-Claude engines connect the SAME server.
//   WORKSPACE_MCP — coding toolset (file/shell/web) for engines WITHOUT native built-ins.
//                   Claude/Codex/Nomik-hosted have native file/shell via the in-process
//                   ToolRegistry (BUILT_IN_TOOLS) — agent-worker.ts filters this set out for them
//                   to avoid duplicating Read/Write/Bash as mcp__filesystem__*/mcp__shell__*.
//   SKILLS_MCP    — provider-agnostic skills (list/load SKILL.md from /workspace/knowledge/skills). (filled in P4)
//   (Memory tools are accessed via mcp-agent-server's `memory_search` / `memory_record` —
//    same /v1/workspaces/<id>/knowledge endpoints, no duplicate MCP child process. The
//    standalone mcp-mem0-server was retired 2026-05-25 per operator decision.)

const NATS_URL = process.env.NATS_URL || 'nats://nats:4222';
// PR4 P3 phase 2c: per-agent user creds (signed by this workspace's account) are
// set on the container env by runtime-api at session-create. Forward to the squad
// MCP server so it authenticates as the same identity. No fallback token mode.
const NATS_CREDS = process.env.NATS_CREDS;
if (!NATS_CREDS) throw new Error('engines/mcp: NATS_CREDS env required (broker is in operator mode since PR4 P3 phase 2c)');
const AGENT_ID = process.env.AGENT_ID;
// WS-ISO: the operator PRINCIPAL {userId, name, workspaceId}, injected into the container at
// session-create; forwarded so the squad server's identity spots key off the real human.
const OPERATOR_USER_ID = process.env.OPERATOR_USER_ID;
const OPERATOR_NAME = process.env.OPERATOR_NAME;
const WORKSPACE_ID = process.env.WORKSPACE_ID;
// WS6 Phase 2: kb_*/memory_* tools call workspaces-api over HTTP under this
// short-lived agent JWT (runtime-api mints it at session-create).
const AGENT_API_TOKEN = process.env.AGENT_API_TOKEN;
// G-SM-11 — the daemon renews the token in this shared tmpfs file; the squad MCP
// child reads it via getAgentToken() so it picks up renewals (AGENT_API_TOKEN is
// only the boot seed/fallback).
const AGENT_API_TOKEN_FILE = process.env.AGENT_API_TOKEN_FILE || '/run/agent/api-token';
const WORKSPACES_API_URL = process.env.WORKSPACES_API_URL;

export const SQUAD_MCP = {
  name: 'squad',
  transport: 'stdio',
  command: 'node',
  args: ['/app/mcp-agent-server/index.cjs'],
  env: {
    NATS_URL, NATS_CREDS, AGENT_ID,
    OPERATOR_USER_ID, OPERATOR_NAME, WORKSPACE_ID,
    AGENT_API_TOKEN, AGENT_API_TOKEN_FILE, WORKSPACES_API_URL,
  },
};

// Coding tools for engines that lack native ones. Claude/Codex/Nomik-hosted have native file/shell
// tools via the in-process ToolRegistry; agent-worker.ts filters this set out for those engines.
// filesystem = vendored upstream @modelcontextprotocol/server-filesystem (P7c, agent-runtime/mcp-server-filesystem/),
//              routed in-process by pool.ts unless MCP_IN_PROCESS=stdio:filesystem overrides.
// shell      = inlined in agent-runtime/agent-worker/src/mcp/inMemoryShell.ts (P7a, mcp-shell-server bundle
//              deleted), routed in-process by pool.ts unless MCP_IN_PROCESS=stdio:shell overrides.
// web        = engine-native.
//
// The `command`/`args` fields below are the STDIO FALLBACK paths used only if MCP_IN_PROCESS
// overrides force stdio. With the shell bundle deleted the stdio fallback for `shell` will
// fail to spawn — the override only makes sense on a custom image that re-includes the bundle.
export const WORKSPACE_MCP = [
  { name: 'filesystem', transport: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '/workspace'] },
  { name: 'shell', transport: 'stdio', command: 'node', args: ['/app/mcp-shell-server/index.cjs'] }, // bin deleted by P7a — pool.ts routes in-process
];

// Provider-agnostic skills (pillar 3) — gives gemini/codex the SAME skill_list/skill_load content Claude
// reads natively. Part of the SHARED tier (every non-Claude engine connects it, alongside squad). Reads the
// canonical source dirs; AGENT_MEMORY locates the agent's private skills store.
//
// P7b (MCP-IN-PROCESS-COLLAPSE): inlined in agent-runtime/agent-worker/src/mcp/inMemorySkills.ts.
// pool.ts routes spec.name==='skills' through InMemoryTransport. The mcp-skills-server bundle is
// deleted; the args path below is dead — only kept so the spec shape mirrors the other entries,
// MCP_IN_PROCESS=stdio:skills override would fail to spawn without a custom-built image.
export const SKILLS_MCP = {
  name: 'skills',
  transport: 'stdio',
  command: 'node',
  args: ['/app/mcp-skills-server/index.cjs'], // bin deleted by P7b — pool.ts routes in-process
  env: { AGENT_MEMORY: process.env.AGENT_MEMORY || '/workspace/agent/workspace/.memory' },
};

// Sentry MCP (D-SEN-9 from SENTRY-INTEGRATION.md). Stdio transport — the hosted
// mcp.sentry.dev URL is OAuth-only and can't be used by headless workers. Token
// is the operator's User Auth Token with scopes: org:read project:read
// project:write team:read event:write. Undefined when the env vars are missing
// → agent-worker.ts filters out falsy entries from mcpServers, so the fleet
// runs without Sentry MCP cleanly in local dev.
const SENTRY_USER_AUTH_TOKEN = process.env.SENTRY_USER_AUTH_TOKEN;
const SENTRY_ORG_SLUG = process.env.SENTRY_ORG;
const SENTRY_PROJECT_SLUG = process.env.SENTRY_PROJECT;
export const SENTRY_MCP = SENTRY_USER_AUTH_TOKEN && SENTRY_ORG_SLUG
  ? {
      name: 'sentry',
      transport: 'stdio',
      command: 'npx',
      args: [
        '-y', '@sentry/mcp-server@latest',
        '--access-token', SENTRY_USER_AUTH_TOKEN,
        '--host', process.env.SENTRY_HOST || 'sentry.io',
        '--organization', SENTRY_ORG_SLUG,
        ...(SENTRY_PROJECT_SLUG ? ['--project', SENTRY_PROJECT_SLUG] : []),
      ],
    }
  : undefined;
