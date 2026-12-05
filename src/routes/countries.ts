import { Router } from 'express';
import { asyncRoute } from '../utils/asyncRoute.js';
import { verifyJwt } from '../middleware/verifyJwt.js';
import { requireRole } from '../middleware/requireRole.js';
import type { AuthSettings } from '../services/authService.js';
import { rulesCatalogue } from '../validation/catalogue.js';

// /api/v1/countries: the compliance rules per country (the Country Rules page). Read only, for every signed-in role.
export function createCountriesRouter(settings: AuthSettings): Router {
  const router = Router();
  router.use(verifyJwt(settings), requireRole('superadmin', 'admin', 'controller', 'user'));
  router.get(
    '/',
    asyncRoute(async (_req, res) => {
      res.json(rulesCatalogue());
    }),
  );
  return router;
}
