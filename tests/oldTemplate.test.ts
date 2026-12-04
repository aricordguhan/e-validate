// The old 53-column template (anonymized sample in tests/fixtures) and the 25-column template. The sample imports
// with no errors; unknown columns only produce one warning line; the new rules check amounts, discounts, countries
// and the seller's address and legal ID (errors for the old template, warnings for the 25-column one).
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import ExcelJS from 'exceljs';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/app.js';
import { createLogger } from '../src/utils/logger.js';
import { mapRows } from '../src/ingest/csv.js';
import { cellText } from '../src/ingest/xlsx.js';
import { templateExample, templateHeader } from '../src/ingest/templates.js';
import { prepare, type Candidate } from '../src/services/ingestService.js';
import { buildPintAeXml, type PintInvoice } from '../src/drc/pintAe.js';
import { isIsoCountry } from '../src/validation/rules.js';
import { startTestDb, type TestDb } from './helpers/testDb.js';
import { testSettings } from './helpers/settings.js';
import { makeCompany, makeUser } from './helpers/people.js';
import { signIn, type Actor } from './helpers/api.js';

const SAMPLE = fileURLToPath(new URL('./fixtures/FDC-EXT-TEST-0016.xlsx', import.meta.url));
// A fixed "today" so the future-date rule does not depend on the clock.
const NOW = new Date('2026-12-05T00:00:00Z');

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

// The sample as text rows: the header row and the one invoice line, read as the importer reads them.
async function sampleRows(): Promise<string[][]> {
  const book = new ExcelJS.Workbook();
  await book.xlsx.readFile(SAMPLE);
  const sheet = book.getWorksheet('Invoices');
  if (!sheet) throw new Error('the sample has no Invoices sheet');
  const width = sheet.getRow(1).cellCount;
  const rows: string[][] = [];
  for (const r of [1, 2]) {
    const cells: string[] = [];
    for (let c = 1; c <= width; c += 1) cells.push(cellText(sheet.getRow(r).getCell(c).value));
    rows.push(cells);
  }
  return rows;
}

// Sets one cell of the invoice line (row 2) by its header name.
function setCell(rows: string[][], name: string, value: string): string[][] {
  const index = rows[0]?.indexOf(name) ?? -1;
  if (index < 0) throw new Error(`no column ${name}`);
  const copy = rows.map((row) => [...row]);
  // The index comes from the header lookup above (never from user input).
  // eslint-disable-next-line security/detect-object-injection
  copy[1]![index] = value;
  return copy;
}

// Importer and rules, without the database: the candidate of the first invoice.
function check(rows: string[][]): {
  errors: string[];
  warnings: string[];
  candidate: Candidate;
  mapped: ReturnType<typeof mapRows>;
} {
  const mapped = mapRows(rows);
  const candidates = prepare(
    mapped.invoices.map((invoice) => ({
      row: invoice.firstRow,
      value: invoice.value,
      partyDetailsRequired: invoice.partyDetailsRequired,
    })),
    undefined,
    NOW,
  );
  const candidate = candidates[0] as Candidate;
  return {
    errors: [
      ...mapped.errors.map((e) => e.message),
      ...candidate.issues.filter((i) => i.severity === 'error').map((i) => `${i.ruleId}: ${i.message}`),
    ],
    warnings: mapped.warnings ?? [],
    candidate,
    mapped,
  };
}

const ruleErrors = (candidate: Candidate) =>
  candidate.issues.filter((i) => i.severity === 'error').map((i) => i.ruleId);

describe('the old 53-column template: the sample imports', () => {
  it('the sample imports with 0 errors and one warning line for the unknown columns', async () => {
    const result = check(await sampleRows());
    expect(result.errors).toEqual([]);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toBe('Ignored unknown columns: sourceDocId, companyCode.');
    expect(result.candidate.outcome).toBe('ready');
  });

  it('maps the old names, docType INV and bare endpoints', async () => {
    const { candidate } = check(await sampleRows());
    const invoice = candidate.invoice!;
    expect(invoice.docType).toBe('invoice');
    expect(invoice.seller.trn).toBe('100000000000001');
    expect(invoice.seller.endpointId).toBe('0235:1000000001');
    expect(invoice.buyer.endpointId).toBe('0235:1000000002');
    expect(invoice.seller.emirate).toBe('DXB');
    expect(invoice.lines[0]!.description).toBe(
      'Consulting service - test invoice 0016 (HTTP 202 reply test)',
    );
    expect(invoice.lines[0]!.unitCode).toBe('C62');
    expect(invoice.lines[0]!.vatRate).toBe(5);
    expect(invoice.totals.payable).toBe('840.00');
  });

  it('keeps the seller address, legal ID, bank and tax-currency values from the file', async () => {
    const { candidate } = check(await sampleRows());
    const invoice = candidate.invoice!;
    expect(invoice.seller.address).toMatchObject({
      street: 'Example Street 1, Example Business Park',
      city: 'Dubai',
      countryCode: 'AE',
    });
    expect(invoice.seller.legalId).toBe('100001');
    expect(invoice.seller.legalAuthority).toBe('Example Economic Zone Authority');
    expect(invoice.paymentMeans).toMatchObject({ code: '30', bic: 'EXMPAEAD' });
    expect(invoice.transactionType).toBe('00000000');
    expect(invoice.declaredTotals).toEqual({
      net: '800.00',
      tax: '40.00',
      gross: '840.00',
      payable: '840.00',
    });
    expect(invoice.lines[0]!.isService).toBe(true);
    expect(invoice.lines[0]!.lineTaxAmount).toBe('40.00');
  });

  it('the PINT AE XML carries the address, the bank BIC and the item code', async () => {
    const { candidate } = check(await sampleRows());
    const xml = buildPintAeXml({ ...candidate.invoice, uuid: 'uuid-for-test' } as unknown as PintInvoice);
    expect(xml).toContain('<cbc:StreetName>Example Street 1, Example Business Park</cbc:StreetName>');
    expect(xml).toContain('<cac:FinancialInstitutionBranch><cbc:ID>EXMPAEAD</cbc:ID>');
  });
});

describe('the 25-column template keeps working', () => {
  it('the downloaded template imports with no errors and no warnings', () => {
    const mapped = mapRows([templateHeader(), templateExample()]);
    expect(mapped.errors).toEqual([]);
    expect(mapped.warnings).toEqual([]);
    expect(mapped.invoices).toHaveLength(1);
  });

  it('a missing seller address is a warning, not an error, in the 25-column template', () => {
    const result = check([templateHeader(), templateExample()]);
    expect(result.errors).toEqual([]);
    const addressWarning = result.candidate.issues.find((i) => i.ruleId === 'AE-SELLER-ADDRESS');
    expect(addressWarning?.severity).toBe('warning');
  });
});

describe('the seller address and legal ID rules', () => {
  it('a blank seller address is an error when the file has the address columns', async () => {
    const rows = setCell(await sampleRows(), 'sellerAddress', '');
    const { candidate } = check(rows);
    expect(candidate.partyDetailsRequired).toBe(true);
    expect(ruleErrors(candidate)).toContain('AE-SELLER-ADDRESS');
  });

  it('a blank seller legal ID is an error when the file has the legal ID columns', async () => {
    const rows = setCell(await sampleRows(), 'sellerLegalId', '');
    const { candidate } = check(rows);
    expect(ruleErrors(candidate)).toContain('AE-SELLER-LEGAL-ID');
  });

  it('a missing postal code is never a problem', async () => {
    const rows = setCell(await sampleRows(), 'sellerPostalCode', '');
    const { candidate } = check(rows);
    expect(candidate.issues.map((i) => i.ruleId)).not.toContain('AE-SELLER-ADDRESS');
  });
});

describe('amounts, discounts and countries', () => {
  it('line VAT that is not net x rate is an error', async () => {
    const { candidate } = check(setCell(await sampleRows(), 'lineTaxAmount', '41'));
    expect(ruleErrors(candidate)).toContain('AE-LINE-VAT');
  });

  it('a discount takes the line net down: VAT then has to follow the new net', async () => {
    let rows = setCell(await sampleRows(), 'discount', '100');
    // Net 700, VAT 35 at 5%: the file must say 35.
    rows = setCell(rows, 'lineTaxAmount', '35');
    const { candidate } = check(rows);
    expect(candidate.invoice!.lines[0]!.lineNet).toBe('700.00');
    expect(ruleErrors(candidate)).not.toContain('AE-LINE-VAT');
    expect(candidate.invoice!.totals.payable).toBe('735.00');
  });

  it('a discount larger than the line amount is an error', async () => {
    const { candidate } = check(setCell(await sampleRows(), 'discount', '900'));
    expect(ruleErrors(candidate)).toContain('AE-DISCOUNT');
  });

  it('declared totals that differ from the calculated ones are an error', async () => {
    const { candidate } = check(setCell(await sampleRows(), 'declaredGross', '841'));
    expect(ruleErrors(candidate)).toContain('COMMON-TOTAL-MISMATCH');
  });

  it('a declared total within one cent of the calculated one is accepted (rounding)', async () => {
    const { candidate } = check(setCell(await sampleRows(), 'declaredPayable', '840.01'));
    expect(ruleErrors(candidate)).not.toContain('COMMON-TOTAL-MISMATCH');
  });

  it('a country code that is not an ISO country is an error; the sample country is accepted', async () => {
    const good = check(await sampleRows()).candidate;
    expect(ruleErrors(good)).not.toContain('AE-COUNTRY-CODE');
    // The country column is shared by both parties: a bad value fails the rule for both.
    const bad = check(setCell(await sampleRows(), 'country', 'ZZ')).candidate;
    expect(ruleErrors(bad)).toContain('AE-COUNTRY-CODE');
  });

  it('ISO country checks accept real codes and refuse made-up ones', () => {
    expect(isIsoCountry('AE')).toBe(true);
    expect(isIsoCountry('GB')).toBe(true);
    expect(isIsoCountry('ZZ')).toBe(false);
    expect(isIsoCountry('A')).toBe(false);
  });
});

describe('column and value handling', () => {
  it('CRN is a credit note; a credit note needs its original invoice number', async () => {
    const rows = setCell(await sampleRows(), 'docType', 'CRN');
    const { candidate } = check(rows);
    expect(candidate.invoice!.docType).toBe('creditNote');
    expect(ruleErrors(candidate)).toContain('AE-CREDIT-REFERENCE');
  });

  it('a transaction type that is not 8 digits is refused with the row and column', async () => {
    const { errors } = check(setCell(await sampleRows(), 'transactionType', '123'));
    expect(errors.join(' ')).toMatch(/transactionType must be 8 digits/);
  });

  it('a header name given twice is still refused (old and new name of one column)', async () => {
    const rows = await sampleRows();
    const header = [...rows[0]!, 'sellerTrn'];
    const mapped = mapRows([header, [...rows[1]!, '100000000000001']]);
    expect(mapped.errors.some((e) => e.message === 'Column name appears twice.')).toBe(true);
  });

  it('an unknown column never blocks the file and is listed once', () => {
    const rows = [
      [...templateHeader(), 'shipmentNote', 'legacyFlag'],
      [...templateExample(), 'x', 'y'],
    ];
    const mapped = mapRows(rows);
    expect(mapped.errors).toEqual([]);
    expect(mapped.warnings).toEqual(['Ignored unknown columns: shipmentNote, legacyFlag.']);
  });
});

describe('the sample through the API', () => {
  async function userActor(): Promise<Actor> {
    const company = await makeCompany();
    await makeUser(settings, { role: 'user', companyId: company._id, email: 'old1@a.example' });
    return signIn(app, 'old1@a.example');
  }

  it('preview shows no file errors and one warning line; the upload saves a ready invoice', async () => {
    const actor = await userActor();
    const file = await import('node:fs/promises').then((fs) => fs.readFile(SAMPLE));
    const { createHash } = await import('node:crypto');
    const sha = createHash('sha256').update(file).digest('hex');
    const send = (query: string) =>
      request(app)
        .post(`/api/v1/ingest/${query}`)
        .set('Cookie', actor.cookie)
        .set('x-csrf-token', actor.csrf)
        .attach('file', file, {
          filename: 'FDC-EXT-TEST-0016.xlsx',
          contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        });

    const preview = await send('preview?format=xlsx');
    expect(preview.status).toBe(200);
    expect(preview.body.fileErrors).toEqual([]);
    expect(preview.body.fileWarnings).toEqual(['Ignored unknown columns: sourceDocId, companyCode.']);
    expect(preview.body.invoices[0].outcome).toBe('ready');

    const up = await send(`upload?format=xlsx&expectedSha256=${sha}`);
    expect(up.status).toBe(201);
    expect(up.body.documents[0].status).toBe('READY');
  });
});
