// Facade — the canonical Tool/ToolCtx types moved to @nomik/agent-engine in the engine-package
// extraction. This shim preserves the `./types` import path for the ~17 tool implementations in
// this directory (they are the HOST side of the contract; the types live with the engine).
export type { Tool, ToolCtx, ToolResult, ToolContent, ApiToolDefinition, JsonSchema } from '@nomik/agent-engine';
export { textResult, errorResult } from '@nomik/agent-engine';
