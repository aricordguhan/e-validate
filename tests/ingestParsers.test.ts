// Parser and normalization unit tests: no database. XXE, entities, CSV quoting, exact cents.
import { describe, expect, it } from 'vitest';
import { parseXml, XmlError, decodeText } from '../src/ingest/xml.js';
import { mapUbl } from '../src/ingest/ubl.js';
import { mapCsv, parseCsvRows } from '../src/ingest/csv.js';
import { parseJsonInvoices } from '../src/ingest/json.js';
import { normalizeInvoice } from '../src/ingest/normalize.js';
import { validateInvoice } from '../src/validation/rules.js';
import { InvoiceInputSchema } from '../src/shared/index.js';

const XXE = `<?xml version="1.0"?>
<!DOCTYPE Invoice [ <!ENTITY xxe SYSTEM "file:///etc/passwd"> ]>
<Invoice><ID>&xxe;</ID></Invoice>`;

describe('XML reader is XXE-safe', () => {
  it('refuses any DOCTYPE declaration', () => {
    expect(() => parseXml(XXE)).toThrow(XmlError);
    expect(() => parseXml(XXE)).toThrow(/DOCTYPE/);
  });

  it('refuses an entity reference that is not a standard one', () => {
    expect(() => decodeText('a &custom; b')).toThrow(/Entity references/);
  });

  it('decodes the five predefined entities and numeric references', () => {
    expect(decodeText('&lt;&gt;&amp;&quot;&apos;&#65;&#x42;')).toBe('<>&"\'AB');
  });

  it('refuses an invalid numeric reference', () => {
    expect(() => decodeText('&#xD800;')).toThrow(XmlError);
  });

  it('reads CDATA and ignores comments; refuses unclosed elements', () => {
    const root = parseXml('<a><!-- note --><b><![CDATA[x < y]]></b></a>');
    expect(root.children[0]?.children[0]?.text).toBe('x < y');
    expect(() => parseXml('<a><b></a>')).toThrow(XmlError);
  });

  it('limits the nesting depth', () => {
    const deep = `${'<a>'.repeat(80)}${'</a>'.repeat(80)}`;
    expect(() => parseXml(deep)).toThrow(/nested too deeply/);
  });
});

describe('UBL mapping', () => {
  const invoiceXml = `<?xml version="1.0" encoding="UTF-8"?>
<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2"
  xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2"
  xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2">
  <cbc:ID>UBL-0001</cbc:ID>
  <cbc:IssueDate>2026-12-01</cbc:IssueDate>
  <cbc:InvoiceTypeCode>380</cbc:InvoiceTypeCode>
  <cbc:DocumentCurrencyCode>AED</cbc:DocumentCurrencyCode>
  <cac:AccountingSupplierParty><cac:Party>
    <cac:PartyName><cbc:Name>Seller &amp; Sons LLC</cbc:Name></cac:PartyName>
    <cac:PostalAddress><cbc:CityName>Dubai</cbc:CityName><cbc:CountrySubentity>Dubai</cbc:CountrySubentity>
      <cac:Country><cbc:IdentificationCode>ae</cbc:IdentificationCode></cac:Country></cac:PostalAddress>
    <cac:PartyTaxScheme><cbc:CompanyID>100000000000001</cbc:CompanyID><cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme></cac:PartyTaxScheme>
  </cac:Party></cac:AccountingSupplierParty>
  <cac:AccountingCustomerParty><cac:Party>
    <cac:PartyName><cbc:Name>Buyer LLC</cbc:Name></cac:PartyName>
    <cac:PartyTaxScheme><cbc:CompanyID>100000000000011</cbc:CompanyID></cac:PartyTaxScheme>
  </cac:Party></cac:AccountingCustomerParty>
  <cac:InvoiceLine>
    <cbc:ID>1</cbc:ID>
    <cbc:InvoicedQuantity unitCode="EA">3</cbc:InvoicedQuantity>
    <cbc:LineExtensionAmount currencyID="AED">300.00</cbc:LineExtensionAmount>
    <cac:Item><cbc:Name>Widget</cbc:Name>
      <cac:ClassifiedTaxCategory><cbc:ID>S</cbc:ID><cbc:Percent>5</cbc:Percent></cac:ClassifiedTaxCategory>
    </cac:Item>
    <cac:Price><cbc:PriceAmount>100.00</cbc:PriceAmount></cac:Price>
  </cac:InvoiceLine>
</Invoice>`;

  it('maps a UBL invoice to the canonical input and validates it', () => {
    const mapped = mapUbl(invoiceXml);
    expect(mapped.errors).toEqual([]);
    expect(mapped.invoices).toHaveLength(1);
    const value = mapped.invoices[0]!.value;
    expect(value.docType).toBe('invoice');
    expect(value.docNumber).toBe('UBL-0001');
    expect((value.seller as { name: string }).name).toBe('Seller & Sons LLC');
    expect((value.seller as { emirate: string }).emirate).toBe('DXB');
    const parsed = InvoiceInputSchema.safeParse(value);
    expect(parsed.success).toBe(true);
  });

  it('maps a credit note by type code 381', () => {
    const credit = invoiceXml.replace('<cbc:InvoiceTypeCode>380', '<cbc:InvoiceTypeCode>381');
    expect(mapUbl(credit).invoices[0]!.value.docType).toBe('creditNote');
  });

  it('reads several invoices from a wrapper element', () => {
    const inner = invoiceXml.replace(/^[\s\S]*?<Invoice[^>]*>/, '').replace('</Invoice>', '');
    const wrapped = `<Wrapper><Invoice>${inner}</Invoice><Invoice>${inner}</Invoice></Wrapper>`;
    const mapped = mapUbl(wrapped);
    expect(mapped.errors).toEqual([]);
    expect(mapped.invoices).toHaveLength(2);
  });

  it('answers an XXE file with an error and no invoices', () => {
    const mapped = mapUbl(XXE);
    expect(mapped.invoices).toEqual([]);
    expect(mapped.errors[0]?.message).toMatch(/DOCTYPE/);
  });
});

describe('CSV reader', () => {
  it('handles quotes, doubled quotes, commas in quotes and CRLF', () => {
    const rows = parseCsvRows('a,"b, c","say ""hi"""\r\n1,2,3\r\n');
    expect(rows).toEqual([
      ['a', 'b, c', 'say "hi"'],
      ['1', '2', '3'],
    ]);
  });

  it('refuses a file with an unclosed quote', () => {
    expect(() => parseCsvRows('a,"b')).toThrow(/not closed/);
  });

  it('groups lines of one invoice together and reports a changed invoice-level value', () => {
    const header =
      'docType,docNumber,issueDate,sellerName,sellerTrn,buyerName,description,quantity,unitPrice,vatCategory,vatRate';
    const good = mapCsv(
      `${header}\ninvoice,I-1,2026-12-01,S,100000000000001,B,Item A,1,10,S,5\ninvoice,I-1,2026-12-01,S,100000000000001,B,Item B,2,10,S,5\n`,
    );
    expect(good.errors).toEqual([]);
    expect(good.invoices).toHaveLength(1);
    expect((good.invoices[0]!.value.lines as unknown[]).length).toBe(2);

    const bad = mapCsv(
      `${header}\ninvoice,I-1,2026-12-01,S,100000000000001,B,Item A,1,10,S,5\ninvoice,I-1,2026-12-02,S,100000000000001,B,Item B,2,10,S,5\n`,
    );
    expect(bad.errors[0]).toMatchObject({ row: 3, column: 'issueDate' });
  });

  it('reports a missing required column and an unknown column', () => {
    const missing = mapCsv('docType,docNumber\ninvoice,I-1\n');
    expect(missing.errors.some((e) => e.column === 'sellerName')).toBe(true);
    const unknown = mapCsv(
      'docType,docNumber,issueDate,sellerName,sellerTrn,buyerName,description,quantity,unitPrice,vatCategory,vatRate,secret\n',
    );
    // An unknown column never blocks the file: it is listed once as a warning.
    expect(unknown.errors).toEqual([]);
    expect(unknown.warnings).toEqual(['Ignored unknown columns: secret.']);
  });
});

describe('JSON reader and normalization', () => {
  it('reports invalid JSON without a stack', () => {
    const parsed = parseJsonInvoices('{ not json');
    expect(parsed.errors[0]?.message).toMatch(/not valid JSON/);
  });

  it('computes line and document totals in exact cents', () => {
    const input = InvoiceInputSchema.parse({
      docType: 'invoice',
      docNumber: 'CENTS-1',
      issueDate: '2026-12-01',
      seller: { name: 'S', trn: '100000000000001' },
      buyer: { name: 'B' },
      lines: [
        { description: 'a', quantity: 3, unitPrice: '0.10', vatCategory: 's', vatRate: 5 },
        { description: 'b', quantity: 1, unitPrice: '0.20', vatCategory: 'S', vatRate: 5 },
      ],
    });
    const { invoice, issues } = normalizeInvoice(input);
    expect(issues).toEqual([]);
    // Line 1: 3 x 0.10 = 0.30, VAT 5% = 0.015 -> 0.02 (half up). Line 2: 0.20, VAT 0.01. Net 0.50, VAT 0.03.
    expect(invoice?.totals.lineExtension).toBe('0.50');
    expect(invoice?.totals.vatTotal).toBe('0.03');
    expect(invoice?.totals.payable).toBe('0.53');
    expect(invoice?.lines[0]?.vatCategory).toBe('S');
  });

  it('refuses an impossible date such as 30 February', () => {
    const input = InvoiceInputSchema.parse({
      docType: 'invoice',
      docNumber: 'DATE-1',
      issueDate: '2026-02-30',
      seller: { name: 'S', trn: '100000000000001' },
      buyer: { name: 'B' },
      lines: [{ description: 'a', quantity: 1, unitPrice: 1, vatCategory: 'S', vatRate: 5 }],
    });
    const { invoice, issues } = normalizeInvoice(input);
    expect(invoice).toBeNull();
    expect(issues[0]?.column).toBe('issueDate');
  });

  it('the rule engine flags a seller TRN that is not 15 digits (normalization keeps it)', () => {
    const input = InvoiceInputSchema.parse({
      docType: 'invoice',
      docNumber: 'TRN-1',
      issueDate: '2026-12-01',
      seller: { name: 'S', trn: '123' },
      buyer: { name: 'B' },
      lines: [{ description: 'a', quantity: 1, unitPrice: 1, vatCategory: 'S', vatRate: 5 }],
    });
    const { invoice } = normalizeInvoice(input);
    expect(invoice).not.toBeNull();
    expect(validateInvoice({ invoice: invoice!, now: new Date() }).map((i) => i.ruleId)).toContain(
      'AE-TRN-SELLER',
    );
  });

  it('refuses an unknown field, such as a companyId sent by the client', () => {
    const parsed = InvoiceInputSchema.safeParse({
      docType: 'invoice',
      docNumber: 'X',
      issueDate: '2026-12-01',
      companyId: '64b000000000000000000001',
      seller: { name: 'S', trn: '100000000000001' },
      buyer: { name: 'B' },
      lines: [{ description: 'a', quantity: 1, unitPrice: 1, vatCategory: 'S', vatRate: 5 }],
    });
    expect(parsed.success).toBe(false);
  });
});
