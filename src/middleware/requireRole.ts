import type { NextFunction, Request, Response } from 'express';
import type { Role } from '../shared/index.js';
import { HttpError } from '../utils/errors.js';

// Server-side role check. The UI hiding a menu item is never enough.
export function requireRole(...roles: Role[]) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.user) return next(new HttpError(401, 'unauthenticated', 'Please sign in.'));
    if (!roles.includes(req.user.role)) {
      return next(new HttpError(403, 'forbidden', 'Your role cannot do this.'));
    }
    return next();
  };
}
