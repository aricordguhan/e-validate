import { Router, type Response } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { ChangePasswordSchema, LoginSchema } from '../shared/index.js';
import type { AppLogger } from '../utils/logger.js';
import { asyncRoute } from '../utils/asyncRoute.js';
import { HttpError } from '../utils/errors.js';
import { validateBody } from '../middleware/validate.js';
import { verifyJwt, readAccessToken } from '../middleware/verifyJwt.js';
import { requireCsrf, issueCsrfToken } from '../security/csrf.js';
import { cookieSettings, type CookieSettings } from '../security/cookies.js';
import * as auth from '../services/authService.js';
import type { AuthSettings, SessionTokens } from '../services/authService.js';
import { ACCESS_TOKEN_TTL_SECONDS, REFRESH_TOKEN_TTL_MS } from '../security/tokens.js';

export const ACCESS_COOKIE = 'access_token';
export const REFRESH_COOKIE = 'refresh_token';
export const REFRESH_COOKIE_PATH = '/api/auth/refresh';

const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 5;

function setSessionCookies(res: Response, tokens: SessionTokens, cookies: CookieSettings): void {
  res.cookie(ACCESS_COOKIE, tokens.accessToken, {
    httpOnly: true,
    secure: cookies.secure,
    sameSite: cookies.sameSite,
    path: '/',
    maxAge: ACCESS_TOKEN_TTL_SECONDS * 1000,
  });
  res.cookie(REFRESH_COOKIE, tokens.refreshToken, {
    httpOnly: true,
    secure: cookies.secure,
    sameSite: cookies.sameSite,
    path: REFRESH_COOKIE_PATH,
    maxAge: REFRESH_TOKEN_TTL_MS,
  });
}

function clearSessionCookies(res: Response, cookies: CookieSettings): void {
  res.clearCookie(ACCESS_COOKIE, {
    httpOnly: true,
    secure: cookies.secure,
    sameSite: cookies.sameSite,
    path: '/',
  });
  res.clearCookie(REFRESH_COOKIE, {
    httpOnly: true,
    secure: cookies.secure,
    sameSite: cookies.sameSite,
    path: REFRESH_COOKIE_PATH,
  });
}

function requestContext(req: { ip?: string; headers: Record<string, unknown> }) {
  const userAgent = req.headers['user-agent'];
  return {
    ip: req.ip,
    userAgent: typeof userAgent === 'string' ? userAgent : undefined,
  };
}

export function createAuthRouter(settings: AuthSettings, _logger: AppLogger): Router {
  const router = Router();
  const cookies = cookieSettings(settings);

  // 5 attempts per 15 minutes per client address and e-mail. Counted before the password check.
  const loginLimiter = rateLimit({
    windowMs: LOGIN_WINDOW_MS,
    limit: settings.loginMaxAttempts ?? LOGIN_MAX_ATTEMPTS,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator: (req) => {
      const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
      return `${ipKeyGenerator(req.ip ?? '')}|${email}`;
    },
    handler: (_req, _res, next) => {
      next(new HttpError(429, 'rate_limited', 'Too many sign-in attempts. Wait 15 minutes and try again.'));
    },
  });

  router.get(
    '/csrf',
    asyncRoute(async (_req, res) => {
      res.json({ csrfToken: issueCsrfToken(res, cookies) });
    }),
  );

  router.post(
    '/login',
    requireCsrf,
    loginLimiter,
    validateBody(LoginSchema),
    asyncRoute(async (req, res) => {
      const { user, tokens } = await auth.login(settings, req.body, requestContext(req));
      setSessionCookies(res, tokens, cookies);
      res.json({ user });
    }),
  );

  router.post(
    '/refresh',
    requireCsrf,
    asyncRoute(async (req, res) => {
      const token = req.cookies?.refresh_token;
      if (typeof token !== 'string' || !token) {
        throw new HttpError(401, 'session_invalid', 'Your session has ended. Please sign in again.');
      }
      const tokens = await auth.refresh(settings, token, requestContext(req));
      setSessionCookies(res, tokens, cookies);
      res.json({ ok: true });
    }),
  );

  router.post(
    '/logout',
    requireCsrf,
    asyncRoute(async (req, res) => {
      await auth.logout(settings, readAccessToken(req), requestContext(req));
      clearSessionCookies(res, cookies);
      res.status(204).end();
    }),
  );

  router.post(
    '/logout-all',
    requireCsrf,
    verifyJwt(settings),
    asyncRoute(async (req, res) => {
      await auth.logoutAll(settings, req.user!.id, requestContext(req));
      clearSessionCookies(res, cookies);
      res.status(204).end();
    }),
  );

  router.get(
    '/me',
    verifyJwt(settings),
    asyncRoute(async (req, res) => {
      res.json({ user: await auth.currentUser(settings, req.user!.id) });
    }),
  );

  router.post(
    '/change-password',
    requireCsrf,
    verifyJwt(settings),
    validateBody(ChangePasswordSchema),
    asyncRoute(async (req, res) => {
      const tokens = await auth.changePassword(settings, req.user!.id, req.body, requestContext(req));
      setSessionCookies(res, tokens, cookies);
      res.json({ ok: true });
    }),
  );

  return router;
}
