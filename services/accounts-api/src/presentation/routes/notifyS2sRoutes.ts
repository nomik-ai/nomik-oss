// 🔴 PRESENTATION — internal s2s delivery endpoint, pinned to workspaces-api.
//
// The workspaces-api DeliveryDispatcher calls POST /v1/internal/_s2s/notify/deliver
// once per (notification, user) it decides to push/email. accounts-api owns the
// devices + VAPID + email, so the notification plane never touches an endpoint.
// requireServiceAuth('workspaces-api') ensures only that peer can drive delivery.

import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { requireServiceAuth, ApiResponse, type Logger } from '@nomik/platform';
import type { DeliverNotificationUseCase } from '@application/usecases/DeliverNotificationUseCase';

const deliverBody = z.object({
  userId: z.string().uuid(),
  notification: z.object({
    id: z.string().min(1),
    workspaceId: z.string().uuid(),
    deliveryId: z.string().max(64).optional(),
    eventType: z.string().min(1),
    class: z.string().min(1),
    title: z.string().min(1).max(300),
    body: z.string().max(2000).nullish(),
    priority: z.enum(['low', 'normal', 'high', 'critical']),
    channels: z.array(z.enum(['push', 'email'])).min(1),
    deepLink: z.string().max(512).optional(),
    tag: z.string().max(64).optional(),
    actions: z
      .array(z.object({ action: z.string().max(32), title: z.string().max(64) }))
      .max(4)
      .optional(),
    actionToken: z.string().max(512).optional(),
  }),
});

export function createNotifyS2sRoutes(
  deliver: DeliverNotificationUseCase,
  logger: Logger,
): Router {
  const router = Router();
  router.use(requireServiceAuth('workspaces-api'));

  router.post('/deliver', async (req: Request, res: Response): Promise<void> => {
    const parsed = deliverBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json(ApiResponse.validationProblem(parsed.error.issues[0]?.message ?? 'invalid body', req.originalUrl, []));
      return;
    }
    try {
      const result = await deliver.execute({
        userId: parsed.data.userId,
        notification: {
          ...parsed.data.notification,
          body: parsed.data.notification.body ?? undefined,
        },
      });
      res.json(ApiResponse.success(result));
    } catch (err: unknown) {
      logger.error?.('notify.s2s.deliver failed', {
        userId: parsed.data.userId,
        error: err instanceof Error ? err.message : String(err),
      });
      res.status(500).json(ApiResponse.problemDetails('deliver-failed', 'Internal Server Error', 500, 'delivery failed', req.originalUrl, { code: 'deliver_failed' }));
    }
  });

  return router;
}
