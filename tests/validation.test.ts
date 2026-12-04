// One pass and one fail case for every rule (no database). Rule ids are stable: the cockpit and the ERP API show them.
import { describe, expect, it } from 'vitest';
import { InvoiceInputSchema, type InvoiceInput } from '../src/shared/index.js';
import { normalizeInvoice, type NormalizedInvoice } from '../src/ingest/normalize.js';
import { validateInvoice, hasErrors, type RuleIssue } from '../src/validation/rules.js';
import { applyFix } from '../src/validation/fixes.js';

const NOW = new Date('2026-12-03T12:00:00Z');

function base(overrides: Partial<InvoiceInput> = {}): InvoiceInput {
  return {
    docType: 'invoice',
    docNumber: 'V-1',
    issueDate: '2026-12-01',
    seller: {
      name: 'Seller LLC',
      trn: '100000000000001',
      endpointId: '0235:1000000001',
      legalId: '100001',
      address: { street: 'Street 1', city: 'Dubai', countryCode: 'AE' },
    },
    buyer: { name: 'Buyer LLC', trn: '100000000000011', endpointId: '0235:1000000011' },
    paymentMeans: { code: '30', iban: 'AE070331234567890123456' },
    lines: [{ description: 'Service', quantity: 1, unitPrice: 100, vatCategory: 'S', vatRate: 5 }],
    ...overrides,
  };
}

function run(input: InvoiceInput, companyParticipantId?: string, now = NOW): RuleIssue[] {
  const parsed = InvoiceInputSchema.parse(input);
  const { invoice } = normalizeInvoice(parsed);
  expect(invoice).not.toBeNull();
  return validateInvoice({ invoice: invoice as NormalizedInvoice, companyParticipantId, now });
}

const ids = (issues: RuleIssue[]) => issues.map((issue) => issue.ruleId);

describe('a clean invoice passes every rule', () => {
  it('returns no issues and no errors', () => {
    const issues = run(base());
    expect(issues).toEqual([]);
    expect(hasErrors(issues)).toBe(false);
  });
});

describe('TRN rules', () => {
  it('AE-TRN-SELLER: fails on a short seller TRN, offers the separator fix when digits remain 15', () => {
    const short = run(base({ seller: { name: 'S', trn: '123', endpointId: '0235:1000000001' } }));
    expect(ids(short)).toContain('AE-TRN-SELLER');
    expect(short.find((i) => i.ruleId === 'AE-TRN-SELLER')?.fix).toBeUndefined();

    const spaced = run(
      base({ seller: { name: 'S', trn: '100 000 000 000 001', endpointId: '0235:1000000001' } }),
    );
    const issue = spaced.find((i) => i.ruleId === 'AE-TRN-SELLER');
    expect(issue?.fix).toEqual({
      id: 'strip-separators',
      label: expect.any(String),
      patch: { path: 'seller.trn' },
    });
  });

  it('AE-TRN-BUYER-MISSING is a warning, AE-TRN-BUYER an error when present and wrong', () => {
    const missing = run(base({ buyer: { name: 'B', endpointId: '0235:1000000011' } }));
    expect(missing.find((i) => i.ruleId === 'AE-TRN-BUYER-MISSING')?.severity).toBe('warning');
    expect(hasErrors(missing)).toBe(false);

    const wrong = run(base({ buyer: { name: 'B', trn: '12', endpointId: '0235:1000000011' } }));
    expect(wrong.find((i) => i.ruleId === 'AE-TRN-BUYER')?.severity).toBe('error');
  });
});

describe('endpoint rules', () => {
  it('AE-ENDPOINT-SELLER: a missing seller endpoint is an error with no automatic fix', () => {
    const issues = run(base({ seller: { name: 'S', trn: '100000000000001' } }));
    const issue = issues.find((i) => i.ruleId === 'AE-ENDPOINT-SELLER');
    expect(issue?.severity).toBe('error');
    expect(issue?.fix).toBeUndefined();
  });

  it('AE-ENDPOINT-SCHEME: an endpoint without the 0235 scheme is an error', () => {
    const issues = run(
      base({ seller: { name: 'S', trn: '100000000000001', endpointId: '0106:1000000001' } }),
    );
    expect(ids(issues)).toContain('AE-ENDPOINT-SCHEME');
  });

  it('AE-ENDPOINT-BUYER-MISSING is a warning', () => {
    const issues = run(base({ buyer: { name: 'B', trn: '100000000000011' } }));
    expect(issues.find((i) => i.ruleId === 'AE-ENDPOINT-BUYER-MISSING')?.severity).toBe('warning');
  });

  it('AE-ENDPOINT-COMPANY: a seller endpoint that differs from the company participant is a warning', () => {
    expect(ids(run(base(), '0235:1999999999'))).toContain('AE-ENDPOINT-COMPANY');
    expect(ids(run(base(), '0235:1000000001'))).not.toContain('AE-ENDPOINT-COMPANY');
  });
});

describe('invoice type, currency and payment rules', () => {
  it('AE-CREDIT-REFERENCE: a credit note needs the original invoice number', () => {
    expect(ids(run(base({ docType: 'creditNote' })))).toContain('AE-CREDIT-REFERENCE');
    expect(ids(run(base({ docType: 'creditNote', referencedInvoice: { docNumber: 'V-0' } })))).not.toContain(
      'AE-CREDIT-REFERENCE',
    );
  });

  it('AE-CURRENCY: only AED is supported in this version', () => {
    expect(ids(run(base({ currency: 'USD' })))).toContain('AE-CURRENCY');
    expect(ids(run(base({ currency: 'AED' })))).not.toContain('AE-CURRENCY');
  });

  it('AE-PAYMENT-MEANS-MISSING is a warning; AE-PAYMENT-MEANS an error for an unknown code', () => {
    const none = run(base({ paymentMeans: undefined }));
    expect(none.find((i) => i.ruleId === 'AE-PAYMENT-MEANS-MISSING')?.severity).toBe('warning');
    expect(ids(run(base({ paymentMeans: { code: '99' } })))).toContain('AE-PAYMENT-MEANS');
  });

  it('AE-IBAN: a malformed IBAN is a warning', () => {
    expect(
      run(base({ paymentMeans: { code: '30', iban: 'NOT-AN-IBAN' } })).find((i) => i.ruleId === 'AE-IBAN')
        ?.severity,
    ).toBe('warning');
  });
});

describe('VAT category and rate', () => {
  it('AE-VAT-CATEGORY-RATE: standard-rated lines must be 5%; zero-rated lines must be 0%', () => {
    const wrongS = run(
      base({ lines: [{ description: 'x', quantity: 1, unitPrice: 10, vatCategory: 'S', vatRate: 0 }] }),
    );
    expect(ids(wrongS)).toContain('AE-VAT-CATEGORY-RATE');
    const wrongZ = run(
      base({ lines: [{ description: 'x', quantity: 1, unitPrice: 10, vatCategory: 'Z', vatRate: 5 }] }),
    );
    expect(ids(wrongZ)).toContain('AE-VAT-CATEGORY-RATE');
    const rightZ = run(
      base({ lines: [{ description: 'x', quantity: 1, unitPrice: 10, vatCategory: 'Z', vatRate: 0 }] }),
    );
    expect(ids(rightZ)).not.toContain('AE-VAT-CATEGORY-RATE');
  });
});

describe('common rules', () => {
  it('COMMON-DATE-ORDER: a due date before the issue date is an error', () => {
    expect(ids(run(base({ dueDate: '2026-11-01' })))).toContain('COMMON-DATE-ORDER');
    expect(ids(run(base({ dueDate: '2026-12-20' })))).not.toContain('COMMON-DATE-ORDER');
  });

  it('COMMON-FUTURE-DATE: an issue date in the future is an error', () => {
    expect(ids(run(base({ issueDate: '2027-06-01' })))).toContain('COMMON-FUTURE-DATE');
    expect(ids(run(base({ issueDate: '2026-12-01' })))).not.toContain('COMMON-FUTURE-DATE');
  });

  it('COMMON-SAME-PARTY: seller and buyer with the same TRN is an error', () => {
    const issues = run(
      base({ buyer: { name: 'Same', trn: '100000000000001', endpointId: '0235:1000000011' } }),
    );
    expect(ids(issues)).toContain('COMMON-SAME-PARTY');
  });

  it('COMMON-ZERO-PAYABLE: a zero invoice total is a warning (credit notes are exempt)', () => {
    const zero = base({
      lines: [{ description: 'x', quantity: 1, unitPrice: 0, vatCategory: 'Z', vatRate: 0 }],
    });
    expect(run(zero).find((i) => i.ruleId === 'COMMON-ZERO-PAYABLE')?.severity).toBe('warning');
    const creditZero = { ...zero, docType: 'creditNote' as const, referencedInvoice: { docNumber: 'V-0' } };
    expect(ids(run(creditZero))).not.toContain('COMMON-ZERO-PAYABLE');
  });
});

describe('one-click fix (strip separators)', () => {
  it('removes spaces and dashes and returns exactly 15 digits', () => {
    expect(applyFix('strip-separators', 'seller.trn', '100 000-000 000 001')).toBe('100000000000001');
  });

  it('refuses a fix that would not give 15 digits, a fix for another path, or an unknown fix (409)', () => {
    expect(() => applyFix('strip-separators', 'seller.trn', '123')).toThrow(/does not apply/);
    expect(() => applyFix('strip-separators', 'currency', 'AED')).toThrow(/does not apply/);
    expect(() => applyFix('change-amount', 'seller.trn', '100000000000001')).toThrow(/does not apply/);
  });
});
