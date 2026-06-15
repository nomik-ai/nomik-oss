// Open-core — the one mechanism for loading a Cloud-only (ee/) module without
// leaking it into the OSS build. This file SHIPS in OSS; the ee/ modules it can
// load do NOT.
//
// How it stays leak-free:
//   1. It returns null unless EDITION=cloud, so under OSS the cloud module is
//      never imported at runtime.
//   2. The specifier is passed as a widened `string`, so the TypeScript compiler
//      does NOT statically resolve it. The OSS export strips packages/platform/src/ee/
//      (and the ./ee/* subpath exports); without the widening, tsc in the OSS repo
//      would fail to compile a now-missing import path.
//
// NEVER put OSS-required logic behind this — only commercial code that the OSS
// edition genuinely does without (billing tier resolution, NATS federation, KMS,
// orchestration). The seam interface always has an OSS impl that is the default.

import { isCloudEdition } from './edition';

/**
 * Load a Cloud-only ee/ module by its package subpath (e.g.
 * '@nomik/platform/ee/entitlements'). Returns null in the OSS edition.
 *
 * @example
 *   const ee = await loadEeModule<typeof import('../ee/entitlements')>(
 *     '@nomik/platform/ee/entitlements',
 *   );
 *   if (ee) setEntitlementProvider(new ee.StripeEntitlementProvider());
 */
export async function loadEeModule<T = unknown>(subpath: string): Promise<T | null> {
  if (!isCloudEdition()) return null;
  // `spec` is typed `string` (not a literal) on purpose: tsc must not resolve it,
  // because the ee/ target is absent from the OSS source tree. Never inline the
  // literal into import() here.
  const spec: string = subpath;
  return (await import(spec)) as T;
}
