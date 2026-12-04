import { HttpError } from './errors.js';

export const MAX_PAGE_SIZE = 100;

export interface Page {
  page: number;
  pageSize: number;
  skip: number;
}

// Reads ?page= and ?pageSize= (pageSize at most 100). Anything else is rejected.
export function parsePage(query: Record<string, unknown>): Page {
  const page = toInt(query.page, 1);
  const pageSize = toInt(query.pageSize, 25);
  if (page < 1 || pageSize < 1 || pageSize > MAX_PAGE_SIZE) {
    throw new HttpError(400, 'validation_failed', `page must be 1 or more; pageSize 1 to ${MAX_PAGE_SIZE}.`);
  }
  return { page, pageSize, skip: (page - 1) * pageSize };
}

function toInt(value: unknown, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !/^\d{1,6}$/.test(value)) {
    throw new HttpError(400, 'validation_failed', 'Paging values must be whole numbers.');
  }
  return Number(value);
}

// Escapes user text before it is used in a regular expression (search boxes).
export function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
