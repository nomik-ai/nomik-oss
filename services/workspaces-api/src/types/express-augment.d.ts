// 🟢 DOMAIN — Express Request augmentation.
//
// Single canonical home for the `req.rawBody` field set by the
// `express.json({verify})` capture in server.ts on /v1/webhooks/* paths.
// Inbound-webhook signature verifiers consume the EXACT bytes the
// provider sent — `req.body` is the parsed JS object by the time the
// route runs, so we stash the raw Buffer on `req.rawBody` upstream.
//
// Without this augmentation every consumer would need `(req as any).rawBody`
// — the cast leaks into the codebase. Importing this `.d.ts` once via
// the tsconfig `include` covers the entire workspaces-api project.

import 'express';

declare global {
  namespace Express {
    interface Request {
      /** Raw request body bytes — only populated for `/v1/webhooks/*`
       *  routes by the `express.json({verify})` capture in server.ts. */
      rawBody?: Buffer;
    }
  }
}

export {};
