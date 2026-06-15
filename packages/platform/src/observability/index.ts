// NEXT-4B observability — public surface for backend services.

export { createLogger, withLogContext, getCurrentLogContext, silentLogger } from './logger';
export type { Logger, LogContext, CreateLoggerOptions } from './logger';
export { requestLogContext, requestLogger } from './middleware';
export type {
  RequestLogContextOptions,
  RequestLoggerOptions,
  RequestLogStore,
  RequestLogRow,
} from './middleware';
export { PostgresRequestLogStore } from './PostgresRequestLogStore';
export { redactBody } from './redact';
export { initSentry, withNatsTrace, currentTraceHeaders, jsPublishWithTrace, setupExpressErrorHandler, captureException, captureMessage } from './sentry';
export type { InitSentryOptions } from './sentry';
export { createLoopDeathHandler } from './loopDeath';
