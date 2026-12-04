import type { NextFunction, Request, Response } from 'express';
import type { Role } from '../shared/index.js';
import { Company, RefreshToken, User } from '../models/index.js';
import { verifyAccessToken, type JwtSettings } from '../security/tokens.js';
import type { AuthUser } from '../security/scope.js';
import { HttpError } from '../utils/errors.js';
import { asyncRoute } from '../utils/asyncRoute.js';

declare module 'express-serve-static-core' {
  interface Request {
    user?: AuthUser;
  }
}

// The only routes a user with a temporary password may call.
const PASSWORD_CHANGE_ALLOWED = new Set(['/api/auth/change-password', '/api/auth/me', '/api/auth/logout']);

// The full path of the request (no query), so the check works wherever the router is mounted.
function requestPath(req: Request): string {
  return (req.originalUrl ?? req.url).split('?')[0] ?? '';
}

// Reads the access token from the HttpOnly cookie (or a Bearer header for API clients).
export function readAccessToken(req: Request): string | null {
  const cookie = req.cookies?.access_token;
  if (typeof cookie === 'string' && cookie) return cookie;
  const header = req.headers.authorization;
  if (typeof header === 'string' && header.startsWith('Bearer ')) return header.slice(7).trim() || null;
  return null;
}

// Checks the token, then the database: the user must exist, be active, and still have the same
// tokenVersion; a suspended company blocks everyone except a superadmin. Role and company always come
// from the database, never only from the token.
export function verifyJwt(settings: JwtSettings) {
  return asyncRoute(async (req: Request, _res: Response, next: NextFunction) => {
    const token = readAccessToken(req);
    if (!token) throw new HttpError(401, 'unauthenticated', 'Please sign in.');

    let claims;
    try {
      claims = verifyAccessToken(token, settings);
    } catch {
      throw new HttpError(401, 'session_invalid', 'Your session has ended. Please sign in again.');
    }

    const user = await User.findById(claims.sub)
      .select('role companyId status tokenVersion mustChangePassword')
      .lean();
    if (!user || user.status !== 'active' || user.tokenVersion !== claims.tv) {
      throw new HttpError(401, 'session_invalid', 'Your session has ended. Please sign in again.');
    }
    // A temporary password works only for the password change itself (and for reading who is signed in).
    if (user.mustChangePassword && !PASSWORD_CHANGE_ALLOWED.has(requestPath(req))) {
      throw new HttpError(
        403,
        'password_change_required',
        'Change your temporary password before you continue.',
      );
    }

    // The session must still be live: logout and reuse detection revoke its refresh tokens.
    const liveSession = await RefreshToken.exists({
      familyId: claims.fam,
      userId: user._id,
      revokedAt: null,
      expiresAt: { $gt: new Date() },
    });
    if (!liveSession) {
      throw new HttpError(401, 'session_invalid', 'Your session has ended. Please sign in again.');
    }

    const role = user.role as Role;
    if (user.companyId && role !== 'superadmin') {
      const company = await Company.findById(user.companyId).select('status').lean();
      if (!company || company.status === 'suspended') {
        throw new HttpError(403, 'company_suspended', 'This company is suspended.');
      }
    }

    req.user = {
      id: String(user._id),
      role,
      companyId: user.companyId ? String(user.companyId) : null,
    };
    next();
  });
}
