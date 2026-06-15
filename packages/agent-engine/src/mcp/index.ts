// Package-internal MCP barrel — client pool + MCP-tools wrapping. The host-specific in-process
// servers (the worker's InMemoryTransport squad/filesystem/shell/skills) stay in the worker and
// plug in via registerInProcessMcp at boot.
export { pooledClient, poolSize, evictClient, shutdownPool, registerInProcessMcp, type McpServerSpec } from './pool';
export { mcpServerAsTools, clientAsTools, registerMcpTools, subscribeToolChanges, connectWithRetry, MCP_PREFIX, type ConnectOpts } from './asTools';
