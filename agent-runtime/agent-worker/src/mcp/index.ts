// Public MCP layer exports for engines + tools.
// Pool + asTools moved to @nomik/agent-engine; the in-process InMemoryTransport clients stay here
// and are registered into the package pool via registerInProcessMcp (src/engineHost.ts).
export { pooledClient, poolSize, evictClient, shutdownPool, registerInProcessMcp, type McpServerSpec } from '@nomik/agent-engine';
export { mcpServerAsTools, clientAsTools, registerMcpTools, subscribeToolChanges, connectWithRetry, MCP_PREFIX, type ConnectOpts } from '@nomik/agent-engine';
