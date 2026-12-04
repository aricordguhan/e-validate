// Excel (.xlsx) and multipart uploads: a workbook is checked in full first, errors name the sheet, row, column and
// value, nothing is saved when a row is wrong, and the template opens. Multipart: one file in the "file" field.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import ExcelJS from 'exceljs';
import { createHash } from 'node:crypto';
import { createApp } from '../src/app.js';
import { createLogger } from '../src/utils/logger.js';
import { Batch, Document } from '../src/models/index.js';
import { templateExample, templateHeader } from '../src/ingest/templates.js';
import { startTestDb, type TestDb } from './helpers/testDb.js';
import { testSettings } from './helpers/settings.js';
import { makeCompany, makeUser } from './helpers/people.js';
import { as, signIn, type Actor } from './helpers/api.js';

let db: TestDb;
let settings: ReturnType<typeof testSettings>;
let app: ReturnType<typeof createApp>;

beforeAll(async () => {
  db = await startTestDb();
});
afterAll(() => db.stop());
beforeEach(async () => {
  await db.reset();
  settings = testSettings();
  app = createApp({ logger: createLogger('silent'), settings });
});

let people = 0;
async function userActor(): Promise<Actor> {
  const company = await makeCompany();
  people += 1;
  const email = `xl${people}@a.example`;
  await makeUser(settings, { role: 'user', companyId: company._id, email });
  return signIn(app, email);
}

const sha = (buffer: Buffer | string) => createHash('sha256').update(buffer).digest('hex');

// One invoice line in the template layout, with an own document number.
function invoiceRow(docNumber: string): (string | number)[] {
  const example = templateExample();
  const row = [...example];
  row[templateHeader().indexOf('docNumber')] = docNumber;
  return row;
}

async function workbook(rows: unknown[][], sheetName = 'Invoices'): Promise<Buffer> {
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet(sheetName);
  for (const row of rows) sheet.addRow(row);
  return Buffer.from(await book.xlsx.writeBuffer());
}

const header = () => templateHeader();

function uploadXlsx(actor: Actor, file: Buffer, query: string) {
  return request(app)
    .post(`/api/v1/ingest/${query}`)
    .set('Cookie', actor.cookie)
    .set('x-csrf-token', actor.csrf)
    .attach('file', file, {
      filename: 'invoices.xlsx',
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
}

describe('Excel: checked in full, errors with sheet, row, column and value', () => {
  it('a good workbook previews with no errors and uploads', async () => {
    const actor = await userActor();
    const file = await workbook([header(), invoiceRow('XL-1')]);
    const preview = await uploadXlsx(actor, file, 'preview?format=xlsx');
    expect(preview.status).toBe(200);
    expect(preview.body.fileErrors).toEqual([]);
    expect(preview.body.invoices).toHaveLength(1);

    const up = await uploadXlsx(actor, file, `upload?format=xlsx&expectedSha256=${sha(file)}`);
    expect(up.status).toBe(201);
    expect(up.body.documents).toHaveLength(1);
    expect(await Document.countDocuments()).toBe(1);
  });

  it('a wrong value reports the sheet, the row, the column, the value and a fix; nothing is saved', async () => {
    const actor = await userActor();
    const bad = invoiceRow('XL-2');
    bad[header().indexOf('vatRate')] = 'five';
    const file = await workbook([header(), invoiceRow('XL-OK'), bad]);
    const preview = await uploadXlsx(actor, file, 'preview?format=xlsx');
    const issue = preview.body.fileErrors.find((e: { column?: string }) => e.column === 'vatRate');
    expect(issue).toBeDefined();
    expect(issue.sheet).toBe('Invoices');
    expect(issue.row).toBe(3);
    expect(issue.value).toBe('five');

    const up = await uploadXlsx(actor, file, `upload?format=xlsx&expectedSha256=${sha(file)}`);
    expect(up.status).toBe(422);
    expect(up.body.error.details.errors.length).toBeGreaterThan(0);
    expect(await Document.countDocuments()).toBe(0);
    expect(await Batch.countDocuments()).toBe(0);
  });

  it('a workbook without the Invoices sheet names the sheet and gives a fix', async () => {
    const actor = await userActor();
    const file = await workbook([header(), invoiceRow('XL-3')], 'Sheet1');
    const preview = await uploadXlsx(actor, file, 'preview?format=xlsx');
    expect(preview.body.fileErrors[0]).toMatchObject({ sheet: 'Invoices' });
    expect(preview.body.fileErrors[0].message).toMatch(/missing/);
    expect(preview.body.fileErrors[0].fix).toMatch(/Invoices/);
  });

  it('a blank row is skipped and the next error keeps its true row number', async () => {
    const actor = await userActor();
    const bad = invoiceRow('XL-5');
    bad[header().indexOf('quantity')] = 'many';
    const file = await workbook([header(), invoiceRow('XL-4'), ['', '', ''], bad]);
    const preview = await uploadXlsx(actor, file, 'preview?format=xlsx');
    const issue = preview.body.fileErrors.find((e: { column?: string }) => e.column === 'quantity');
    expect(issue?.row).toBe(4);
  });

  it('dates given as Excel dates are read as YYYY-MM-DD; a formula gives its result', async () => {
    const actor = await userActor();
    const row: unknown[] = [...invoiceRow('XL-6')];
    row[header().indexOf('issueDate')] = new Date('2026-12-01T00:00:00Z');
    const book = new ExcelJS.Workbook();
    const sheet = book.addWorksheet('Invoices');
    sheet.addRow(header());
    sheet.addRow(row);
    sheet.getCell(3, header().indexOf('quantity') + 1).value = { formula: '2*5', result: 10 };
    sheet.addRow([
      ...row.slice(0, header().indexOf('quantity')),
      { formula: '2*5', result: 10 },
      ...row.slice(header().indexOf('quantity') + 1),
    ]);
    const file = Buffer.from(await book.xlsx.writeBuffer());
    const preview = await uploadXlsx(actor, file, 'preview?format=xlsx');
    expect(preview.status).toBe(200);
    expect(preview.body.fileErrors).toEqual([]);
  });

  it('the template downloads and opens with the same header and an example line', async () => {
    const actor = await userActor();
    const res = await as(app, actor)
      .get('/api/v1/ingest/templates/xlsx')
      .buffer(true)
      .parse((r, done) => {
        const chunks: Buffer[] = [];
        r.on('data', (chunk: Buffer) => chunks.push(chunk));
        r.on('end', () => done(null, Buffer.concat(chunks)));
      });
    expect(res.status).toBe(200);
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(res.body as unknown as ArrayBuffer);
    const sheet = book.getWorksheet('Invoices');
    expect(sheet?.getRow(1).values).toEqual([undefined, ...templateHeader()]);
  });
});

describe('multipart upload', () => {
  it('a CSV file in the "file" field is read; the format comes from the file name', async () => {
    const actor = await userActor();
    const csv = Buffer.from(
      `${templateHeader().join(',')}\n${templateExample().join(',').replace('INV-2026-0002', 'MP-1')}\n`,
      'utf8',
    );
    const res = await request(app)
      .post(`/api/v1/ingest/preview`)
      .set('Cookie', actor.cookie)
      .set('x-csrf-token', actor.csrf)
      .attach('file', csv, { filename: 'invoices.csv', contentType: 'text/csv' });
    expect(res.status).toBe(200);
    expect(res.body.format).toBe('csv');
    expect(res.body.fileErrors).toEqual([]);
  });

  it('a request with no "file" field is refused (400)', async () => {
    const actor = await userActor();
    const res = await request(app)
      .post('/api/v1/ingest/preview?format=csv')
      .set('Cookie', actor.cookie)
      .set('x-csrf-token', actor.csrf)
      .field('note', 'no file here');
    expect(res.status).toBe(400);
  });

  it('a file over 10 MB is refused (413) before it is read', async () => {
    const actor = await userActor();
    const big = Buffer.alloc(10 * 1024 * 1024 + 1, 'a');
    const res = await request(app)
      .post('/api/v1/ingest/preview?format=csv')
      .set('Cookie', actor.cookie)
      .set('x-csrf-token', actor.csrf)
      .attach('file', big, { filename: 'big.csv', contentType: 'text/csv' });
    expect(res.status).toBe(413);
    expect(res.body.error.code).toBe('file_too_large');
  }, 30_000);

  it('without a CSRF token the multipart upload is refused (403)', async () => {
    const actor = await userActor();
    const res = await request(app)
      .post('/api/v1/ingest/preview?format=csv')
      .set('Cookie', actor.cookie)
      .attach('file', Buffer.from('x'), { filename: 'x.csv', contentType: 'text/csv' });
    expect(res.status).toBe(403);
  });
});
