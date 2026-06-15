// Shared Zod request-validation middleware for every *-api service.
//
// Replaces the per-handler `schema.safeParse(req.body)` + hand-rolled problem
// emission scattered across services (and the lone Joi holdout in agents-api).
// On failure it emits a 422 RFC-9457 validation problem via
// ApiResponse.validationProblem; on success it stashes the PARSED value on
// req.valid[target] so handlers read typed, coerced data instead of re-parsing.
// See docs/specs/SERVICE-ARCHITECTURE-CANONICAL.md §9.

import type { Request, Response, NextFunction, RequestHandler } from 'express';
import type { ZodType } from 'zod';
import { ApiResponse } from './ApiResponse';
import type { ValidationError } from '../types';

export type ValidateTarget = 'body' | 'query' | 'params';

export function validate(schema: ZodType, target: ValidateTarget = 'body'): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    const result = schema.safeParse((req as unknown as Record<string, unknown>)[target]);
    if (!result.success) {
      const errors: ValidationError[] = result.error.issues.map((issue) => ({
        field: issue.path.join('.') || target,
        message: issue.message,
        code: issue.code,
      }));
      res
        .status(422)
        .json(ApiResponse.validationProblem(`Invalid request ${target}`, req.originalUrl, errors));
      return;
    }
    const r = req as unknown as Record<string, unknown> & { valid?: Record<string, unknown> };
    r.valid = r.valid ?? {};
    r.valid[target] = result.data;
    next();
  };
}
