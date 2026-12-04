import { MAX_FILE_INVOICES } from '../shared/index.js';
import type { IngestIssue } from './types.js';

export interface RawItem {
  row: number;
  value: unknown;
  // Old template upload: the seller address or legal ID column is in the file. See csv.ts.
  partyDetailsRequired?: boolean;
}

// Accepts one invoice, an array of invoices, or { "documents": [...] }.
export function parseJsonInvoices(text: string): { items: RawItem[]; errors: IngestIssue[] } {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return {
      items: [],
      errors: [
        {
          message: 'The file is not valid JSON.',
          fix: 'Check the file with a JSON validator and try again.',
        },
      ],
    };
  }

  let list: unknown[];
  if (Array.isArray(data)) {
    list = data;
  } else if (isObject(data) && Array.isArray(data.documents)) {
    list = data.documents;
  } else if (isObject(data)) {
    list = [data];
  } else {
    return {
      items: [],
      errors: [{ message: 'The JSON must be an invoice, an array of invoices, or {"documents": [...]}.' }],
    };
  }

  if (list.length > MAX_FILE_INVOICES) {
    return {
      items: [],
      errors: [
        {
          message: `A file may hold at most ${MAX_FILE_INVOICES} invoices.`,
          fix: 'Split the file into smaller parts.',
        },
      ],
    };
  }
  return { items: list.map((value, index) => ({ row: index + 1, value })), errors: [] };
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
