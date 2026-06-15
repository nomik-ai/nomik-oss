// Seam A — boot wiring for the quota tier authority. Call once per service at
// boot, AFTER the DB connects and BEFORE requests are served.
//
//   OSS   (EDITION=oss):   no-op. loadQuota keeps its UnlimitedEntitlementProvider
//                          default → every workspace unlimited, no billing schema.
//   Cloud (EDITION=cloud): installs the billing-backed StripeEntitlementProvider
//                          from ee/entitlements (loaded via loadEeModule, which is
//                          stripped from the OSS build).
//
// Idempotent (setEntitlementProvider is last-write-wins) so tsx hot-reload that
// re-runs boot wiring never crashes.

import { loadEeModule } from '../config/loadEeModule';
import { setEntitlementProvider } from '../quotas';
import type { EntitlementProvider } from './EntitlementProvider';

// Structural type of the ee/entitlements module — declared inline (NOT via
// `typeof import('../ee/...')`) so no static reference to the stripped ee/ path
// survives in OSS-shipped code.
type EeEntitlementsModule = { StripeEntitlementProvider: new () => EntitlementProvider };

export async function wireEntitlementProvider(): Promise<void> {
  const ee = await loadEeModule<EeEntitlementsModule>('@nomik/platform/ee/entitlements');
  if (ee) setEntitlementProvider(new ee.StripeEntitlementProvider());
}
