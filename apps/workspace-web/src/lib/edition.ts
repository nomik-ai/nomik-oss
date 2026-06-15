// Edition flag — the open-core boundary (docs/specs/CONSOLE-WORKSPACE-UNIFICATION.md §5).
//
//   cloud (default) — full SaaS: billing, seats, SSO (the ee/ layer is compiled in).
//   oss             — self-hosted Community build: ee/ stripped, no Stripe/SSO.
//
// Vite STATICALLY replaces `import.meta.env.VITE_EDITION` at build time, so
// `isOss()`/`isCloud()` collapse to a literal boolean and the dead branch (the
// ee/ imports it guards) tree-shakes out of an `VITE_EDITION=oss` bundle.
//
// This is a UX/packaging flag, NOT a security boundary: the backend independently
// refuses commercial endpoints under OSS (assertCloudOnly). Never rely on the
// frontend flag alone to protect a paid capability.
export type Edition = 'oss' | 'cloud'

export const isOss = (): boolean => import.meta.env.VITE_EDITION === 'oss'
export const isCloud = (): boolean => !isOss()
