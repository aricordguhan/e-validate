// The eDocument ID shown in the Cockpit: EDOC-AE- plus 8 random characters.
// The alphabet leaves out 0, O, 1 and I so the ID can be read aloud or typed without mistakes.
import { randomInt } from 'node:crypto';

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const EDOC_ID_PATTERN = /^EDOC-AE-[A-HJ-NP-Z2-9]{8}$/;

export function generateEdocId(): string {
  let suffix = '';
  for (let i = 0; i < 8; i += 1) suffix += ALPHABET[randomInt(ALPHABET.length)];
  return `EDOC-AE-${suffix}`;
}
