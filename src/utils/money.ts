// Exact money comparison in fils (1/100 AED). Decimal strings are parsed by hand: no floating point.
const DIGITS = /^[0-9]+$/;

// Accepts a decimal string or a Decimal128 (anything whose toString() is a plain decimal).
// Returns null when the value is not a plain decimal or has a non-zero digit beyond the second decimal place.
export function toFils(value: unknown): bigint | null {
  if (value === null || value === undefined) return null;
  const text =
    typeof value === 'string' ? value.trim() : typeof value === 'object' ? String(value).trim() : null;
  if (text === null) return null;
  const negative = text.startsWith('-');
  const parts = (negative ? text.slice(1) : text).split('.');
  if (parts.length > 2) return null;
  const [intPart = '', fracPart = ''] = parts;
  if (!DIGITS.test(intPart)) return null;
  if (parts.length === 2 && !DIGITS.test(fracPart)) return null;
  if (/[1-9]/.test(fracPart.slice(2))) return null;
  const fils = BigInt(intPart) * 100n + BigInt((fracPart + '00').slice(0, 2));
  return negative ? -fils : fils;
}

// True only when both values are exact decimals and they are equal in fils.
export function sameFils(a: unknown, b: unknown): boolean {
  const left = toFils(a);
  const right = toFils(b);
  return left !== null && right !== null && left === right;
}
