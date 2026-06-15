// 🟢 OSS edition factory for the gateway orchestration (Seam E).
//
// At OSS export the export copies THIS file over gatewayOrchestrationFactory.ts and
// strips SopSweeperService.ts. The OSS edition has no SOP/governance sweep — the
// gateway runs without orchestration (it null-checks the port). Keep the signature
// identical to the Cloud factory's. Not imported by Cloud code.

import type { GatewayOrchestrationDeps, GatewayOrchestrationPort } from './GatewayOrchestrationPort';

export function createGatewayOrchestration(_deps: GatewayOrchestrationDeps): GatewayOrchestrationPort | null {
  return null;
}
