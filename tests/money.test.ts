import { describe, expect, it } from 'vitest';
import { sameFils, toFils } from '../src/utils/money.js';
import { EDOC_ID_PATTERN, generateEdocId } from '../src/security/edocId.js';

describe('toFils', () => {
  it('reads plain decimals in fils without floating point', () => {
    expect(toFils('105.00')).toBe(10500n);
    expect(toFils('0.1')).toBe(10n);
    expect(toFils('0.29')).toBe(29n);
    expect(toFils('1234')).toBe(123400n);
    expect(toFils('-2.5')).toBe(-250n);
  });

  it('accepts a Decimal128-like object through its string form', () => {
    expect(toFils({ toString: () => '99.99' })).toBe(9999n);
  });

  it('treats trailing zeros beyond the second decimal as exact, and other extra digits as not representable', () => {
    expect(toFils('1.500')).toBe(150n);
    expect(toFils('1.005')).toBeNull();
  });

  it('returns null for empty, missing or non-decimal values', () => {
    expect(toFils(undefined)).toBeNull();
    expect(toFils(null)).toBeNull();
    expect(toFils('')).toBeNull();
    expect(toFils('1E+2')).toBeNull();
    expect(toFils('12,50')).toBeNull();
    expect(toFils('1.2.3')).toBeNull();
    expect(toFils('1.')).toBeNull();
    expect(toFils('-')).toBeNull();
    expect(toFils('.5')).toBeNull();
  });
});

describe('sameFils', () => {
  it('is true only for equal exact values', () => {
    expect(sameFils('10.50', '10.5')).toBe(true);
    expect(sameFils('10.50', '10.51')).toBe(false);
    expect(sameFils('10.50', undefined)).toBe(false);
    expect(sameFils(undefined, undefined)).toBe(false);
  });
});

describe('generateEdocId', () => {
  it('creates EDOC-AE- followed by 8 unambiguous characters', () => {
    for (let i = 0; i < 200; i += 1) {
      const id = generateEdocId();
      expect(id).toMatch(EDOC_ID_PATTERN);
      expect(id.slice('EDOC-AE-'.length)).not.toMatch(/[01IO]/);
    }
  });
});
