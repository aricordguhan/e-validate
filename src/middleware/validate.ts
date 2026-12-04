import type { NextFunction, Request, Response } from 'express';
import type { z } from 'zod';
import { HttpError } from '../utils/errors.js';

// Validates req.body against a strict Zod schema. Error messages name fields, never the values sent.
export function validateBody<S extends z.ZodType>(schema: S) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const result = schema.safeParse(req.body);
    if (!result.success) {
      const fields = result.error.issues.map((issue) => issue.path.join('.') || 'body');
      return next(
        new HttpError(400, 'validation_failed', `Invalid request: ${[...new Set(fields)].join(', ')}.`),
      );
    }
    req.body = result.data;
    return next();
  };
}
