// One-click fixes. The server recomputes the fix from the stored value; the client only names the fix id.
// Only the fixes listed here exist, and each touches only the path it names.
import { HttpError } from '../utils/errors.js';

const TRN = /^\d{15}$/;
const FIXABLE_PATHS = new Set(['seller.trn', 'buyer.trn']);

// Returns the corrected value, or throws 409 if the fix does not apply to this value.
export function applyFix(fixId: string, path: string, currentValue: string | undefined): string {
  if (fixId !== 'strip-separators' || !FIXABLE_PATHS.has(path)) {
    throw new HttpError(409, 'fix_not_applicable', 'This fix does not apply to this document.');
  }
  const cleaned = (currentValue ?? '').replace(/[\s-]/g, '');
  if (!TRN.test(cleaned)) {
    throw new HttpError(409, 'fix_not_applicable', 'This fix does not apply to this document.');
  }
  return cleaned;
}
