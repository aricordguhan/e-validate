// Declared (sent by the ERP) against calculated (from the lines), per amount, compared exactly in fils.
// A declared amount that is missing is not compared (match null). A calculated amount that is missing never matches.
import { sameFils } from '../utils/money.js';

export type TotalKey = 'net' | 'tax' | 'gross' | 'payable';

export interface CalculatedTotals {
  taxExclusive?: unknown;
  vatTotal?: unknown;
  taxInclusive?: unknown;
  payable?: unknown;
}

export interface DeclaredTotals {
  net?: unknown;
  tax?: unknown;
  gross?: unknown;
  payable?: unknown;
}

export interface TotalsComparisonRow {
  key: TotalKey;
  declared: string | null;
  calculated: string | null;
  match: boolean | null;
}

const text = (value: unknown): string | null =>
  value === null || value === undefined ? null : String(value);

export function compareTotals(
  declared: DeclaredTotals | null | undefined,
  calculated: CalculatedTotals | null | undefined,
): TotalsComparisonRow[] {
  const pairs: { key: TotalKey; declared: unknown; calculated: unknown }[] = [
    { key: 'net', declared: declared?.net, calculated: calculated?.taxExclusive },
    { key: 'tax', declared: declared?.tax, calculated: calculated?.vatTotal },
    { key: 'gross', declared: declared?.gross, calculated: calculated?.taxInclusive },
    { key: 'payable', declared: declared?.payable, calculated: calculated?.payable },
  ];
  return pairs.map((pair) => {
    const declaredText = text(pair.declared);
    const calculatedText = text(pair.calculated);
    if (declaredText === null)
      return { key: pair.key, declared: null, calculated: calculatedText, match: null };
    return {
      key: pair.key,
      declared: declaredText,
      calculated: calculatedText,
      match: sameFils(pair.declared, pair.calculated),
    };
  });
}
