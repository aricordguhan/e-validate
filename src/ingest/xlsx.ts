// Excel (.xlsx) reader. Sheet "Invoices", row 1 is the header, same columns and rules as CSV.
// Every cell is read as text (dates as YYYY-MM-DD), then checked by the same rules as a CSV file, so a
// problem in Excel gives the same message, row, column, value and fix.
import ExcelJS from 'exceljs';
import { mapRows, type MappedRows } from './csv.js';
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
  const rows: string[][] = [];
  for (let r = 1; r <= sheet.rowCount; r += 1) {
    const row = sheet.getRow(r);
    const cells: string[] = [];
    for (let c = 1; c <= width; c += 1) cells.push(cellText(row.getCell(c).value));
    rows.push(cells);
  }
  const mapped = mapRows(rows);
  return {
    invoices: mapped.invoices,
    errors: mapped.errors.map((issue) => ({ ...issue, sheet: issue.sheet ?? SHEET_NAME })),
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
