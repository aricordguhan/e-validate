import { Router } from 'express';
import { DrcSettingsSchema } from '../shared/index.js';
import { asyncRoute } from '../utils/asyncRoute.js';
import { verifyJwt } from '../middleware/verifyJwt.js';
import { requireRole } from '../middleware/requireRole.js';
import { validateBody } from '../middleware/validate.js';
import { requireCsrf } from '../security/csrf.js';
import type { AuthSettings } from '../services/authService.js';
import * as drc from '../services/drcSettingsService.js';
import type { DrcRuntime } from '../drc/runtime.js';
import { companyParam } from '../services/permissions.js';

// /api/v1/settings/drc: admins (own company) and superadmins (?companyId= required).
export function createDrcSettingsRouter(settings: AuthSettings, runtime: DrcRuntime): Router {
  const router = Router();
  router.use(verifyJwt(settings), requireCsrf, requireRole('superadmin', 'admin'));

  router.get(
    '/',
    asyncRoute(async (req, res) => {
      res.json(
        await drc.getDrcSettings(
          req.user!,
          companyParam(req.user!, req.query as Record<string, unknown>),
          settings,
        ),
      );
    }),
  );

  router.put(
    '/',
    validateBody(DrcSettingsSchema),
    asyncRoute(async (req, res) => {
      const company = companyParam(req.user!, req.query as Record<string, unknown>);
      res.json(await drc.updateDrcSettings(req.user!, company, req.body, settings));
    }),
  );

  // Proves the company's SAP DRC login (token request). Sends no document.
  router.post(
    '/test',
    asyncRoute(async (req, res) => {
      const company = companyParam(req.user!, req.query as Record<string, unknown>);
      res.json(await drc.testDrcConnection(req.user!, company, settings, runtime));
    }),
  );

  return router;
}
