// 🟢 OSS edition factory for the NATS connection provider (Seam B).
//
// At OSS export time the export script copies THIS file over natsProviderFactory.ts
// (replacing the Cloud/federated factory) and strips WorkspaceNatsPool.ts. In the
// live (Cloud) repo this file is the OSS variant kept ready for that swap — it is
// not imported by Cloud code. Keep its createNatsConnectionProvider signature
// identical to the Cloud factory's.

import type { Database } from '@nomik/platform';
import type { NatsConnectionProvider } from './NatsConnectionProvider';
import { SharedNatsConnectionProvider } from './SharedNatsConnectionProvider';

/** OSS: one shared connection for every workspace (subject-isolated, no per-tenant
 *  accounts). The db param is unused (no account seeds to look up). */
export function createNatsConnectionProvider(_db: Database, servers: string): NatsConnectionProvider {
  return new SharedNatsConnectionProvider(servers);
}
