// PINT AE XML: golden files, cbc:UUID always present, and refusal of an incomplete document.
import { describe, expect, it } from 'vitest';
import { buildPintAeXml } from '../../src/drc/pintAe.js';
import { fixture, sampleInvoice } from '../helpers/drc.js';

describe('PINT AE UBL 2.1 writer', () => {
  it('matches the golden invoice file (every element, in UBL order)', () => {
    expect(buildPintAeXml(sampleInvoice())).toBe(fixture('golden-pint-ae-invoice.xml'));
  });

  it('matches the golden credit note file (type 381, billing reference)', () => {
    const credit = sampleInvoice({
      docType: 'creditNote',
      docNumber: 'CN-2026-0001',
      referencedInvoice: { docNumber: 'INV-2026-0001', issueDate: new Date('2026-12-01T00:00:00Z') },
    });
    expect(buildPintAeXml(credit)).toBe(fixture('golden-pint-ae-credit-note.xml'));
  });

  it('is deterministic: the same document gives the same bytes', () => {
    expect(buildPintAeXml(sampleInvoice())).toBe(buildPintAeXml(sampleInvoice()));
  });

  it('always writes cbc:UUID with the stored value (DRC rejects without it, ibr-193-ae)', () => {
    const xml = buildPintAeXml(sampleInvoice({ uuid: 'ABC123' }));
    expect(xml).toMatch(/<cbc:UUID>ABC123<\/cbc:UUID>/);
  });

  it('refuses to write a document with no UUID', () => {
    expect(() => buildPintAeXml(sampleInvoice({ uuid: '' }))).toThrow(/UUID/);
  });

  it('refuses a seller without an endpoint ID (0235:<TIN>)', () => {
    const seller = { ...sampleInvoice().seller, endpointId: null };
    expect(() => buildPintAeXml(sampleInvoice({ seller }))).toThrow(/endpoint ID/);
  });

  it('escapes names so the XML stays well formed', () => {
    const xml = buildPintAeXml(
      sampleInvoice({ lines: [{ ...sampleInvoice().lines[0]!, description: 'A & B <test>' }] }),
    );
    expect(xml).toContain('A &amp; B &lt;test&gt;');
    expect(xml).not.toContain('A & B <test>');
  });
});
