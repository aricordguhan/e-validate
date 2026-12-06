import { Router } from 'express';
import {
  COMPANY_STATUSES,
  CompanyCreateSchema,
  CompanyUpdateSchema,
  SuspendSchema,
} from '../shared/index.js';
import { asyncRoute } from '../utils/asyncRoute.js';
import { verifyJwt } from '../middleware/verifyJwt.js';
import { requireRole } from '../middleware/requireRole.js';
import { validateBody } from '../middleware/validate.js';
import { requireCsrf } from '../security/csrf.js';
import type { AuthSettings } from '../services/authService.js';
import * as companies from '../services/companyService.js';
import { requireCompanyId } from '../services/permissions.js';
import { parsePage } from '../utils/pagination.js';
import { optionalText, oneOf } from '../utils/query.js';

// /api/v1/companies: superadmin manages companies; everyone may read their own company summary.
export function createCompaniesRouter(settings: AuthSettings): Router {
  const router = Router();
  router.use(verifyJwt(settings), requireCsrf);

  router.get(
    '/current',
    requireRole('admin', 'controller', 'user'),
    asyncRoute(async (req, res) => {
      res.json(await companies.currentCompany(requireCompanyId(req.user!)));
    }),
  );

  router.get(
    '/',
    requireRole('superadmin'),
    asyncRoute(async (req, res) => {
      const filter = {
        status: oneOf(req.query.status, COMPANY_STATUSES),
        q: optionalText(req.query.q),
      };
      res.json(await companies.listCompanies(filter, parsePage(req.query as Record<string, unknown>)));
    }),
  );

  router.post(
    '/',
    requireRole('superadmin'),
    validateBody(CompanyCreateSchema),
    asyncRoute(async (req, res) => {
      const result = await companies.createCompanyWithAdmin(req.user!, req.body, settings);
      res.status(201).json(result);
    }),
  );

  router.get(
    '/:id',
    requireRole('superadmin'),
    asyncRoute(async (req, res) => {
      res.json(await companies.getCompany(String(req.params.id)));
    }),
  );

  router.patch(
    '/:id',
    requireRole('superadmin'),
    validateBody(CompanyUpdateSchema),
    asyncRoute(async (req, res) => {
      res.json(await companies.updateCompany(req.user!, String(req.params.id), req.body));
    }),
  );

  router.post(
    '/:id/suspend',
    requireRole('superadmin'),
    validateBody(SuspendSchema),
    asyncRoute(async (req, res) => {
      res.json(await companies.suspendCompany(req.user!, String(req.params.id), req.body.reason));
    }),
  );

  router.post(
    '/:id/reactivate',
    requireRole('superadmin'),
    asyncRoute(async (req, res) => {
      res.json(await companies.reactivateCompany(req.user!, String(req.params.id)));
    }),
  );

  router.delete(
    '/:id',
    requireRole('superadmin'),
    asyncRoute(async (req, res) => {
      res.json(await companies.deleteCompany(req.user!, String(req.params.id)));
    }),
  );

  return router;
}
