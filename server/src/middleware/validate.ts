import type { NextFunction, Request, Response } from 'express';
import type { ZodTypeAny } from 'zod';
import { ValidationError } from '../utils/errors.js';

type ValidationSchemas = {
  body?: ZodTypeAny;
  params?: ZodTypeAny;
  query?: ZodTypeAny;
};

/**
 * Validates request body, params, and query using Zod.
 * Stores validated results on `res.locals.validated` to avoid mutating
 * Express 5's read-only `req.query` getter.
 */
export function validateRequest(schemas: ValidationSchemas) {
  return (req: Request, res: Response, next: NextFunction) => {
    const validated: NonNullable<Express.Locals['validated']> = {};
    const issues: Array<{
      location: 'body' | 'params' | 'query';
      path: string;
      message: string;
    }> = [];

    for (const location of ['body', 'params', 'query'] as const) {
      const schema = schemas[location];
      if (!schema) continue;

      const result = schema.safeParse(req[location]);
      if (!result.success) {
        for (const issue of result.error.issues) {
          issues.push({
            location,
            path: issue.path.join('.'),
            message: issue.message,
          });
        }
      } else {
        validated[location] = result.data;
      }
    }

    if (issues.length > 0) {
      next(new ValidationError('Request validation failed', issues));
      return;
    }

    res.locals.validated = validated;
    next();
  };
}
