import { Router } from 'express';
import { ErpNameSchema, ErpUpdateSchema } from '../shared/index.js';
import { asyncRoute } from '../utils/asyncRoute.js';
import { verifyJwt } from '../middleware/verifyJwt.js';
import { requireRole } from '../middleware/requireRole.js';
import { validateBody } from '../middleware/validate.js';
import { requireCsrf } from '../security/csrf.js';
import type { AuthSettings } from '../services/authService.js';
import * as erp from '../services/erpService.js';
import { companyParam } from '../services/permissions.js';

// /api/v1/erp-systems: admins (their company) and superadmins (any company) manage source systems and their keys.
export function createErpRouter(settings: AuthSettings): Router {
  const router = Router();
  router.use(verifyJwt(settings), requireCsrf, requireRole('superadmin', 'admin'));

  router.get(
    '/',
    asyncRoute(async (req, res) => {
      res.json(
        await erp.listErpSystems(req.user!, companyParam(req.user!, req.query as Record<string, unknown>)),
      );
    }),
  );

  router.post(
    '/',
    validateBody(ErpNameSchema),
    asyncRoute(async (req, res) => {
      const company = companyParam(req.user!, req.query as Record<string, unknown>);
      res
        .status(201)
        .json(await erp.createErpSystem(req.user!, req.body.name, req.body.type, company, settings));
    }),
  );

  // A new name, the auto-submit switch, or both.
  router.patch(
    '/:id',
    validateBody(ErpUpdateSchema),
    asyncRoute(async (req, res) => {
      const company = companyParam(req.user!, req.query as Record<string, unknown>);
      const id = String(req.params.id);
      const body = req.body as { name?: string; autoSubmit?: boolean };
      let result =
        body.name !== undefined ? await erp.renameErpSystem(req.user!, id, body.name, company) : null;
      if (body.autoSubmit !== undefined)
        result = await erp.setErpAutoSubmit(req.user!, id, body.autoSubmit, company);
      res.json(result);
    }),
  );

  router.post(
    '/:id/rotate-key',
    asyncRoute(async (req, res) => {
      const company = companyParam(req.user!, req.query as Record<string, unknown>);
      res.json(await erp.rotateErpKey(req.user!, String(req.params.id), company, settings));
    }),
  );

  router.post(
    '/:id/revoke',
    asyncRoute(async (req, res) => {
      const company = companyParam(req.user!, req.query as Record<string, unknown>);
      res.json(await erp.revokeErpSystem(req.user!, String(req.params.id), company));
    }),
  );

  return router;
}
