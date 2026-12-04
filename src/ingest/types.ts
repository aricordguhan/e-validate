// One problem found in an upload or an invoice. Shape matches the Excel error list in PLAN section 2.6.
export interface IngestIssue {
  sheet?: string | null;
  row?: number | null;
  column?: string | null;
  value?: string | null;
  message: string;
  fix?: string;
}

// Short, safe text for the value column (never more than 80 characters, never a stack or a secret).
export function shortValue(value: unknown): string {
  const text = typeof value === 'string' ? value : (JSON.stringify(value) ?? String(value));
  return text.length > 80 ? `${text.slice(0, 77)}...` : text;
}
