import { Router } from 'express';
import { asyncRoute } from '../utils/asyncRoute.js';
import { verifyJwt } from '../middleware/verifyJwt.js';
import { requireRole } from '../middleware/requireRole.js';
import { requireCsrf } from '../security/csrf.js';
import type { AuthSettings } from '../services/authService.js';
import * as incoming from '../services/incomingService.js';
import { companyParam } from '../services/permissions.js';

// /api/v1/incoming: supplier invoices received through DRC. Users have no access (no ownerId on these).
export function createIncomingRouter(settings: AuthSettings): Router {
  const router = Router();
  router.use(verifyJwt(settings), requireCsrf, requireRole('superadmin', 'admin', 'controller'));

  router.get(
    '/',
    asyncRoute(async (req, res) => {
      res.json(
        await incoming.listIncoming(req.user!, companyParam(req.user!, req.query as Record<string, unknown>)),
      );
    }),
  );

  router.get(
    '/:id',
    asyncRoute(async (req, res) => {
      res.json(
        await incoming.getIncoming(
          req.user!,
          String(req.params.id),
          companyParam(req.user!, req.query as Record<string, unknown>),
        ),
      );
    }),
  );

  return router;
}
