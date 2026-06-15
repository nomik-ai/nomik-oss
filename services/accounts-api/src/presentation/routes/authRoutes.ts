// 🔴 PRESENTATION LAYER - Auth Routes (HTTP Route Definitions ONLY)

import { Router, type RequestHandler } from 'express';
import { rateLimit } from '@nomik/platform';
import { AuthController } from '@presentation/controllers/AuthController';
import { avatarUpload } from '@presentation/middleware/avatarUpload';

// Per-instance rate limits for the public auth flows. Each `rateLimit(...)` call
// creates an independent in-memory bucket, so the limits don't collide across
// routes; the dimension is `ip` for the public flows (no JWT yet) and `user`
// for the authenticated resend (so a logged-in user can't email-bomb anyone).
//
// Numbers tuned for a single legitimate user (humans don't reset their password
// 6 times in 15 minutes), wide enough to absorb a fat-finger storm, narrow
// enough to make automated attacks expensive. Tune via WAF in front of this
// for production scale.
const ONE_MINUTE = 60 * 1000;
const FIFTEEN_MINUTES = 15 * 60 * 1000;
const ONE_HOUR = 60 * 60 * 1000;

// Explicit `id` per limiter — F-MED-3 fix. Without it, identical (by, max,
// windowMs) configs would collapse into one bucket; here every limiter polices
// a distinct flow with its own counter and TTL window. The route-level
// register/login limits (F-MED-4) sit alongside the per-account lockout in
// LoginUserUseCase: lockout deters single-account brute-force, this limiter
// deters credential-stuffing across many emails from one IP.
const registerLimiter = rateLimit({ id: 'auth:register', by: 'ip', max: 5, windowMs: ONE_MINUTE });
const loginLimiter = rateLimit({ id: 'auth:login', by: 'ip', max: 10, windowMs: ONE_MINUTE });
const passwordResetRequestLimiter = rateLimit({ id: 'auth:password-reset-request', by: 'ip', max: 5, windowMs: FIFTEEN_MINUTES });
const passwordResetConfirmLimiter = rateLimit({ id: 'auth:password-reset-confirm', by: 'ip', max: 10, windowMs: FIFTEEN_MINUTES });
const verifyEmailConfirmLimiter = rateLimit({ id: 'auth:verify-email-confirm', by: 'ip', max: 20, windowMs: FIFTEEN_MINUTES });
const verifyEmailRequestLimiter = rateLimit({ id: 'auth:verify-email-request', by: 'user', max: 10, windowMs: ONE_HOUR });
const changePasswordLimiter = rateLimit({ id: 'auth:change-password', by: 'user', max: 5, windowMs: FIFTEEN_MINUTES });
// /refresh is the one unauthenticated credential route (the refresh cookie IS the
// credential) and was previously unlimited — a captured/guessed token could be
// hammered, amplifying the family-kill + denylist fan-out. Per-IP cap deters that
// while staying well above a legitimate client's silent-refresh cadence.
const refreshLimiter = rateLimit({ id: 'auth:refresh', by: 'ip', max: 30, windowMs: ONE_MINUTE });

export const createAuthRoutes = (authController: AuthController, authMiddleware: RequestHandler): Router => {
  const router = Router();

  // Public routes (no authentication required) — rate-limited per-IP to deter
  // bulk signup and credential-stuffing (F-MED-4). 429 returns the canonical
  // problem+json envelope set by the platform rate-limit middleware.
  router.post('/register', registerLimiter, authController.register);
  router.post('/login', loginLimiter, authController.login);

  // Email verification + password reset:
  //   - confirm endpoints are public (the user clicks a link from their inbox,
  //     so there's no session yet; the token IS the proof of intent).
  //   - request endpoints: verify-email needs auth (the user must be logged in
  //     to ask us to send THEM a verify link); password-reset is public (by
  //     definition the user can't log in to ask for it).
  //
  // Every flow is rate-limited — token brute-force on /confirm, email-bomb on
  // /request. See the limiter definitions above.
  router.get('/verify-email/confirm', verifyEmailConfirmLimiter, authController.confirmEmailVerification);
  router.post('/verify-email/request', authMiddleware, verifyEmailRequestLimiter, authController.requestEmailVerification);
  router.post('/password-reset/request', passwordResetRequestLimiter, authController.requestPasswordReset);
  router.post('/password-reset/confirm', passwordResetConfirmLimiter, authController.confirmPasswordReset);

  // Protected routes (authentication required)
  router.post('/logout', authMiddleware, authController.logout);
  // WS11 §2.2 — logout-everywhere. Auth-required because the JWT identifies
  // WHOSE sessions get nuked; revokeAllUserTokens fans every jti to the
  // shared Redis denylist so every other service rejects within one
  // access-TTL window. 204 on success — the caller's token is dead.
  router.post('/logout-all', authMiddleware, authController.logoutAll);
  router.get('/profile', authMiddleware, authController.profile);
  router.get('/me', authMiddleware, authController.profile); // Alias for frontend compatibility
  router.put('/profile', authMiddleware, authController.updateProfile);
  // Multipart avatar upload. multer (memoryStorage) parses the `avatar`
  // field; sharp resizes + re-encodes inside the controller. 5MB wire cap
  // enforced by the middleware; magic-byte sniff is the controller's
  // responsibility (the multer fileFilter MIME check is trivially spoofable).
  router.post('/profile/avatar', authMiddleware, avatarUpload, authController.uploadAvatar);
  router.post('/refresh', refreshLimiter, authController.refreshToken);
  router.get('/validate', authMiddleware, authController.validateSession);

  // Authenticated password change (G-SM-12). Verifies the current password,
  // then tears down every session (RFC 9700) and re-issues THIS browser's
  // cookie session. Per-user rate-limited to deter online guessing.
  router.post('/change-password', authMiddleware, changePasswordLimiter, authController.changePassword);
  // Active-session management (G-SM-13) — list devices + "log out other device".
  router.get('/sessions', authMiddleware, authController.listSessions);
  router.delete('/sessions/:id', authMiddleware, authController.revokeSession);

  return router;
};
