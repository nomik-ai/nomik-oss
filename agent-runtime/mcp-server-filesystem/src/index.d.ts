// Minimal type shim — the actual JS index.js uses zod heavily, and TypeScript
// type-checking JS via allowJs through the zod inference graph OOMs the agent-
// worker's tsc on dev machines. This shim erases the inference layer; consumers
// of @nomik/runtime-mcp-server-filesystem only need to know createFilesystemServer
// returns "some MCP Server instance" — the real runtime type comes from the SDK.

import type { Server } from '@modelcontextprotocol/sdk/server/index.js';

export declare function createFilesystemServer(allowedDirectories: string[]): Server;
