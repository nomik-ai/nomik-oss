// OAuth route factory for the browser_extension PKCE client (BROWSER-EXTENSION-RELAY §5).
// Mirrors createAuthRoutes/createSsoRoutes: takes the controller + the shared auth middleware, returns
// a Router mounted at /v1/auth/oauth in server.ts (deferred — see OAuthController header).

import { Router, type RequestHandler } from 'express';
import type { OAuthController } from '@presentation/controllers/OAuthController';

export function createOAuthRoutes(controller: OAuthController, authMiddleware: RequestHandler): Router {
  const router = Router();
  // Authenticated: the user must be signed in (aw_at cookie) to grant an authorization code.
  router.get('/authorize', authMiddleware, (req, res) => {
    void controller.authorize(req, res);
  });
  // Public: the PKCE code_verifier is the proof of possession — no client secret.
  router.post('/token', (req, res) => {
    void controller.token(req, res);
  });
  // Authenticated: mint an extension session for the signed-in user (auto sign-in handoff — the web
  // app fetches this with its cookie and relays the tokens to the extension).
  router.post('/extension-session', authMiddleware, (req, res) => {
    void controller.extensionSession(req, res);
  });
  return router;
}
