import { Router, type NextFunction, type Request, type Response } from 'express';
import express from 'express';
import multer from 'multer';
import { Batch, Document, User } from '../models/index.js';
import { fullNamesById } from '../services/userService.js';
import { IngestUploadBodySchema } from '../shared/index.js';
import { scopeFilter } from '../security/scope.js';
import { asyncRoute } from '../utils/asyncRoute.js';
import { verifyJwt } from '../middleware/verifyJwt.js';
import { requireRole } from '../middleware/requireRole.js';
import { requireCsrf } from '../security/csrf.js';
import type { AuthSettings } from '../services/authService.js';
import { companyParam, parseObjectId, notFound } from '../services/permissions.js';
import { parsePage } from '../utils/pagination.js';
import { HttpError } from '../utils/errors.js';
import { oneOf } from '../utils/query.js';
import { csvTemplate, JSON_SAMPLE, templateExample, templateHeader, XML_SAMPLE } from '../ingest/templates.js';
import { excelTemplate } from '../ingest/xlsx.js';
import * as ingest from '../services/ingestService.js';

export const UPLOAD_LIMIT = '10mb';
const UPLOAD_BYTES = 10 * 1024 * 1024;

const ALL_ROLES = ['superadmin', 'admin', 'controller', 'user'] as const;
const FORMATS = ['json', 'csv', 'xml', 'xlsx'] as const;
const EXTENSIONS = new Map<string, (typeof FORMATS)[number]>([
  ['json', 'json'],
  ['csv', 'csv'],
  ['xml', 'xml'],
  ['xlsx', 'xlsx'],
]);

// The format: from the query (format=...), else from the file name's extension (multipart uploads).
function formatOf(query: Record<string, unknown>, uploadedName?: string) {
  const named = oneOf(query.format, FORMATS);
  if (named) return named;
  const extension = uploadedName?.split('.').pop()?.toLowerCase() ?? '';
  return EXTENSIONS.get(extension);
}

// The options arrive in the query string. The file is the raw body, or the "file" part of a multipart upload.
function readOptions(query: Record<string, unknown>, uploadedName?: string) {
  const format = formatOf(query, uploadedName);
  if (!format) throw new HttpError(400, 'validation_failed', 'format is required: json, csv, xml or xlsx.');
  const duplicates = oneOf(query.duplicates, ['replace', 'skip'] as const) ?? 'skip';
  const name = typeof query.fileName === 'string' ? query.fileName : (uploadedName ?? '');
  return {
    format,
    duplicates,
    skipInvalid: query.skipInvalid === 'true',
    submitValid: query.submitValid === 'true',
    expectedSha256: typeof query.expectedSha256 === 'string' ? query.expectedSha256 : undefined,
    fileName: ingest.safeFileName(name, format),
  };
}

function requireBody(buffer: Buffer | undefined): Buffer {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0)
    throw new HttpError(400, 'validation_failed', 'The file is empty.');
  return buffer;
}

// Multipart (browser form uploads): one file in the "file" field, at most 10 MB.
const multipart = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: UPLOAD_BYTES, files: 1 },
}).single('file');

function readMultipart(req: Request, res: Response, next: NextFunction): void {
  multipart(req, res, (err: unknown) => {
    if (!err) return next();
    if ((err as { code?: string }).code === 'LIMIT_FILE_SIZE') {
      return next(new HttpError(413, 'file_too_large', 'The file is larger than 10 MB.'));
    }
    return next(
      new HttpError(
        400,
        'validation_failed',
        'The upload could not be read. Send one file in the "file" field.',
      ),
    );
  });
}

// The file and its name: from a multipart "file" part, or the raw body.
// sourceSystem: from the multipart form field, else from the query string. Checked by the shared schema.
function sourceSystemOf(req: Request): string | undefined {
  const fields: Record<string, unknown> =
    req.file && req.body && !Buffer.isBuffer(req.body) ? (req.body as Record<string, unknown>) : {};
  const query = req.query as Record<string, unknown>;
  const parsed = IngestUploadBodySchema.safeParse({ sourceSystem: fields.sourceSystem ?? query.sourceSystem });
  if (!parsed.success) {
    throw new HttpError(
      400,
      'validation_failed',
      'sourceSystem must be at most 60 letters, digits, dots, dashes or underscores.',
    );
  }
  return parsed.data.sourceSystem;
}

function uploadOf(req: Request): { buffer: Buffer; uploadedName?: string } {
  if (req.file) return { buffer: requireBody(req.file.buffer), uploadedName: req.file.originalname };
  return { buffer: requireBody(req.body as Buffer) };
}

// /api/v1/ingest: pre-check (preview) and import (upload) for signed-in users.
export function createIngestRouter(settings: AuthSettings): Router {
  const router = Router();
  router.use(verifyJwt(settings), requireCsrf, requireRole(...ALL_ROLES));
  const raw = express.raw({ type: () => true, limit: UPLOAD_LIMIT });
  // Multipart forms are read by multer; anything else is the raw file body.
  const body = (req: Request, res: Response, next: NextFunction) =>
    req.is('multipart/form-data') ? readMultipart(req, res, next) : raw(req, res, next);

  router.get(
    '/templates/:format',
    asyncRoute(async (req, res) => {
      const format = oneOf(req.params.format, ['json', 'xml', 'csv', 'xlsx'] as const);
      if (format === 'json') {
        res.type('application/json').send(JSON.stringify(JSON_SAMPLE, null, 2));
        return;
      }
      if (format === 'xml') {
        res.type('application/xml').send(XML_SAMPLE);
        return;
      }
      if (format === 'csv') {
        res.type('text/csv').send(csvTemplate());
        return;
      }
      if (format === 'xlsx') {
        const file = await excelTemplate(templateHeader(), templateExample());
        res
          .type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
          .set('Content-Disposition', 'attachment; filename="invoices-template.xlsx"')
          .send(file);
        return;
      }
      throw notFound();
    }),
  );

  router.post(
    '/preview',
    body,
    asyncRoute(async (req, res) => {
      const { buffer, uploadedName } = uploadOf(req);
      const options = readOptions(req.query as Record<string, unknown>, uploadedName);
      const company = companyParam(req.user!, req.query as Record<string, unknown>);
      res.json(await ingest.preview(req.user!, company, buffer, options));
    }),
  );

  router.post(
    '/upload',
    body,
    asyncRoute(async (req, res) => {
      const { buffer, uploadedName } = uploadOf(req);
      const options = readOptions(req.query as Record<string, unknown>, uploadedName);
      const sourceSystem = sourceSystemOf(req);
      const company = companyParam(req.user!, req.query as Record<string, unknown>);
      const result = await ingest.upload(req.user!, company, buffer, { ...options, sourceSystem });
      res.status(201).json(result);
    }),
  );

  return router;
}

// /api/v1/batches: the uploads a user may see. A user sees only the batches it uploaded.
export function createBatchesRouter(settings: AuthSettings): Router {
  const router = Router();
  router.use(verifyJwt(settings), requireRole(...ALL_ROLES));

  router.get(
    '/',
    asyncRoute(async (req, res) => {
      const company = companyParam(req.user!, req.query as Record<string, unknown>);
      const page = parsePage(req.query as Record<string, unknown>);
      const scope = scopeFilter(req.user!, company);
      const [items, total] = await Promise.all([
        Batch.find(scope).sort({ createdAt: -1 }).skip(page.skip).limit(page.pageSize).lean(),
        Batch.countDocuments(scope),
      ]);
      // The uploader's name for each batch; the users are of the batch's own company.
      const owners = await User.find({ _id: { $in: items.map((batch) => batch.ownerId) } })
        .select('fullName')
        .lean();
      const names = fullNamesById(owners, settings.userDataKeys);
      res.json({
        items: items.map((batch) => ({
          id: String(batch._id),
          fileName: batch.fileName,
          format: batch.format,
          sourceSystem: batch.sourceSystem ?? null,
          counts: batch.counts,
          status: batch.status,
          createdAt: batch.createdAt,
          createdBy: names.get(String(batch.ownerId)) ?? null,
        })),
        page: page.page,
        pageSize: page.pageSize,
        total,
      });
    }),
  );

  router.get(
    '/:id',
    asyncRoute(async (req, res) => {
      const company = companyParam(req.user!, req.query as Record<string, unknown>);
      const id = parseObjectId(String(req.params.id));
      const batch = await Batch.findOne({ _id: id, ...scopeFilter(req.user!, company) }).lean();
      if (!batch) throw notFound();
      const documents = await Document.find({ batchId: id, ...scopeFilter(req.user!, company) })
        .select('docNumber status uuid createdAt')
        .sort({ docNumber: 1 })
        .lean();
      res.json({
        batch: {
          id: String(batch._id),
          fileName: batch.fileName,
          format: batch.format,
          counts: batch.counts,
          status: batch.status,
        },
        documents: documents.map((doc) => ({
          id: String(doc._id),
          docNumber: doc.docNumber,
          status: doc.status,
          uuid: doc.uuid,
        })),
      });
    }),
  );

  return router;
}
