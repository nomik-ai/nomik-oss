// Backend edition flag — the server side of the open-core boundary
// (docs/specs/CONSOLE-WORKSPACE-UNIFICATION.md §5). Mirrors the frontend's
// src/lib/edition.ts.
//
//   cloud (default) — full SaaS: billing, seats, SSO are served.
//   oss             — self-hosted Community build: assertCloudOnly() refuses the
//                     commercial endpoints, and the frontend ships without ee/.
//
// Read from the EDITION env var. Anything other than the literal 'oss' is cloud
// (fail-OPEN to the paid edition so a typo never silently disables a customer's
// billing — the OSS operator sets EDITION=oss explicitly).
export type Edition = 'oss' | 'cloud';

export function edition(): Edition {
  return process.env.EDITION === 'oss' ? 'oss' : 'cloud';
}

export function isOssEdition(): boolean {
  return edition() === 'oss';
}

export function isCloudEdition(): boolean {
  return edition() === 'cloud';
}
