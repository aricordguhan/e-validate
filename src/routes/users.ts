import { Router } from 'express';
import {
  ResetPasswordSchema,
  ROLES,
  UserCreateSchema,
  UserUpdateSchema,
  USER_STATUSES,
} from '../shared/index.js';
import { asyncRoute } from '../utils/asyncRoute.js';
import { verifyJwt } from '../middleware/verifyJwt.js';
import { requireRole } from '../middleware/requireRole.js';
import { validateBody } from '../middleware/validate.js';
import { requireCsrf } from '../security/csrf.js';
import type { AuthSettings } from '../services/authService.js';
import * as users from '../services/userAdminService.js';
import { companyParam } from '../services/permissions.js';
import { parsePage } from '../utils/pagination.js';
import { oneOf, optionalText } from '../utils/query.js';

// /api/v1/users. Admins and superadmins manage accounts; every signed-in user can read and edit their own name and phone.
export function createUsersRouter(settings: AuthSettings): Router {
  const router = Router();
  router.use(verifyJwt(settings), requireCsrf);

  router.get(
    '/',
    requireRole('superadmin', 'admin'),
    asyncRoute(async (req, res) => {
      const filter = {
        role: oneOf(req.query.role, ROLES),
        status: oneOf(req.query.status, USER_STATUSES),
        q: optionalText(req.query.q),
      };
      const company = companyParam(req.user!, req.query as Record<string, unknown>);
      res.json(
        await users.listUsers(
          req.user!,
          company,
          filter,
          parsePage(req.query as Record<string, unknown>),
          settings,
        ),
      );
    }),
  );

  router.post(
    '/',
    requireRole('superadmin', 'admin'),
    validateBody(UserCreateSchema),
    asyncRoute(async (req, res) => {
      res.status(201).json(await users.createUser(req.user!, req.body, settings));
    }),
  );

  router.get(
    '/:id',
    asyncRoute(async (req, res) => {
      const company = companyParam(req.user!, req.query as Record<string, unknown>);
      res.json(await users.getUser(req.user!, String(req.params.id), company, settings));
    }),
  );

  router.patch(
    '/:id',
    validateBody(UserUpdateSchema),
    asyncRoute(async (req, res) => {
      const company = companyParam(req.user!, req.query as Record<string, unknown>);
      res.json(await users.updateUser(req.user!, String(req.params.id), company, req.body, settings));
    }),
  );

  router.post(
    '/:id/deactivate',
    requireRole('superadmin', 'admin'),
    asyncRoute(async (req, res) => {
      const company = companyParam(req.user!, req.query as Record<string, unknown>);
      res.json(await users.setUserStatus(req.user!, String(req.params.id), company, 'inactive', settings));
    }),
  );

  router.post(
    '/:id/activate',
    requireRole('superadmin', 'admin'),
    asyncRoute(async (req, res) => {
      const company = companyParam(req.user!, req.query as Record<string, unknown>);
      res.json(await users.setUserStatus(req.user!, String(req.params.id), company, 'active', settings));
    }),
  );

  router.post(
    '/:id/reset-password',
    requireRole('superadmin', 'admin'),
    validateBody(ResetPasswordSchema),
    asyncRoute(async (req, res) => {
      const company = companyParam(req.user!, req.query as Record<string, unknown>);
      await users.resetPassword(req.user!, String(req.params.id), company, req.body.tempPassword);
      res.status(204).end();
    }),
  );

  router.delete(
    '/:id',
    requireRole('superadmin', 'admin'),
    asyncRoute(async (req, res) => {
      const company = companyParam(req.user!, req.query as Record<string, unknown>);
      await users.setUserStatus(req.user!, String(req.params.id), company, 'deleted', settings);
      res.status(204).end();
    }),
  );

  return router;
}
