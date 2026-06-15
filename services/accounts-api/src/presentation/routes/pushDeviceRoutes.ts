// 🔴 PRESENTATION — /v1/me/push-* owner-scoped Web Push subscription routes.
//
// Owner-only by construction: every row is keyed to req.tokenData.userId (no
// `:userId` param to spoof), mirroring meRoutes. The browser calls these to learn
// the VAPID public key, register its PushManager subscription, list its devices,
// and unsubscribe. Mount target: /v1/me (after createMeRoutes) in server.ts.

import { Router, type Request, type Response, type RequestHandler } from 'express';
import { z } from 'zod';
import { ApiResponse, rateLimit } from '@nomik/platform';
import type { PushDeviceRepository } from '@domain/repositories/PushDeviceRepository';
import type { AuthenticatedRequest } from '@presentation/controllers/AuthController';

// SSRF guard for the push endpoint (the server later POSTs to this URL via
// WebPushSender). Without this, an authenticated caller could register an
// endpoint pointing at an internal host / cloud-metadata IP and turn the push
// dispatcher into a blind SSRF probe. We pin the endpoint to https:// on a known
// push-service host AND reject any endpoint whose host is a literal
// private/loopback/link-local IP. Suffix-matched so subdomains
// (e.g. fcm.googleapis.com) are covered.
const PUSH_HOST_SUFFIXES = [
  'fcm.googleapis.com',
  'googleapis.com',
  'updates.push.services.mozilla.com',
  'push.apple.com',
  'notify.windows.com',
] as const;

function hostMatchesPushAllowlist(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/\.$/, '');
  return PUSH_HOST_SUFFIXES.some((suffix) => h === suffix || h.endsWith(`.${suffix}`));
}

// Reject endpoints whose hostname is a literal private/loopback/link-local IP.
// This is best-effort defence-in-depth alongside the allowlist (a real push
// service never resolves to these); we don't do active DNS resolution here.
function isPrivateOrLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, ''); // strip IPv6 brackets
  // IPv4 dotted-quad
  const v4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 127) return true;                       // 127.0.0.0/8 loopback
    if (a === 10) return true;                         // 10.0.0.0/8
    if (a === 172 && b >= 16 && b <= 31) return true;  // 172.16.0.0/12
    if (a === 192 && b === 168) return true;           // 192.168.0.0/16
    if (a === 169 && b === 254) return true;           // 169.254.0.0/16 link-local
    return false;
  }
  // IPv6 (only catch the literal cases the audit calls out)
  if (h === '::1') return true;                                       // loopback
  if (/^f[cd][0-9a-f]{2}:/.test(h)) return true;                      // fc00::/7 ULA
  if (/^fe[89ab][0-9a-f]:/.test(h)) return true;                      // fe80::/10 link-local
  return false;
}

// Shared refinement: a registrable web-push endpoint must be https:// on a
// known push host and must not point at a private/loopback/link-local IP.
function isSafePushEndpoint(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:') return false;
  if (isPrivateOrLoopbackHost(u.hostname)) return false;
  return hostMatchesPushAllowlist(u.hostname);
}

const pushEndpoint = z
  .string()
  .url()
  .max(2048)
  .refine(isSafePushEndpoint, {
    message: 'endpoint must be an https URL on a known push service (fcm/apple/mozilla/windows); private hosts are rejected',
  });

const registerBody = z.object({
  endpoint: pushEndpoint,
  keys: z
    .object({
      p256dh: z.string().min(1).max(512),
      auth: z.string().min(1).max(512),
    })
    .optional(),
  kind: z.enum(['web', 'ios', 'android']).optional(),
  label: z.string().max(120).optional(),
});

const unsubscribeBody = z.object({ endpoint: pushEndpoint });

const limitWriteByUser: RequestHandler = rateLimit({ by: 'user', max: 20, windowMs: 60_000 });

export function createPushDeviceRoutes(
  devices: PushDeviceRepository,
  vapidPublicKey: string,
  authMiddleware: RequestHandler,
): Router {
  const router = Router();

  const userIdOf = (req: Request): string | undefined =>
    (req as AuthenticatedRequest).tokenData?.userId;

  // GET /push-config — the VAPID public key the browser needs before it can call
  // PushManager.subscribe(). Non-secret, but kept behind auth for a clean surface.
  // `enabled:false` tells the FE not to even prompt (no server keys configured).
  router.get('/push-config', authMiddleware, (_req: Request, res: Response) => {
    res.json(ApiResponse.success({ vapidPublicKey: vapidPublicKey || null, enabled: Boolean(vapidPublicKey) }));
  });

  // GET /push-devices — the caller's live devices (never the raw keys).
  router.get('/push-devices', authMiddleware, async (req: Request, res: Response) => {
    const userId = userIdOf(req);
    if (!userId) { res.status(401).json(ApiResponse.authenticationProblem(req.originalUrl)); return; }
    const list = await devices.listForUser(userId);
    res.json(ApiResponse.success({
      devices: list.map((d) => ({
        id: d.id,
        kind: d.kind,
        label: d.label,
        createdAt: d.createdAt,
        lastSeenAt: d.lastSeenAt,
        lastSuccessAt: d.lastSuccessAt,
      })),
    }));
  });

  // POST /push-devices — register/refresh this browser's subscription (UPSERT on
  // endpoint). Body is the shape of PushSubscription.toJSON(): {endpoint, keys}.
  router.post('/push-devices', authMiddleware, limitWriteByUser, async (req: Request, res: Response) => {
    const userId = userIdOf(req);
    if (!userId) { res.status(401).json(ApiResponse.authenticationProblem(req.originalUrl)); return; }
    const parsed = registerBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json(ApiResponse.validationProblem(parsed.error.issues[0]?.message ?? 'invalid body', req.originalUrl, []));
      return;
    }
    const { endpoint, keys, kind, label } = parsed.data;
    if ((kind ?? 'web') === 'web' && !keys) {
      res.status(422).json(ApiResponse.validationProblem('web push requires keys.p256dh + keys.auth', req.originalUrl, []));
      return;
    }
    const userAgent = (req.headers['user-agent'] as string | undefined)?.slice(0, 256) ?? null;
    const device = await devices.register({
      userId,
      kind: kind ?? 'web',
      endpoint,
      p256dh: keys?.p256dh ?? null,
      auth: keys?.auth ?? null,
      userAgent,
      label: label ?? null,
    });
    res.status(201).json(ApiResponse.success({ id: device.id, kind: device.kind }));
  });

  // POST /push-devices/unsubscribe — the browser unsubscribed; it knows its
  // endpoint, not the row id. Idempotent.
  router.post('/push-devices/unsubscribe', authMiddleware, async (req: Request, res: Response) => {
    const userId = userIdOf(req);
    if (!userId) { res.status(401).json(ApiResponse.authenticationProblem(req.originalUrl)); return; }
    const parsed = unsubscribeBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json(ApiResponse.validationProblem(parsed.error.issues[0]?.message ?? 'invalid body', req.originalUrl, []));
      return;
    }
    const removed = await devices.removeOwnedByEndpoint(userId, parsed.data.endpoint);
    res.json(ApiResponse.success({ removed }));
  });

  // DELETE /push-devices/:id — remove one device the caller owns.
  router.delete('/push-devices/:id', authMiddleware, async (req: Request, res: Response) => {
    const userId = userIdOf(req);
    if (!userId) { res.status(401).json(ApiResponse.authenticationProblem(req.originalUrl)); return; }
    const id = z.string().uuid().safeParse(req.params.id);
    if (!id.success) { res.status(422).json(ApiResponse.validationProblem('device id must be a uuid', req.originalUrl, [])); return; }
    const removed = await devices.removeOwned(userId, id.data);
    if (!removed) { res.status(404).json(ApiResponse.problemDetails('not-found', 'Not Found', 404, 'no such device', req.originalUrl, { code: 'not_found' })); return; }
    res.json(ApiResponse.success({ removed: true }));
  });

  return router;
}
