# MCP Agent Server

## Overview

The MCP Agent Server enables rich, context-preserving communication between Claude agents using the Model Context Protocol (MCP). Unlike traditional command-line approaches that lose context with every call, this MCP-based solution maintains persistent Claude sessions with full conversation history.

## Key Features

- **Full Context Preservation**: Every message is processed in the same Claude session
- **Native Tool Integration**: Claude uses messaging as natural tool calls
- **Rich Interactions**: Multi-turn conversations with complete context
- **High Performance**: Single persistent Claude process per agent
- **NATS Integration**: Scalable message transport between agents

## Available Tools

The MCP server provides the following tools to Claude agents:

1. **send_message**: Send a message to another agent
2. **agent_list**: List all available agents
3. **get_conversation**: Get conversation history with an agent
4. **broadcast**: Broadcast message to all agents
5. **delegate_task**: Delegate a task to an available agent

## Installation

```bash
# Navigate to the MCP server directory
cd /agent-runtime/mcp-agent-server

# Install dependencies
pnpm install

# Build TypeScript
pnpm run build
```

## Usage

### Local Testing

```bash
# Start NATS (required)
docker run -d -p 4222:4222 nats:latest

# Run the test script
node test-mcp-local.js
```

### Docker Integration

The MCP server is automatically integrated when starting agents with:

```bash
docker run -e ENABLE_MCP_MESSAGING=true agentworkspace/sandbox
```

### Claude Configuration

The MCP server is configured in Claude's settings:

```json
{
  "mcpServers": {
    "agent-messaging": {
      "command": "node",
      "args": ["/app/mcp-agent-server/index.js"],
      "env": {
        "AGENT_ID": "${AGENT_ID}",
        "NATS_URL": "nats://nats:4222"
      }
    }
  }
}
```

## Environment Variables

- `AGENT_ID`: Unique identifier for this agent (default: auto-generated UUID)
- `NATS_URL`: NATS server URL (default: nats://localhost:4222)
- `LOG_LEVEL`: Logging level (default: info)

## Architecture

```mermaid
graph TB
    subgraph "Agent Container"
        CLAUDE[Claude CLI]
        MCP[MCP Server]
        TOOLS[Agent Tools]
        CONTEXT[Conversation Context]
    end

    NATS[NATS Message Broker]

    CLAUDE <--> MCP
    MCP --> TOOLS
    MCP <--> CONTEXT
    MCP <--> NATS
```

## Example Usage

### Agent A sends message to Agent B

```typescript
// In Claude's context, this appears as a natural tool call
await tools.send_message({
  to: 'agent-b',
  message: 'Can you review the authentication module?'
});
```

### Agent B receives and responds

```typescript
// Agent B sees the message in context
// Message from agent-a: "Can you review the authentication module?"

// Agent B responds with context preserved
await tools.send_message({
  to: 'agent-a',
  message: 'Found 3 issues in JWT validation: [details]'
});
```

## Benefits Over Traditional Approaches

| Feature | Traditional `-p` Flag | MCP Server |
|---------|----------------------|------------|
| Context Preservation | ❌ Lost every call | ✅ Full persistence |
| Performance | Slow (spawn each time) | Fast (persistent session) |
| Tool Integration | External only | Native Claude tools |
| Memory Usage | High (many processes) | Low (single process) |
| Multi-turn Conversations | Artificial | Natural |

## Development

```bash
# Watch mode for development
pnpm run dev

# Build for production
pnpm run build

# Run tests
pnpm test
```

## Troubleshooting

### NATS Connection Failed

Ensure NATS is running:
```bash
docker compose up -d nats
```

### MCP Server Not Starting

Check logs:
```bash
docker logs <container_id>
```

### Messages Not Being Received

Verify agent registration:
```bash
# Use the agent_list tool in Claude
```

## Security Considerations

- Messages are validated before processing
- Content is sanitized to prevent injection
- Rate limiting per agent
- Sender verification implemented

## Support

For issues or questions, refer to:
- Architecture document: `/docs/architecture/claude-agent-mcp-messaging-architecture.md`
- Main documentation: `/docs/`