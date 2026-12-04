// CSRF double-submit: the csrf cookie (readable by the page) must equal the X-CSRF-Token header.
// Requests that carry an Authorization or X-API-Key header are not sent by a browser's cookie jar,
// so they are not CSRF-exposed and are exempt. The DRC push route is exempt (protected by its token).
import { randomBytes } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { constantTimeEqual } from './hashing.js';
import type { CookieSettings } from './cookies.js';
import { HttpError } from '../utils/errors.js';

export const CSRF_COOKIE = 'csrf';
export const CSRF_HEADER = 'x-csrf-token';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const EXEMPT_PATH_PREFIXES = ['/api/v1/drc/push/', '/api/v1/drc/push'];

// The token is also returned in the response body. A page on another origin cannot read this cookie,
// so it sends the token from the body in X-CSRF-Token instead. Either way the header must equal the cookie.
export function issueCsrfToken(res: Response, cookies: CookieSettings): string {
  const token = randomBytes(32).toString('base64url');
  res.cookie(CSRF_COOKIE, token, {
    httpOnly: false, // the page must read it to send the header
    sameSite: cookies.sameSite,
    secure: cookies.secure,
    path: '/',
  });
  return token;
}

export function requireCsrf(req: Request, _res: Response, next: NextFunction): void {
  if (SAFE_METHODS.has(req.method)) return next();
  if (EXEMPT_PATH_PREFIXES.some((prefix) => req.path.startsWith(prefix))) return next();
  if (req.headers.authorization || req.headers['x-api-key']) return next();

  const cookie = req.cookies?.csrf;
  const header = req.headers['x-csrf-token'];
  if (typeof cookie !== 'string' || typeof header !== 'string' || !constantTimeEqual(cookie, header)) {
    return next(
      new HttpError(403, 'csrf_failed', 'The security token is missing or does not match. Reload the page.'),
    );
  }
  return next();
}
