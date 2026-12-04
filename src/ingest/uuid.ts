import { createHash } from 'node:crypto';

// cbc:UUID for a document. Deterministic (DRC_UUID_MODE=hash): the same invoice always gets the same UUID.
// Phase 7 finalises the DRC-side rules; this derivation is stable and never empty.
export function documentUuid(
  companyId: string,
  sellerTrn: string,
  docType: string,
  docNumber: string,
): string {
  const hex = createHash('sha256')
    .update(`${companyId}|AE|${sellerTrn}|${docType}|${docNumber}`)
    .digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}
