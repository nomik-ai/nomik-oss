// 🟢 OSS stub — operator observability router is Cloud-only. Stripped at export, this
// no-op swapped over it so runtime-api's unconditional mount resolves cleanly.
import { Router } from 'express';

export function createAdminObservabilityRoutes(..._args: unknown[]): Router {
  return Router();
}
