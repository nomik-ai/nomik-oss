// WS8 notifications module — public surface.
//
// Construct one NotificationsModule per process; wire its routes via
// createNotificationRoutes; start the DigestScheduler if you want in-process
// 8am-UTC posting. The classifier is exported as a pure helper so producers
// and tests can run routing decisions without standing up the module.

export { NotificationsModule } from './application/NotificationsModule';
export { classify } from './domain/classifier';
export { buildAgentNotice } from './domain/agentNotice';
export type { AgentNoticeInput, NoticePriority } from './domain/agentNotice';
export { NotificationController } from './presentation/NotificationController';
export type { ApprovalActionResolver } from './presentation/NotificationController';
export { createNotificationRoutes } from './presentation/notificationRoutes';
export { DigestScheduler } from './application/DigestScheduler';
export { ReminderScheduler } from './application/ReminderScheduler';
export { NotificationGcScheduler } from './application/NotificationGcScheduler';
export { NotificationsNatsSubscriber } from './infrastructure/NotificationsNatsSubscriber';
export { PostgresNotificationRepository } from './infrastructure/PostgresNotificationRepository';
export { DeliveryDispatcher } from './application/DeliveryDispatcher';
export { NotificationLiveHub } from './application/NotificationLiveHub';
export type { NotifyDeliverFn, DeliverPayload } from './application/DeliveryDispatcher';
export { NotificationActionGrantRepository } from './infrastructure/NotificationActionGrantRepository';
export type { NotificationRepository } from './domain/NotificationRepository';
export { DigestComposer } from './application/DigestComposer';
export type {
  NotificationRow,
  NotificationInsert,
  NotificationPrefs,
  NotificationStatus,
  RoutingDecision,
  DeliveryChannel,
} from './domain/types';
