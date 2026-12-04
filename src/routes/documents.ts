import { Router } from 'express';
import { z } from 'zod';
import { InvoiceInputSchema } from '../shared/index.js';
import { asyncRoute } from '../utils/asyncRoute.js';
import { verifyJwt } from '../middleware/verifyJwt.js';
import { requireRole } from '../middleware/requireRole.js';
import { validateBody } from '../middleware/validate.js';
import { requireCsrf } from '../security/csrf.js';
import type { AuthSettings } from '../services/authService.js';
import * as documents from '../services/documentService.js';
import { resubmitDocument, submitDocument } from '../services/submitService.js';
import { documentXml } from '../services/documentXmlService.js';
import { listDocuments } from '../services/documentListService.js';
import { documentHistory } from '../services/documentHistoryService.js';
import { documentPushContent, listDocumentPushes } from '../services/documentPushService.js';
import { printableInvoice } from '../services/printableInvoice.js';
import { companyParam } from '../services/permissions.js';

const DiscardSchema = z.strictObject({ reason: z.string().trim().max(200).optional() });

// /api/v1/documents (cockpit side): list, view, edit and fix. Users reach only their own documents (404 otherwise).
export function createDocumentsRouter(settings: AuthSettings): Router {
  const router = Router();
  router.use(verifyJwt(settings), requireCsrf, requireRole('superadmin', 'admin', 'controller', 'user'));

  router.get(
    '/',
    asyncRoute(async (req, res) => {
      res.json(
        await listDocuments(
          req.user!,
          companyParam(req.user!, req.query as Record<string, unknown>),
          req.query as Record<string, unknown>,
        ),
      );
    }),
  );

  router.get(
    '/:id',
    asyncRoute(async (req, res) => {
      res.json(
        await documents.getDocument(
          req.user!,
          String(req.params.id),
          companyParam(req.user!, req.query as Record<string, unknown>),
        ),
      );
    }),
  );

  router.patch(
    '/:id',
    validateBody(InvoiceInputSchema.partial()),
    asyncRoute(async (req, res) => {
      res.json(
        await documents.editDocument(
          req.user!,
          String(req.params.id),
          req.body,
          companyParam(req.user!, req.query as Record<string, unknown>),
        ),
      );
    }),
  );

  router.post(
    '/:id/fixes/:fixId',
    asyncRoute(async (req, res) => {
      res.json(
        await documents.applyDocumentFix(
          req.user!,
          String(req.params.id),
          String(req.params.fixId),
          companyParam(req.user!, req.query as Record<string, unknown>),
        ),
      );
    }),
  );

  // Cockpit: send (READY -> QUEUED) and retry (ERROR -> QUEUED). The worker sends it to SAP DRC.
  router.post(
    '/:id/submit',
    asyncRoute(async (req, res) => {
      res
        .status(202)
        .json(
          await submitDocument(
            req.user!,
            String(req.params.id),
            companyParam(req.user!, req.query as Record<string, unknown>),
          ),
        );
    }),
  );

  router.post(
    '/:id/resubmit',
    asyncRoute(async (req, res) => {
      res
        .status(202)
        .json(
          await resubmitDocument(
            req.user!,
            String(req.params.id),
            companyParam(req.user!, req.query as Record<string, unknown>),
          ),
        );
    }),
  );

  router.post(
    '/:id/revalidate',
    asyncRoute(async (req, res) => {
      res.json(
        await documents.revalidateDocument(
          req.user!,
          String(req.params.id),
          companyParam(req.user!, req.query as Record<string, unknown>),
        ),
      );
    }),
  );

  router.post(
    '/:id/discard',
    validateBody(DiscardSchema),
    asyncRoute(async (req, res) => {
      res.json(
        await documents.discardDocument(
          req.user!,
          String(req.params.id),
          (req.body as { reason?: string }).reason,
          companyParam(req.user!, req.query as Record<string, unknown>),
        ),
      );
    }),
  );

  // The PINT AE XML of the document (the stored copy, or built now when none is stored yet).
  router.get(
    '/:id/xml',
    asyncRoute(async (req, res) => {
      const xml = await documentXml(
        req.user!,
        String(req.params.id),
        companyParam(req.user!, req.query as Record<string, unknown>),
      );
      res.type('application/xml').send(xml);
    }),
  );

  // The timeline: audit entries and DRC pushes, in time order.
  router.get(
    '/:id/history',
    asyncRoute(async (req, res) => {
      res.json(
        await documentHistory(
          req.user!,
          String(req.params.id),
          companyParam(req.user!, req.query as Record<string, unknown>),
        ),
      );
    }),
  );

  // The SAP DRC messages of this document (Attachments tab), and one message's business XML (view or download).
  router.get(
    '/:id/pushes',
    asyncRoute(async (req, res) => {
      res.json(
        await listDocumentPushes(
          req.user!,
          String(req.params.id),
          companyParam(req.user!, req.query as Record<string, unknown>),
        ),
      );
    }),
  );

  router.get(
    '/:id/pushes/:pushId/content',
    asyncRoute(async (req, res) => {
      const { content, fileName } = await documentPushContent(
        req.user!,
        String(req.params.id),
        String(req.params.pushId),
        settings.userDataKeys,
        companyParam(req.user!, req.query as Record<string, unknown>),
      );
      res.setHeader('Content-Type', 'application/xml; charset=utf-8');
      if (req.query.download === '1')
        res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
      res.send(content);
    }),
  );

  // The printable invoice: one HTML page built on the server (every value escaped, no script). ?download=1 saves it.
  router.get(
    '/:id/printable',
    asyncRoute(async (req, res) => {
      const { html, fileName } = await printableInvoice(
        req.user!,
        String(req.params.id),
        companyParam(req.user!, req.query as Record<string, unknown>),
      );
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'");
      res.setHeader('Cache-Control', 'no-store');
      if (req.query.download === '1')
        res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
      res.send(html);
    }),
  );

  return router;
}
