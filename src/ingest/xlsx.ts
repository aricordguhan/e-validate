// Excel (.xlsx) reader. Sheet "Invoices", row 1 is the header, same columns and rules as CSV.
// Every cell is read as text (dates as YYYY-MM-DD), then checked by the same rules as a CSV file, so a
// problem in Excel gives the same message, row, column, value and fix.
import ExcelJS from 'exceljs';
import { CSV_OPTIONAL, CSV_REQUIRED, LEGACY_ALIASES, LEGACY_EXTRA, mapRows, type MappedRows } from './csv.js';
import { checkZip } from './zipGuard.js';

export const SHEET_NAME = 'Invoices';
const MAX_ROWS = 20_000;

// The text of one cell. Formulas give their result; rich text its plain text.
export function cellText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value === 'object') {
    const cell = value as Record<string, unknown>;
    if ('result' in cell) return cellText(cell.result);
    if ('richText' in cell && Array.isArray(cell.richText)) {
      return cell.richText.map((part) => String((part as { text?: unknown }).text ?? '')).join('');
    }
    if ('text' in cell) return cellText(cell.text);
    if ('error' in cell) return String(cell.error);
  }
  return '';
}

// Header names match ignoring case, spaces and column order: "Seller TRN" and "sellertrn" both mean sellerTrn.
const canonicalKey = (name: string) => name.toLowerCase().replace(/s+/g, '');
const HEADER_NAMES = new Map<string, string>();
for (const name of [...CSV_REQUIRED, ...CSV_OPTIONAL, ...LEGACY_EXTRA])
  HEADER_NAMES.set(canonicalKey(name), name);
for (const alias of Object.keys(LEGACY_ALIASES)) HEADER_NAMES.set(canonicalKey(alias), alias);
function headerName(text: string): string {
  return HEADER_NAMES.get(canonicalKey(text)) ?? text.trim();
}

// Columns whose Excel cells are read in a special way (same names as the CSV reader uses).
const DATE_COLUMNS = new Set(['issueDate', 'dueDate']);
const TIME_COLUMNS = new Set(['issueTime']);
const NUMBER_COLUMNS = new Set([
  'quantity',
  'unitPrice',
  'vatRate',
  'taxRate',
  'discount',
  'lineTaxAmount',
  'declaredNet',
  'declaredTax',
  'declaredGross',
  'declaredPayable',
  'taxAmountInTaxCurrency',
]);
// Excel day serials: day 1 is 1900-01-01, counted from 1899-12-30 (the usual Excel offset).
const EXCEL_EPOCH_MS = Date.UTC(1899, 11, 30);
const MAX_SERIAL_DAY = 2958465;

function isoFromSerial(serial: number): string {
  return new Date(EXCEL_EPOCH_MS + Math.floor(serial) * 86400000).toISOString().slice(0, 10);
}

// A time of day as HH:MM:SS from a fraction of a day (Excel stores 12:00 as 0.5).
function timeFromFraction(fraction: number): string {
  const seconds = Math.round(fraction * 86400) % 86400;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(Math.floor(seconds / 3600))}:${pad(Math.floor((seconds % 3600) / 60))}:${pad(seconds % 60)}`;
}

// The text of one cell, as the CSV rules read it: Excel dates and times become text, and a decimal comma in a number
// column becomes a decimal point. Anything else is read as cellText reads it.
function cellFor(column: string | undefined, value: unknown): string {
  if (
    column &&
    DATE_COLUMNS.has(column) &&
    typeof value === 'number' &&
    value >= 1 &&
    value <= MAX_SERIAL_DAY
  ) {
    return isoFromSerial(value);
  }
  if (column && TIME_COLUMNS.has(column)) {
    if (typeof value === 'number' && value >= 0) return timeFromFraction(value - Math.floor(value));
    if (value instanceof Date) {
      const msOfDay = ((value.getTime() % 86400000) + 86400000) % 86400000;
      return timeFromFraction(msOfDay / 86400000);
    }
  }
  if (column && NUMBER_COLUMNS.has(column) && typeof value === 'string' && /^-?\d+,\d+$/.test(value.trim())) {
    return value.trim().replace(',', '.');
  }
  return cellText(value);
}

export async function mapXlsx(buffer: Buffer): Promise<MappedRows> {
  const archive = checkZip(buffer);
  if (!archive.ok) {
    if (archive.reason === 'too_large' || archive.reason === 'ratio') {
      return {
        invoices: [],
        errors: [
          {
            sheet: SHEET_NAME,
            message: 'The Excel file is too large when unpacked (or compresses unusually well).',
            fix: 'Save the workbook again with only the Invoices sheet.',
          },
        ],
      };
    }
    return {
      invoices: [],
      errors: [{ message: 'The Excel file cannot be read. Save it as .xlsx and try again.' }],
    };
  }
  const workbook = new ExcelJS.Workbook();
  try {
    // exceljs types its input as ArrayBuffer; a Node Buffer is accepted at run time.
    await workbook.xlsx.load(buffer as unknown as ArrayBuffer);
  } catch {
    return {
      invoices: [],
      errors: [{ message: 'The Excel file cannot be read. Save it as .xlsx and try again.' }],
    };
  }
  const sheet = workbook.getWorksheet(SHEET_NAME);
  if (!sheet) {
    return {
      invoices: [],
      errors: [
        {
          sheet: SHEET_NAME,
          message: `The sheet "${SHEET_NAME}" is missing.`,
          fix: 'Name the sheet Invoices (see the template).',
        },
      ],
    };
  }
  if (sheet.rowCount > MAX_ROWS) {
    return {
      invoices: [],
      errors: [
        {
          sheet: SHEET_NAME,
          message: `The sheet has more than ${MAX_ROWS} rows.`,
          fix: 'Split the file into smaller files.',
        },
      ],
    };
  }

  const headerRow = sheet.getRow(1);
  const width = Math.max(1, headerRow.cellCount);
  const names = Array.from({ length: width }, (_, index) =>
    headerName(cellText(headerRow.getCell(index + 1).value)),
  );
  const rows: string[][] = [names];
  for (let r = 2; r <= sheet.rowCount; r += 1) {
    const row = sheet.getRow(r);
    const cells: string[] = [];
    for (let c = 1; c <= width; c += 1) cells.push(cellFor(names[c - 1], row.getCell(c).value));
    rows.push(cells);
  }
  const mapped = mapRows(rows);
  return {
    invoices: mapped.invoices,
    // A problem in the header row concerns the whole file: it names the column, not a row.
    errors: mapped.errors.map((issue) =>
      issue.row === 1
        ? { message: issue.message, column: issue.column, fix: issue.fix }
        : { ...issue, sheet: issue.sheet ?? SHEET_NAME },
    ),
    warnings: mapped.warnings,
  };
}

// The downloadable starting point: the same columns and example line as the CSV template.
export async function excelTemplate(header: string[], example: string[]): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet(SHEET_NAME);
  sheet.addRow(header);
  sheet.addRow(example);
  sheet.getRow(1).font = { bold: true };
  sheet.views = [{ state: 'frozen', ySplit: 1 }];
  header.forEach((_name, index) => {
    sheet.getColumn(index + 1).width = 18;
  });
  return Buffer.from(await workbook.xlsx.writeBuffer());
}
