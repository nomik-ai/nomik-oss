// HTTP response builder — the {success,data,metadata} envelope + RFC 9457
// problem+json errors. Reconciled superset of the four per-service copies
// (auth was the superset; agent/sandbox/workspace were subsets).

import { v4 as uuidv4 } from 'uuid';
import type {
  ApiSuccessResponse,
  ApiErrorResponse,
  ApiError,
  ProblemDetailsResponse,
  ErrorCode,
  ValidationError,
  ApiErrorMetadata
} from '../types';

export class ApiResponse {
  private static serviceName = 'platform';
  private static baseUrl = 'https://api.nomik.ai';

  static setServiceName(name: string): void {
    this.serviceName = name;
  }

  // ── Success ────────────────────────────────────────────────────────────────
  static success<T>(
    data: T,
    requestId?: string,
    pagination?: { page: number; limit: number; total: number }
  ): ApiSuccessResponse<T> {
    const metadata: any = {
      timestamp: new Date().toISOString(),
      requestId: requestId || uuidv4(),
      service: this.serviceName
    };

    if (pagination) {
      metadata.pagination = {
        ...pagination,
        hasNext: pagination.page * pagination.limit < pagination.total,
        hasPrev: pagination.page > 1
      };
    }

    return { success: true, data, metadata };
  }

  // ── RFC 9457 problem details ─────────────────────────────────────────────────
  // `code` is the stable snake_case machine-readable identifier from
  // packages/platform/src/http/ErrorCodes. The RFC `type` URI is for humans
  // following the link; consumers (MCP dispatcher, UI, retries) parse `code`.
  // See docs/specs/IDENTITY-UNIFICATION.md §1.5.
  static problemDetails(
    type: string,
    title: string,
    status: number,
    detail: string,
    instance: string,
    options: { code?: string; requestId?: string; traceId?: string; errors?: ValidationError[] } = {}
  ): ProblemDetailsResponse {
    return {
      type: `${this.baseUrl}/problems/${type}`,
      title,
      status,
      detail,
      instance,
      code: options.code,
      timestamp: new Date().toISOString(),
      requestId: options.requestId || uuidv4(),
      service: this.serviceName,
      traceId: options.traceId,
      errors: options.errors
    };
  }

  // Alias matching the @nomik/platform §3 contract surface.
  static problem(
    type: string,
    title: string,
    status: number,
    detail: string,
    instance: string,
    options: { code?: string; requestId?: string; traceId?: string; errors?: ValidationError[] } = {}
  ): ProblemDetailsResponse {
    return this.problemDetails(type, title, status, detail, instance, options);
  }

  static validationProblem(
    detail: string,
    instance: string,
    errors: ValidationError[],
    requestId?: string
  ): ProblemDetailsResponse {
    return this.problemDetails('validation-error', 'Validation Failed', 422, detail, instance, {
      requestId,
      errors
    });
  }

  static authenticationProblem(instance: string, requestId?: string, code: string = 'auth_required'): ProblemDetailsResponse {
    return this.problemDetails(
      'authentication-required',
      'Authentication Required',
      401,
      'Authentication is required to access this resource',
      instance,
      { code, requestId }
    );
  }

  static invalidCredentialsProblem(instance: string, requestId?: string): ProblemDetailsResponse {
    return this.problemDetails(
      'invalid-credentials',
      'Invalid Credentials',
      401,
      'The provided email or password is incorrect',
      instance,
      { requestId }
    );
  }

  static authorizationProblem(instance: string, requestId?: string): ProblemDetailsResponse {
    return this.problemDetails(
      'insufficient-permissions',
      'Insufficient Permissions',
      403,
      'You do not have permission to access this resource',
      instance,
      { requestId }
    );
  }

  static conflictProblem(
    resource: string,
    field: string,
    value: string,
    instance: string,
    requestId?: string
  ): ProblemDetailsResponse {
    return this.problemDetails(
      'resource-conflict',
      'Resource Conflict',
      409,
      `${resource} with ${field} '${value}' already exists`,
      instance,
      { requestId }
    );
  }

  static notFoundProblem(
    resource: string,
    id: string,
    instance: string,
    requestId?: string
  ): ProblemDetailsResponse {
    return this.problemDetails(
      'resource-not-found',
      'Resource Not Found',
      404,
      `${resource} with ID '${id}' not found`,
      instance,
      { requestId }
    );
  }

  static internalServerProblem(
    detail: string,
    instance: string,
    requestId?: string,
    traceId?: string
  ): ProblemDetailsResponse {
    return this.problemDetails(
      'internal-server-error',
      'Internal Server Error',
      500,
      detail,
      instance,
      { requestId, traceId }
    );
  }

  static forbiddenProblem(detail: string, instance: string, requestId?: string, code?: string): ProblemDetailsResponse {
    return this.problemDetails('forbidden', 'Forbidden', 403, detail, instance, { code, requestId });
  }

  static lockedProblem(detail: string, instance: string, requestId?: string): ProblemDetailsResponse {
    return this.problemDetails('account-locked', 'Account Locked', 423, detail, instance, { requestId });
  }

  // ── Legacy {success:false,error} envelope ────────────────────────────────────
  static error(
    code: ErrorCode,
    message: string,
    options: {
      field?: string;
      details?: ValidationError[];
      requestId?: string;
      traceId?: string;
      path?: string;
      method?: string;
    } = {}
  ): ApiErrorResponse {
    const metadata: ApiErrorMetadata = {
      timestamp: new Date().toISOString(),
      requestId: options.requestId || uuidv4(),
      service: this.serviceName,
      traceId: options.traceId,
      path: options.path,
      method: options.method
    };

    const error: ApiError = {
      code,
      message,
      field: options.field,
      details: options.details,
      metadata
    };

    return { success: false, error };
  }

  static validationError(
    validationErrors: ValidationError[],
    requestId?: string,
    path?: string,
    method?: string
  ): ApiErrorResponse {
    return this.error('VALIDATION_ERROR', 'Validation failed', {
      details: validationErrors,
      requestId,
      path,
      method
    });
  }

  static authenticationRequired(requestId?: string): ApiErrorResponse {
    return this.error('AUTHENTICATION_REQUIRED', 'Authentication is required to access this resource', {
      requestId
    });
  }

  static insufficientPermissions(requestId?: string): ApiErrorResponse {
    return this.error('INSUFFICIENT_PERMISSIONS', 'You do not have permission to access this resource', {
      requestId
    });
  }

  static notFound(resource: string, id: string, requestId?: string): ApiErrorResponse {
    return this.error('RESOURCE_NOT_FOUND', `${resource} with ID '${id}' not found`, { requestId });
  }

  static alreadyExists(
    resource: string,
    field: string,
    value: string,
    requestId?: string
  ): ApiErrorResponse {
    return this.error('RESOURCE_ALREADY_EXISTS', `${resource} with ${field} '${value}' already exists`, {
      field,
      requestId
    });
  }

  static internalError(message?: string, requestId?: string, traceId?: string): ApiErrorResponse {
    return this.error('INTERNAL_SERVER_ERROR', message || 'An unexpected error occurred', {
      requestId,
      traceId
    });
  }

  static rateLimitExceeded(requestId?: string): ApiErrorResponse {
    return this.error('RATE_LIMIT_EXCEEDED', 'Rate limit exceeded. Please try again later.', { requestId });
  }
}
