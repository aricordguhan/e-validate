import { Router } from 'express';
import { asyncRoute } from '../utils/asyncRoute.js';
import { verifyJwt } from '../middleware/verifyJwt.js';
import { requireRole } from '../middleware/requireRole.js';
import type { AuthSettings } from '../services/authService.js';
import { dashboardStats, type Period } from '../services/dashboardService.js';
import { companyParam } from '../services/permissions.js';
import { oneOf } from '../utils/query.js';

// /api/v1/dashboard: numbers for the caller's scope. Every role may read its own.
export function createDashboardRouter(settings: AuthSettings): Router {
  const router = Router();
  router.use(verifyJwt(settings), requireRole('superadmin', 'admin', 'controller', 'user'));

  router.get(
    '/stats',
    asyncRoute(async (req, res) => {
      const query = req.query as Record<string, unknown>;
      const period: Period = oneOf(query.period, ['day', 'week', 'month'] as const) ?? 'day';
      res.json(await dashboardStats(req.user!, companyParam(req.user!, query), period));
    }),
  );

  return router;
}
