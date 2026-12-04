import { HttpError } from './errors.js';

// Reads an optional text filter from the query string. Rejects arrays and over-long values.
export function optionalText(value: unknown, max = 100): string | undefined {
  if (value === undefined || value === '') return undefined;
  if (typeof value !== 'string' || value.length > max) {
    throw new HttpError(400, 'validation_failed', 'A filter value is not valid.');
  }
  return value;
}

// Reads an optional filter that must be one of the allowed values.
export function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
  const text = optionalText(value, 40);
  if (text === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(text)) {
    throw new HttpError(400, 'validation_failed', `The filter must be one of: ${allowed.join(', ')}.`);
  }
  return text as T;
}
