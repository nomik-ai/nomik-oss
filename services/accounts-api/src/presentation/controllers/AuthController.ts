// 🔴 PRESENTATION LAYER - Auth Controller (HTTP Request/Response ONLY)

import { Request, Response } from 'express';
import { RegisterUserUseCase } from '@application/usecases/RegisterUserUseCase';
import { LoginUserUseCase } from '@application/usecases/LoginUserUseCase';
import { JwtTokenService } from '@infrastructure/services/JwtTokenService';
import { UserRepository } from '@domain/repositories/UserRepository';
import {
  ApiResponse,
  revokeToken as denylistRevoke,
  DEFAULT_DENYLIST_TTL_SECONDS,
  sendTemplated,
  parseCookie,
  ACCESS_COOKIE,
  REFRESH_COOKIE
} from '@nomik/platform';
import { setSessionCookies, clearSessionCookies, ACCESS_MAX_AGE_MS } from '@presentation/http/sessionCookies';
import { WEB_BFF_CLIENT_ID } from '@infrastructure/oauth/oauthClients';
import config from '@config/environment';
import { User } from '@domain/entities/User';
import type { Logger } from 'winston';
import { v4 as uuidv4 } from 'uuid';
import { randomBytes } from 'crypto';
import { promises as fs } from 'fs';
import * as path from 'path';
import sharp from 'sharp';
import jwt from 'jsonwebtoken';

// Where uploaded avatars live on disk. Resolved relative to the service
// working directory so dev and prod (different cwds) both land somewhere
// sensible without env juggling. server.ts statics-mounts the same dir at
// /avatars; the path is gitignored.
const AVATAR_DIR = path.resolve(process.cwd(), 'storage', 'avatars');

// Magic-byte sniff for the four formats we accept. Returns the canonical
// kind, or null if the bytes don't match anything we'll process. The
// `Content-Type` header is operator-supplied and trivially spoofable —
// the bytes don't lie. Polyglot SVG/HTML uploads abusing an image MIME
// die here before sharp ever sees them.
function detectImageKind(buf: Buffer): 'jpeg' | 'png' | 'webp' | 'heic' | null {
  if (buf.length < 12) return null;
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png';
  // WebP: "RIFF" .... "WEBP"
  if (
    buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
    buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
  ) return 'webp';
  // HEIC/HEIF: ISOBMFF box at offset 4 with ftyp brand 'heic'/'heix'/'hevc'/'mif1'
  // (iPhone defaults to HEIC; we accept it because the alternative is rejecting
  // ~every iOS upload). sharp re-encodes to WebP so the on-disk file isn't HEIC.
  if (buf[4] === 0x66 && buf[5] === 0x74 && buf[6] === 0x79 && buf[7] === 0x70) {
    const brand = buf.subarray(8, 12).toString('ascii');
    if (brand === 'heic' || brand === 'heix' || brand === 'hevc' || brand === 'hevx' || brand === 'mif1' || brand === 'msf1') return 'heic';
  }
  return null;
}

// Single source of truth for the link the user clicks in their inbox.
// workspace-web is the single user-facing app (dev port 3105) and routes the
// /auth/* paths these links use; override per environment via APP_URL
// (e.g. https://app.nomik.ai).
const APP_URL = (): string => config.appUrl;
const VERIFY_EMAIL_TTL_HOURS = 24;
const PASSWORD_RESET_TTL_MINUTES = 60;
// Reply-To target. nomik.ai apex (not the send.* subdomain) so replies route
// to a real mailbox via Cloudflare Email Routing instead of bouncing off the
// transactional-only sending subdomain.
const REPLY_TO = config.email.replyTo;

function mintToken(): string {
  // 32 bytes = 256 bits of entropy; base64url so it survives in a URL unescaped.
  return randomBytes(32).toString('base64url');
}

// Should login/register echo the raw tokens in the JSON body?
//
// The browser flow (BFF topology B2) is cookie-only — the httpOnly aw_at/aw_rt
// cookies ARE the session and the body tokens are pure attack surface (XSS can
// read a JSON body, never an httpOnly cookie). So we DEFAULT TO OMIT and only
// return tokens to a caller that explicitly identifies as a non-browser API
// client via `X-Client-Type: api` (Authorization-header flows, tests, the CLI).
// A browser must never send that header.
function wantsTokensInBody(req: Request): boolean {
  const clientType = req.headers['x-client-type'];
  const value = Array.isArray(clientType) ? clientType[0] : clientType;
  return typeof value === 'string' && value.toLowerCase() === 'api';
}

export interface AuthenticatedRequest extends Request {
  tokenData?: {
    userId: string;
    email: string;
    isEmailVerified: boolean;
    isActive: boolean;
    // Set by the platform auth middleware (= JWT jti). Used to flag the caller's
    // own session in GET /sessions (G-SM-13).
    sessionId?: string;
  };
}

export class AuthController {
  constructor(
    private readonly registerUserUseCase: RegisterUserUseCase,
    private readonly loginUserUseCase: LoginUserUseCase,
    private readonly jwtTokenService: JwtTokenService,
    private readonly userRepository: UserRepository,
    private readonly logger: Logger
  ) {
    // Bind methods to preserve 'this' context
    this.register = this.register.bind(this);
    this.login = this.login.bind(this);
    this.logout = this.logout.bind(this);
    this.profile = this.profile.bind(this);
    this.updateProfile = this.updateProfile.bind(this);
    this.uploadAvatar = this.uploadAvatar.bind(this);
    this.refreshToken = this.refreshToken.bind(this);
    this.validateSession = this.validateSession.bind(this);
    this.requestEmailVerification = this.requestEmailVerification.bind(this);
    this.confirmEmailVerification = this.confirmEmailVerification.bind(this);
    this.requestPasswordReset = this.requestPasswordReset.bind(this);
    this.confirmPasswordReset = this.confirmPasswordReset.bind(this);
    this.logoutAll = this.logoutAll.bind(this);
    this.changePassword = this.changePassword.bind(this);
    this.listSessions = this.listSessions.bind(this);
    this.revokeSession = this.revokeSession.bind(this);
  }

  // Mint a verify-email token for `user`, store it, dispatch the email.
  // Fail-loud throughout: DB-write or email-provider failure surfaces as a
  // 5xx upstream. The token row is written BEFORE the email send so a partial
  // failure (token stored, mail failed) leaves the user with a working /resend.
  private async dispatchVerifyEmail(user: User): Promise<void> {
    const token = mintToken();
    const expiresAt = new Date(Date.now() + VERIFY_EMAIL_TTL_HOURS * 60 * 60 * 1000);
    await this.userRepository.setEmailVerificationToken(user.id, token, expiresAt);
    const link = `${APP_URL()}/auth/verify-email?token=${encodeURIComponent(token)}`;
    // idempotencyKey scoped to (user, token-suffix) so fast double-clicks dedupe
    // but a legitimate resend (new token) still sends a fresh email.
    await sendTemplated({
      to: user.email,
      template: 'verify-email',
      props: {
        displayName: user.displayName || '',
        verifyUrl: link,
        ttlHours: VERIFY_EMAIL_TTL_HOURS
      },
      replyTo: REPLY_TO,
      idempotencyKey: `verify:${user.id}:${token.slice(0, 12)}`
    });
  }

  async updateProfile(req: AuthenticatedRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const userId = req.tokenData?.userId;
      if (!userId) {
        const r = ApiResponse.authenticationProblem(req.originalUrl, requestId);
        res.setHeader('Content-Type', 'application/problem+json');
        res.status(401).json(r);
        return;
      }
      const { displayName } = req.body;
      if (!displayName || typeof displayName !== 'string' || displayName.trim().length < 2) {
        const r = ApiResponse.validationProblem(
          'Display name must be at least 2 characters',
          req.originalUrl,
          [{ field: 'displayName', message: 'Display name must be at least 2 characters', code: 'INVALID', value: displayName }],
          requestId
        );
        res.setHeader('Content-Type', 'application/problem+json');
        res.status(422).json(r);
        return;
      }
      const updated = await this.userRepository.update(userId, { displayName: displayName.trim() });
      // N2 — mirror the GET /v1/auth/me shape so the console-web `User`
      // contract holds for PUT too. Previously this returned
      // {email_verified, created_at} and dropped role + isActive, forcing
      // the client to re-fetch /me after every rename.
      const response = ApiResponse.success({
        user: {
          id: updated.id,
          email: updated.email,
          display_name: updated.displayName,
          avatar_url: updated.avatarUrl,
          role: updated.role,
          isEmailVerified: updated.emailVerified,
          isActive: updated.isActive
        }
      }, requestId);
      res.status(200).json(response);
    } catch (error: any) {
      this.logger.error('Profile update error', { requestId, error: error.message });
      const r = ApiResponse.internalServerProblem('Failed to update profile', req.originalUrl, requestId);
      res.setHeader('Content-Type', 'application/problem+json');
      res.status(500).json(r);
    }
  }

  // POST /v1/auth/profile/avatar — authenticated. Multipart upload of an
  // already-square image (client crops via @nomik/ui AvatarUploader). Server
  // doesn't trust the crop — sharp re-encodes to a deterministic 256×256
  // WebP, auto-applying EXIF rotation and stripping all metadata as a side
  // effect of the format conversion.
  //
  // Returns the avatar URL with a cache-bust suffix (?v=<epoch>) so the
  // browser fetches the new bytes immediately instead of holding the prior
  // 7-day Cache-Control entry.
  async uploadAvatar(req: AuthenticatedRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const userId = req.tokenData?.userId;
      if (!userId) {
        const r = ApiResponse.authenticationProblem(req.originalUrl, requestId);
        res.setHeader('Content-Type', 'application/problem+json');
        res.status(401).json(r);
        return;
      }
      const file = (req as Request & { file?: Express.Multer.File }).file;
      if (!file || !file.buffer || file.buffer.length === 0) {
        res.status(422).json(ApiResponse.validationProblem(
          'avatar file is required',
          req.originalUrl,
          [{ field: 'avatar', message: 'multipart field "avatar" with an image file is required', code: 'REQUIRED', value: null }],
          requestId
        ));
        return;
      }
      const kind = detectImageKind(file.buffer);
      if (!kind) {
        // Magic-byte mismatch — content is not one of the four formats we
        // process, regardless of what the Content-Type header claimed. This
        // catches polyglot SVG/HTML masquerading as image/png at the door,
        // before sharp ever touches the bytes.
        res.status(415).json(ApiResponse.problemDetails(
          'unsupported-image-type',
          'Unsupported Image Type',
          415,
          'Image must be a real JPEG, PNG, WebP, or HEIC file.',
          req.originalUrl,
          { requestId }
        ));
        return;
      }
      let outBuf: Buffer;
      try {
        outBuf = await sharp(file.buffer, { failOn: 'error' })
          .rotate()                       // honor EXIF orientation (iPhone uploads)
          .resize(256, 256, { fit: 'cover' })
          .webp({ quality: 82 })
          .toBuffer();
      } catch (err: any) {
        // sharp throws on corrupt streams + on formats it can't decode
        // (e.g. HEIC requires libheif; sharp's prebuilt has it). Bubble a
        // clean problem+json so the client shows a useful error.
        res.status(422).json(ApiResponse.problemDetails(
          'image-decode-failed',
          'Image Decode Failed',
          422,
          err?.message ?? 'image could not be decoded',
          req.originalUrl,
          { requestId }
        ));
        return;
      }

      await fs.mkdir(AVATAR_DIR, { recursive: true });
      // Filename keyed on userId — overwriting is the point. The cache-bust
      // query string on the public URL handles browser-side staleness.
      const filename = `${userId}.webp`;
      await fs.writeFile(path.join(AVATAR_DIR, filename), outBuf);

      const version = Date.now();
      const avatarUrl = `/avatars/${filename}?v=${version}`;
      const updated = await this.userRepository.update(userId, { avatarUrl });

      res.status(200).json(ApiResponse.success({
        user: {
          id: updated.id,
          email: updated.email,
          display_name: updated.displayName,
          avatar_url: updated.avatarUrl,
          role: updated.role,
          isEmailVerified: updated.emailVerified,
          isActive: updated.isActive,
        },
      }, requestId));
    } catch (error: any) {
      this.logger.error('Avatar upload error', { requestId, error: error.message });
      const r = ApiResponse.internalServerProblem('Failed to upload avatar', req.originalUrl, requestId);
      res.setHeader('Content-Type', 'application/problem+json');
      res.status(500).json(r);
    }
  }

  async register(req: Request, res: Response): Promise<void> {
    const requestId = req.headers['x-request-id'] as string || uuidv4();
    const { originalUrl: path, method } = req;

    try {
      const { email, password, name, displayName } = req.body;

      // Fix documentation mismatch: accept both 'name' and 'displayName' for backward compatibility.
      // When neither is given, default to the email's local-part (alex@example.com → "gabriel") so a
      // human always carries a readable display name without forcing the field at signup.
      const localPart = typeof email === 'string' && email.includes('@') ? email.split('@')[0].trim().slice(0, 50) : '';
      const actualDisplayName = displayName || name || localPart;

      if (!actualDisplayName) {
        const response = ApiResponse.validationProblem(
          'Display name is required',
          path,
          [
            {
              field: 'displayName',
              message: 'Display name is required',
              code: 'REQUIRED',
              value: actualDisplayName
            }
          ],
          requestId
        );
        res.setHeader('Content-Type', 'application/problem+json');
        res.status(422).json(response);
        return;
      }

      const result = await this.registerUserUseCase.execute({
        email,
        password,
        display_name: actualDisplayName
      });

      // Fail-loud: a broken email pipe must surface as a 5xx on signup, not a
      // silent half-success that leaves users wondering why they never got a
      // verify link. dispatchVerifyEmail writes the token row then awaits the
      // provider — both have to succeed.
      const fresh = await this.userRepository.findById(result.user.id);
      if (!fresh) throw new Error(`Newly registered user ${result.user.id} not retrievable`);
      await this.dispatchVerifyEmail(fresh);

      // BFF (topology B2): seed the session cookies so the new account is signed
      // in via httpOnly cookies, not a browser-stored token.
      setSessionCookies(res, result.tokens.accessToken, result.tokens.refreshToken);

      // Tokens-in-body are OMITTED for the browser/cookie flow (default) and only
      // returned to an explicit non-browser API caller (X-Client-Type: api). The
      // cookies above are the session for browsers; echoing tokens to JS is pure
      // XSS-exfil surface.
      const response = ApiResponse.success(
        {
          user: result.user,
          ...(wantsTokensInBody(req) ? { tokens: result.tokens } : {}),
          message: 'Account created successfully'
        },
        requestId
      );

      res.status(201).json(response);
    } catch (error: any) {
      this.logger.error('Registration error', {
        requestId,
        error: error.message,
        code: error.code,
        field: error.field,
        path,
        method
      });

      // Use consistent error response format (not Problem JSON for errors)
      let statusCode = 400;
      let response;

      if (error.code === 'EMAIL_EXISTS' || error.code === 'USER_ALREADY_EXISTS') {
        statusCode = 409;
        response = ApiResponse.conflictProblem('User', 'email', req.body.email, path, requestId);
      } else if (error.code === 'VALIDATION_ERROR') {
        statusCode = 422;
        response = ApiResponse.validationProblem(
          error.message,
          path,
          [
            {
              field: error.field,
              message: error.message,
              code: 'VALIDATION_ERROR',
              value: null
            }
          ],
          requestId
        );
      } else if (error.details && Array.isArray(error.details)) {
        statusCode = 422;
        response = ApiResponse.validationProblem(
          'Validation failed',
          path,
          error.details,
          requestId
        );
      } else {
        statusCode = 500;
        // Don't leak the raw internal error.message into the response body (DEEP-AUDIT §re-verify
        // P1-27) — it's already logged server-side above ('Registration error'). Fixed client string.
        response = ApiResponse.internalServerProblem(
          'Registration failed due to internal server error',
          path,
          requestId
        );
      }

      res.setHeader('Content-Type', 'application/problem+json');
      res.status(statusCode).json(response);
    }
  }

  async login(req: Request, res: Response): Promise<void> {
    const requestId = req.headers['x-request-id'] as string || uuidv4();
    const { originalUrl: path, method } = req;

    try {
      const { email, password } = req.body;

      if (!email || !password) {
        const response = ApiResponse.validationProblem(
          'Email and password are required',
          path,
          [
            {
              field: !email ? 'email' : 'password',
              message: !email ? 'Email is required' : 'Password is required',
              code: 'REQUIRED',
              value: null
            }
          ],
          requestId
        );
        res.setHeader('Content-Type', 'application/problem+json');
        res.status(422).json(response);
        return;
      }

      const result = await this.loginUserUseCase.execute({
        email,
        password
      });

      // BFF (topology B2): the browser holds NO token — accounts-api sets the
      // httpOnly aw_at/aw_rt cookies and that's the session. The token body is
      // returned ONLY to non-browser callers (X-Client-Type: api — Authorization-
      // header flows, tests). For browser/cookie callers it's omitted: echoing
      // tokens into a JS-readable body is needless XSS-exfil surface (httpOnly
      // cookies aren't reachable from JS; a JSON body is).
      setSessionCookies(res, result.token, result.refreshToken);

      const response = ApiResponse.success(
        {
          user: result.user,
          ...(wantsTokensInBody(req)
            ? {
                tokens: {
                  accessToken: result.token,
                  refreshToken: result.refreshToken,
                  expiresIn: ACCESS_MAX_AGE_MS // real access TTL (was hardcoded 24h)
                }
              }
            : {}),
          message: 'Login successful'
        },
        requestId
      );

      res.json(response);
    } catch (error: any) {
      this.logger.error('Login error', {
        requestId,
        error: error.message,
        code: error.code,
        path,
        method
      });

      let response;
      let statusCode;

      // Properly differentiate error types
      if (error.code === 'INVALID_CREDENTIALS') {
        statusCode = 401;
        response = ApiResponse.invalidCredentialsProblem(path, requestId);
      } else if (error.code === 'ACCOUNT_INACTIVE') {
        statusCode = 403;
        response = ApiResponse.forbiddenProblem(
          'Account is inactive',
          path,
          requestId
        );
      } else if (error.code === 'ACCOUNT_LOCKED') {
        statusCode = 423;
        response = ApiResponse.lockedProblem(
          'Account is temporarily locked due to too many failed login attempts',
          path,
          requestId
        );
      } else if (error.code === 'VALIDATION_ERROR') {
        statusCode = 422;
        response = ApiResponse.validationProblem(
          error.message,
          path,
          [
            {
              field: error.field || 'credentials',
              message: error.message,
              code: 'VALIDATION_ERROR',
              value: null
            }
          ],
          requestId
        );
      } else {
        // Generic server error for unknown issues
        statusCode = 500;
        response = ApiResponse.internalServerProblem(
          'Login failed due to server error',
          path,
          requestId
        );
      }

      res.setHeader('Content-Type', 'application/problem+json');
      res.status(statusCode).json(response);
    }
  }

  // POST /v1/auth/logout-all — authenticated. Revokes every active session
  // for the caller and fans every jti to the shared Redis denylist so EVERY
  // service (not just accounts-api) rejects the tokens within one access-TTL
  // window. The fan-out itself lives in JwtTokenService.revokeAllUserTokens
  // (WS11 §2.2). 204 No Content on success — the caller's token is now dead;
  // there's nothing meaningful to return.
  async logoutAll(req: AuthenticatedRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const userId = req.tokenData?.userId;
      if (!userId) {
        const r = ApiResponse.authenticationProblem(req.originalUrl, requestId);
        res.setHeader('Content-Type', 'application/problem+json');
        res.status(401).json(r);
        return;
      }
      const revoked = await this.jwtTokenService.revokeAllUserTokens(userId);
      // BFF (topology B2): drop this browser's session cookies too.
      clearSessionCookies(res);
      this.logger.info('logout-all completed', { requestId, userId, revoked });
      res.status(204).end();
    } catch (error: any) {
      this.logger.error('logout-all error', { requestId, error: error.message });
      const r = ApiResponse.internalServerProblem('Failed to revoke sessions', req.originalUrl, requestId);
      res.setHeader('Content-Type', 'application/problem+json');
      res.status(500).json(r);
    }
  }

  // POST /v1/auth/change-password — authenticated (G-SM-12). Verify the current
  // password, set the new one, then tear down EVERY session (RFC 9700: a
  // credential change invalidates all tokens) and re-issue a fresh session for
  // THIS browser so the user isn't bounced to login.
  async changePassword(req: AuthenticatedRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const userId = req.tokenData?.userId;
      if (!userId) {
        res.setHeader('Content-Type', 'application/problem+json');
        res.status(401).json(ApiResponse.authenticationProblem(req.originalUrl, requestId));
        return;
      }
      const { currentPassword, newPassword } = req.body ?? {};
      if (!currentPassword || !newPassword || String(newPassword).length < 8) {
        res.setHeader('Content-Type', 'application/problem+json');
        res.status(422).json(ApiResponse.validationProblem(
          'currentPassword and a newPassword (≥8 chars) are required',
          req.originalUrl,
          [{ field: !currentPassword ? 'currentPassword' : 'newPassword', message: 'Required (newPassword ≥8 chars)', code: 'REQUIRED', value: null }],
          requestId
        ));
        return;
      }
      const user = await this.userRepository.findById(userId);
      if (!user) {
        res.setHeader('Content-Type', 'application/problem+json');
        res.status(401).json(ApiResponse.authenticationProblem(req.originalUrl, requestId));
        return;
      }
      const ok = await this.userRepository.verifyPassword(user, currentPassword);
      if (!ok) {
        res.setHeader('Content-Type', 'application/problem+json');
        res.status(401).json(ApiResponse.invalidCredentialsProblem(req.originalUrl, requestId));
        return;
      }
      await this.userRepository.updatePassword(userId, newPassword);
      await this.jwtTokenService.revokeAllUserTokens(userId);
      // Re-issue THIS browser's session via the first-party web/BFF flow.
      const tokens = await this.jwtTokenService.generateTokenPair(user, WEB_BFF_CLIENT_ID, {
        ipAddress: req.ip,
        userAgent: req.get('User-Agent'),
      });
      setSessionCookies(res, tokens.accessToken, tokens.refreshToken);
      res.json(ApiResponse.success({ message: 'Password changed — all other sessions signed out' }, requestId));
    } catch (error: any) {
      this.logger.error('change-password error', { requestId, error: error.message });
      res.setHeader('Content-Type', 'application/problem+json');
      res.status(500).json(ApiResponse.internalServerProblem('Failed to change password', req.originalUrl, requestId));
    }
  }

  // GET /v1/auth/sessions — authenticated (G-SM-13). The caller's active sessions
  // for a "devices" UI; the current session is flagged.
  async listSessions(req: AuthenticatedRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const userId = req.tokenData?.userId;
      if (!userId) {
        res.setHeader('Content-Type', 'application/problem+json');
        res.status(401).json(ApiResponse.authenticationProblem(req.originalUrl, requestId));
        return;
      }
      const sessions = await this.jwtTokenService.listUserSessions(userId);
      const current = req.tokenData?.sessionId;
      res.json(ApiResponse.success({
        sessions: sessions.map((s) => ({ ...s, current: s.id === current })),
      }, requestId));
    } catch (error: any) {
      this.logger.error('list-sessions error', { requestId, error: error.message });
      res.setHeader('Content-Type', 'application/problem+json');
      res.status(500).json(ApiResponse.internalServerProblem('Failed to list sessions', req.originalUrl, requestId));
    }
  }

  // DELETE /v1/auth/sessions/:id — authenticated (G-SM-13). Revoke one of the
  // caller's OWN sessions ("log out other device") + denylist it. 404 when the
  // id isn't an active session of this user (ownership-checked in the service).
  async revokeSession(req: AuthenticatedRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const userId = req.tokenData?.userId;
      if (!userId) {
        res.setHeader('Content-Type', 'application/problem+json');
        res.status(401).json(ApiResponse.authenticationProblem(req.originalUrl, requestId));
        return;
      }
      const ok = await this.jwtTokenService.revokeUserSession(userId, req.params.id);
      if (!ok) {
        res.setHeader('Content-Type', 'application/problem+json');
        res.status(404).json(ApiResponse.problemDetails('session-not-found', 'Session Not Found', 404, 'No such active session for this account.', req.originalUrl, { requestId }));
        return;
      }
      res.status(204).end();
    } catch (error: any) {
      this.logger.error('revoke-session error', { requestId, error: error.message });
      res.setHeader('Content-Type', 'application/problem+json');
      res.status(500).json(ApiResponse.internalServerProblem('Failed to revoke session', req.originalUrl, requestId));
    }
  }

  async logout(req: Request, res: Response): Promise<void> {
    const requestId = uuidv4();

    try {
      // Revoke the session backing this token so it can't be reused (logout is
      // reached through the authenticate middleware, so the token is valid here).
      const authHeader = req.headers.authorization;
      const token = (authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : undefined)
        ?? parseCookie(req.headers.cookie, ACCESS_COOKIE);
      if (token) {
        await this.jwtTokenService.revokeToken(token);

        // WS11 §2.2 — also write the jti to the shared Redis denylist so EVERY
        // verifier (not just accounts-api's DB check) honors this logout within
        // one access-TTL window. Decode (not verify — middleware already verified)
        // to pull jti + exp; clamp TTL to the token's remaining life, capped at
        // the default 15m. Best-effort: a Redis outage here doesn't fail logout —
        // subsequent verifies fail-CLOSED so the security invariant holds.
        const decoded = jwt.decode(token) as { jti?: string; exp?: number } | null;
        if (decoded?.jti) {
          const nowSeconds = Math.floor(Date.now() / 1000);
          const remaining = decoded.exp ? Math.max(1, decoded.exp - nowSeconds) : DEFAULT_DENYLIST_TTL_SECONDS;
          await denylistRevoke(decoded.jti, Math.min(remaining, DEFAULT_DENYLIST_TTL_SECONDS));
        }
      }

      // BFF (topology B2): drop the session cookies so the browser is signed out.
      clearSessionCookies(res);

      const response = ApiResponse.success(
        { message: 'Logout successful' },
        requestId
      );

      res.json(response);
    } catch (error: any) {
      this.logger.error('Logout error', {
        requestId,
        error: error.message
      });

      const response = ApiResponse.internalServerProblem(
        'Failed to logout',
        req.originalUrl,
        requestId
      );

      res.setHeader('Content-Type', 'application/problem+json');
      res.status(500).json(response);
    }
  }

  async profile(req: AuthenticatedRequest, res: Response): Promise<void> {
    const requestId = uuidv4();

    try {
      // User data is available from the JWT token
      const tokenData = req.tokenData;

      if (!tokenData) {
        const response = ApiResponse.authenticationProblem(req.originalUrl, requestId);
        res.setHeader('Content-Type', 'application/problem+json');
        res.status(401).json(response);
        return;
      }

      // /v1/auth/me is the canonical identity hydration endpoint for the
      // console-web shell (see apps/console-web/src/shared/types/auth.ts:User).
      // The shape was previously token-only (id/email/flags) and omitted
      // display_name + role, breaking the type contract — F4 in the
      // cross-app QA report. Hydrate from the DB so display_name reflects
      // current state (renames propagate without a re-login).
      //
      // role: identity here is GLOBAL — per-workspace roles
      // (owner/maintainer/...) live on workspace_members and are picked up by
      // each workspace's principal context. The platform-wide claim is just
      // "user" (the platform has no global admin tier today). Frontend reads
      // a string, so we return 'user' as a stable scalar.
      const user = await this.userRepository.findById(tokenData.userId);
      if (!user) {
        const response = ApiResponse.authenticationProblem(req.originalUrl, requestId);
        res.setHeader('Content-Type', 'application/problem+json');
        res.status(401).json(response);
        return;
      }

      const response = ApiResponse.success(
        {
          user: {
            id: user.id,
            email: user.email,
            display_name: user.displayName,
            avatar_url: user.avatarUrl,
            role: user.role,
            isEmailVerified: user.emailVerified,
            isActive: user.isActive
          }
        },
        requestId
      );

      res.json(response);
    } catch (error: any) {
      this.logger.error('Profile error', {
        requestId,
        error: error.message
      });

      const response = ApiResponse.internalServerProblem(
        'Failed to retrieve profile',
        req.originalUrl,
        requestId
      );

      res.setHeader('Content-Type', 'application/problem+json');
      res.status(500).json(response);
    }
  }

  async refreshToken(req: Request, res: Response): Promise<void> {
    const requestId = uuidv4();
    const { originalUrl: path, method } = req;

    try {
      // BFF (topology B2): the browser sends NO body — the refresh token rides
      // the path-scoped httpOnly `aw_rt` cookie. Body still accepted for
      // non-browser callers (tests, Authorization-header flows).
      const refreshToken: string | undefined =
        req.body?.refreshToken ?? parseCookie(req.headers.cookie, REFRESH_COOKIE);

      if (!refreshToken) {
        const response = ApiResponse.validationProblem(
          'Refresh token is required',
          path,
          [
            {
              field: 'refreshToken',
              message: 'Refresh token is required',
              code: 'REQUIRED',
              value: refreshToken
            }
          ],
          requestId
        );
        res.setHeader('Content-Type', 'application/problem+json');
        res.status(422).json(response);
        return;
      }

      // Get device information for security logging
      const deviceInfo = {
        ipAddress: req.ip,
        userAgent: req.get('User-Agent'),
        deviceFingerprint: req.get('X-Device-Fingerprint')
      };

      // Use token service to refresh tokens. This is the first-party web/BFF
      // refresh endpoint, so it presents WEB_BFF_CLIENT_ID: refreshing a session
      // bound to a DIFFERENT client (e.g. an extension-issued RT) is rejected and
      // the family revoked (RFC 9700 client-binding).
      const newTokens = await this.jwtTokenService.refreshTokens(refreshToken, WEB_BFF_CLIENT_ID, deviceInfo);

      // BFF (topology B2): rotate the httpOnly cookies to the fresh pair so the
      // browser's session continues with zero token handling in JS.
      setSessionCookies(res, newTokens.accessToken, newTokens.refreshToken);

      const response = ApiResponse.success(
        {
          tokens: {
            accessToken: newTokens.accessToken,
            refreshToken: newTokens.refreshToken,
            expiresIn: newTokens.expiresIn,
            expiresAt: newTokens.expiresAt.toISOString()
          },
          sessionId: newTokens.sessionId,
          message: 'Tokens refreshed successfully'
        },
        requestId
      );

      res.status(200).json(response);
    } catch (error: any) {
      this.logger.error('Token refresh error', {
        requestId,
        error: error.message,
        path,
        method
      });

      let statusCode = 401;
      let response;

      if (error.message.includes('Invalid or revoked')) {
        response = ApiResponse.authenticationProblem(path, requestId);
      } else if (error.message.includes('User not found')) {
        response = ApiResponse.authenticationProblem(path, requestId);
      } else {
        statusCode = 500;
        response = ApiResponse.internalServerProblem(
          'Token refresh failed due to internal server error',
          path,
          requestId
        );
      }

      res.setHeader('Content-Type', 'application/problem+json');
      res.status(statusCode).json(response);
    }
  }

  async validateSession(req: AuthenticatedRequest, res: Response): Promise<void> {
    const requestId = uuidv4();

    try {
      if (!req.tokenData?.userId) {
        const response = ApiResponse.authenticationProblem(req.originalUrl, requestId);
        res.setHeader('Content-Type', 'application/problem+json');
        res.status(401).json(response);
        return;
      }

      // Return user data from token
      const response = ApiResponse.success(
        {
          id: req.tokenData.userId,
          email: req.tokenData.email,
          isEmailVerified: req.tokenData.isEmailVerified,
          isActive: req.tokenData.isActive,
          message: 'Session is valid'
        },
        requestId
      );

      res.status(200).json(response);
    } catch (error: any) {
      this.logger.error('Session validation error', {
        requestId,
        error: error.message
      });

      const response = ApiResponse.internalServerProblem(
        'Failed to validate session',
        req.originalUrl,
        requestId
      );

      res.setHeader('Content-Type', 'application/problem+json');
      res.status(500).json(response);
    }
  }

  // POST /v1/auth/verify-email/request — authenticated. Re-issues a verify
  // token for the caller and (re)sends the email. Already-verified users get
  // a 200 with `alreadyVerified: true` so the UI can render a stable success.
  async requestEmailVerification(req: AuthenticatedRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const userId = req.tokenData?.userId;
      if (!userId) {
        const r = ApiResponse.authenticationProblem(req.originalUrl, requestId);
        res.setHeader('Content-Type', 'application/problem+json');
        res.status(401).json(r);
        return;
      }
      const user = await this.userRepository.findById(userId);
      if (!user) {
        const r = ApiResponse.authenticationProblem(req.originalUrl, requestId);
        res.setHeader('Content-Type', 'application/problem+json');
        res.status(401).json(r);
        return;
      }
      if (user.emailVerified) {
        res.status(200).json(ApiResponse.success({ alreadyVerified: true, message: 'Email already verified' }, requestId));
        return;
      }
      await this.dispatchVerifyEmail(user);
      res.status(200).json(ApiResponse.success({ sent: true, message: 'Verification email sent' }, requestId));
    } catch (error: any) {
      this.logger.error('verify-email request error', { requestId, error: error.message });
      const r = ApiResponse.internalServerProblem('Failed to send verification email', req.originalUrl, requestId);
      res.setHeader('Content-Type', 'application/problem+json');
      res.status(500).json(r);
    }
  }

  // GET /v1/auth/verify-email/confirm?token=… — public. Resolves the token,
  // flips is_email_verified true, clears the token columns (single-use).
  async confirmEmailVerification(req: Request, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const token = typeof req.query?.token === 'string' ? req.query.token : '';
      if (!token) {
        res.status(422).json(ApiResponse.validationProblem(
          'token query parameter is required',
          req.originalUrl,
          [{ field: 'token', message: 'token is required', code: 'REQUIRED', value: token }],
          requestId
        ));
        return;
      }
      const user = await this.userRepository.confirmEmailVerification(token);
      if (!user) {
        // Don't distinguish unknown vs expired — both look the same to a
        // legitimate user (re-request) and to an attacker (no oracle).
        res.status(400).json(ApiResponse.problemDetails(
          'invalid-token', 'Invalid or expired token', 400,
          'This verification link is invalid or has expired. Please request a new one.',
          req.originalUrl, { requestId }
        ));
        return;
      }
      res.status(200).json(ApiResponse.success({
        verified: true,
        user: {
          id: user.id,
          email: user.email,
          email_verified: user.emailVerified
        },
        message: 'Email verified successfully'
      }, requestId));
    } catch (error: any) {
      this.logger.error('verify-email confirm error', { requestId, error: error.message });
      const r = ApiResponse.internalServerProblem('Failed to confirm email verification', req.originalUrl, requestId);
      res.setHeader('Content-Type', 'application/problem+json');
      res.status(500).json(r);
    }
  }

  // POST /v1/auth/password-reset/request {email} — public. ALWAYS returns 200
  // regardless of whether the email exists, so the response can't be used to
  // enumerate accounts. If the email is unknown we still log it (server-side).
  async requestPasswordReset(req: Request, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
      // Validate shape but DON'T fail-loud on unknown-account.
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        res.status(422).json(ApiResponse.validationProblem(
          'A valid email address is required',
          req.originalUrl,
          [{ field: 'email', message: 'valid email required', code: 'INVALID_VALUE', value: email }],
          requestId
        ));
        return;
      }
      const user = await this.userRepository.findByEmail(email);
      if (user && user.isActive) {
        const token = mintToken();
        const expiresAt = new Date(Date.now() + PASSWORD_RESET_TTL_MINUTES * 60 * 1000);
        await this.userRepository.setPasswordResetToken(user.id, token, expiresAt);
        const link = `${APP_URL()}/auth/reset-password?token=${encodeURIComponent(token)}`;
        try {
          await sendTemplated({
            to: user.email,
            template: 'password-reset',
            props: {
              displayName: user.displayName || '',
              resetUrl: link,
              ttlMinutes: PASSWORD_RESET_TTL_MINUTES
            },
            replyTo: REPLY_TO,
            idempotencyKey: `pwreset:${user.id}:${token.slice(0, 12)}`
          });
        } catch (err: any) {
          this.logger.warn('password-reset send failed (token still stored)', {
            userId: user.id,
            error: err.message
          });
        }
      } else {
        // Log server-side so ops can see request-volume, but the response is identical.
        this.logger.info('password-reset request for unknown/inactive email', { email });
      }
      // Always 200, identical shape — anti-enumeration.
      res.status(200).json(ApiResponse.success({
        message: 'If an account exists for that email, a reset link has been sent.'
      }, requestId));
    } catch (error: any) {
      this.logger.error('password-reset request error', { requestId, error: error.message });
      const r = ApiResponse.internalServerProblem('Failed to process password reset request', req.originalUrl, requestId);
      res.setHeader('Content-Type', 'application/problem+json');
      res.status(500).json(r);
    }
  }

  // POST /v1/auth/password-reset/confirm {token, newPassword} — public.
  // Resolves the token, hashes + stores the new password, clears the token
  // (single-use). Also clears any failed-login lockout so the user can sign in.
  async confirmPasswordReset(req: Request, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const token = typeof req.body?.token === 'string' ? req.body.token : '';
      const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';
      const errors: any[] = [];
      if (!token) errors.push({ field: 'token', message: 'token is required', code: 'REQUIRED', value: token });
      if (!newPassword) errors.push({ field: 'newPassword', message: 'newPassword is required', code: 'REQUIRED', value: null });
      else if (!User.isValidPassword(newPassword)) {
        errors.push({
          field: 'newPassword',
          message: 'Password must be ≥8 chars with upper, lower, number, and special (!@#$%^&*)',
          code: 'WEAK_PASSWORD',
          value: null
        });
      }
      if (errors.length) {
        res.status(422).json(ApiResponse.validationProblem('Invalid reset payload', req.originalUrl, errors, requestId));
        return;
      }
      const user = await this.userRepository.resetPasswordWithToken(token, newPassword);
      if (!user) {
        res.status(400).json(ApiResponse.problemDetails(
          'invalid-token', 'Invalid or expired token', 400,
          'This password reset link is invalid or has expired. Please request a new one.',
          req.originalUrl, { requestId }
        ));
        return;
      }
      // F-MED-1 — a successful reset MUST kill every existing session so a
      // user resetting because they suspect token theft can't be tailed
      // through a stolen access/refresh token until natural expiry.
      // revokeAllUserTokens flips the DB sessions AND fans every jti to the
      // shared Redis denylist (WS11 §2.2), so EVERY service (not just
      // accounts-api) rejects within one access-TTL window. Best-effort
      // logging on failure — the password is already rotated, so refusing
      // here would leave the user unable to log in with their new password.
      try {
        const revoked = await this.jwtTokenService.revokeAllUserTokens(user.id);
        this.logger.info('password-reset → all sessions revoked', { requestId, userId: user.id, revoked });
      } catch (revokeErr: any) {
        this.logger.error('password-reset session revoke failed (password still rotated)', {
          requestId,
          userId: user.id,
          error: revokeErr.message
        });
      }
      res.status(200).json(ApiResponse.success({
        reset: true,
        user: { id: user.id, email: user.email },
        message: 'Password reset successfully'
      }, requestId));
    } catch (error: any) {
      this.logger.error('password-reset confirm error', { requestId, error: error.message });
      const r = ApiResponse.internalServerProblem('Failed to reset password', req.originalUrl, requestId);
      res.setHeader('Content-Type', 'application/problem+json');
      res.status(500).json(r);
    }
  }
}