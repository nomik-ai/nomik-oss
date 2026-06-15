// 🟢 OSS stub — the admin S2S router is the operator (backoffice) plane, Cloud-only.
// The real cross-tenant operator router is stripped at OSS export and THIS file is
// swapped over it (export.sh), so the server's unconditional mount resolves to a no-op
// Router. The accepted args differ per service; we ignore them.
import { Router } from 'express';

export function createAdminS2sRoutes(..._args: unknown[]): Router {
  return Router();
}
