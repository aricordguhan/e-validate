// PINT AE (UAE e-invoicing) UBL 2.1 writer. Built from a stored, validated document.
// The output is deterministic (no clock, no random values), so the golden-file tests can compare it.
// cbc:UUID is always written: DRC rejects a document without it (ibr-193-ae).
import { esc } from './xmlTree.js';

export const CUSTOMIZATION_ID = 'urn:peppol:pint:billing-1@ae-1';
export const PROFILE_ID = 'urn:peppol:bis:billing';
const PEPPOL_TRN_SCHEME = '0235';
const UBL_NS = {
  Invoice: 'urn:oasis:names:specification:ubl:schema:xsd:Invoice-2',
  CreditNote: 'urn:oasis:names:specification:ubl:schema:xsd:CreditNote-2',
};
const CAC = 'urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2';
const CBC = 'urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2';

// Only the fields the writer reads. Mongoose lean objects satisfy it; Decimal128 values print through toString().
interface Money {
  toString(): string;
}
export interface PintParty {
  name: string;
  trn?: string | null;
  endpointId?: string | null;
  legalId?: string | null;
  legalIdType?: string | null;
  legalAuthority?: string | null;
  emirate?: string | null;
  address?: {
    street?: string | null;
    city?: string | null;
    postalZone?: string | null;
    countryCode?: string | null;
  } | null;
}
export interface PintLine {
  lineNo: number;
  description: string;
  quantity: number;
  unitCode: string;
  unitPrice: Money;
  vatCategory: string;
  vatRate: number;
  commodityCode?: string | null;
  discount?: Money | null;
  itemCode?: string | null;
  lineNet: Money;
}
export interface PintInvoice {
  docType: string;
  docNumber: string;
  uuid: string;
  issueDate: Date;
  issueTime?: string | null;
  dueDate?: Date | null;
  currency?: string | null;
  customizationId?: string | null;
  profileId?: string | null;
  taxCurrency?: string | null;
  taxAmountInTaxCurrency?: Money | null;
  seller: PintParty;
  buyer: PintParty;
  paymentMeans?: {
    code?: string | null;
    iban?: string | null;
    bic?: string | null;
    terms?: string | null;
  } | null;
  referencedInvoice?: { docNumber?: string | null; issueDate?: Date | null } | null;
  lines: PintLine[];
  totals: {
    lineExtension: Money;
    taxExclusive: Money;
    vatTotal: Money;
    taxInclusive: Money;
    payable: Money;
    vatBreakdown: { category: string; rate: number; taxable: Money; tax: Money }[];
  };
}

const iso = (date: Date) => date.toISOString().slice(0, 10);
const money = (value: Money) => Number(String(value)).toFixed(2);

// "0235:1000000001" -> schemeID 0235, value 1000000001.
function endpoint(value: string | null | undefined): { scheme: string; id: string } | null {
  const m = /^(\d{4}):(\d+)$/.exec(value ?? '');
  return m ? { scheme: m[1] ?? PEPPOL_TRN_SCHEME, id: m[2] ?? '' } : null;
}

function party(tag: 'AccountingSupplierParty' | 'AccountingCustomerParty', p: PintParty): string {
  const ep = endpoint(p.endpointId);
  if (tag === 'AccountingSupplierParty' && !ep)
    throw new Error('The seller has no endpoint ID (0235:<TIN>).');
  const addr = p.address ?? {};
  const legal = p.legalId
    ? `<cbc:CompanyID schemeAgencyID="${esc(p.legalIdType || 'TL')}"${p.legalAuthority ? ` schemeAgencyName="${esc(p.legalAuthority)}"` : ''}>${esc(p.legalId)}</cbc:CompanyID>`
    : '';
  return `  <cac:${tag}>
    <cac:Party>
${ep ? `      <cbc:EndpointID schemeID="${esc(ep.scheme)}">${esc(ep.id)}</cbc:EndpointID>\n` : ''}      <cac:PartyName><cbc:Name>${esc(p.name)}</cbc:Name></cac:PartyName>
      <cac:PostalAddress>
        <cbc:StreetName>${esc(addr.street)}</cbc:StreetName>
        <cbc:CityName>${esc(addr.city)}</cbc:CityName>
        <cbc:PostalZone>${esc(addr.postalZone)}</cbc:PostalZone>
${p.emirate ? `        <cbc:CountrySubentity>${esc(p.emirate)}</cbc:CountrySubentity>\n` : ''}        <cac:Country><cbc:IdentificationCode>${esc(addr.countryCode || 'AE')}</cbc:IdentificationCode></cac:Country>
      </cac:PostalAddress>
${p.trn ? `      <cac:PartyTaxScheme><cbc:CompanyID>${esc(p.trn)}</cbc:CompanyID><cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme></cac:PartyTaxScheme>\n` : ''}      <cac:PartyLegalEntity><cbc:RegistrationName>${esc(p.name)}</cbc:RegistrationName>${legal}</cac:PartyLegalEntity>
    </cac:Party>
  </cac:${tag}>`;
}

function taxCategory(
  tag: 'TaxCategory' | 'ClassifiedTaxCategory',
  category: string,
  rate: number,
  indent: string,
): string {
  const reason =
    category === 'E' ? `${indent}  <cbc:TaxExemptionReason>Exempt from VAT</cbc:TaxExemptionReason>\n` : '';
  return `${indent}<cac:${tag}>
${indent}  <cbc:ID>${esc(category)}</cbc:ID>
${indent}  <cbc:Percent>${esc(rate)}</cbc:Percent>
${reason}${indent}  <cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme>
${indent}</cac:${tag}>`;
}

// Line-level discount (old template): the amount off the line, with the line amount it was taken from.
function lineDiscount(line: PintLine, cur: string): string {
  const gross = (line.quantity * Number(String(line.unitPrice))).toFixed(2);
  return `    <cac:AllowanceCharge>
      <cbc:ChargeIndicator>false</cbc:ChargeIndicator>
      <cbc:AllowanceChargeReason>Discount</cbc:AllowanceChargeReason>
      <cbc:Amount currencyID="${esc(cur)}">${money(line.discount as Money)}</cbc:Amount>
      <cbc:BaseAmount currencyID="${esc(cur)}">${gross}</cbc:BaseAmount>
    </cac:AllowanceCharge>
`;
}

export function buildPintAeXml(doc: PintInvoice): string {
  if (!doc.uuid) throw new Error('cbc:UUID is missing');
  const credit = doc.docType === 'creditNote';
  const root = credit ? 'CreditNote' : 'Invoice';
  const ns = credit ? UBL_NS.CreditNote : UBL_NS.Invoice;
  const lineTag = credit ? 'CreditNoteLine' : 'InvoiceLine';
  const qtyTag = credit ? 'CreditedQuantity' : 'InvoicedQuantity';
  const typeTag = credit ? 'CreditNoteTypeCode' : 'InvoiceTypeCode';
  const typeCode = credit ? '381' : '380';
  const cur = doc.currency || 'AED';
  const t = doc.totals;

  const subtotals = t.vatBreakdown
    .map(
      (g) => `    <cac:TaxSubtotal>
      <cbc:TaxableAmount currencyID="${esc(cur)}">${money(g.taxable)}</cbc:TaxableAmount>
      <cbc:TaxAmount currencyID="${esc(cur)}">${money(g.tax)}</cbc:TaxAmount>
${taxCategory('TaxCategory', g.category, g.rate, '      ')}
    </cac:TaxSubtotal>`,
    )
    .join('\n');

  const lines = doc.lines
    .map(
      (l) => `  <cac:${lineTag}>
    <cbc:ID>${l.lineNo}</cbc:ID>
    <cbc:${qtyTag} unitCode="${esc(l.unitCode)}">${esc(l.quantity)}</cbc:${qtyTag}>
    <cbc:LineExtensionAmount currencyID="${esc(cur)}">${money(l.lineNet)}</cbc:LineExtensionAmount>
${l.discount && Number(String(l.discount)) > 0 ? lineDiscount(l, cur) : ''}    <cac:Item>
      <cbc:Name>${esc(l.description)}</cbc:Name>
${l.itemCode ? `      <cac:SellersItemIdentification><cbc:ID>${esc(l.itemCode)}</cbc:ID></cac:SellersItemIdentification>\n` : ''}${l.commodityCode ? `      <cac:CommodityClassification><cbc:ItemClassificationCode listID="HS">${esc(l.commodityCode)}</cbc:ItemClassificationCode></cac:CommodityClassification>\n` : ''}${taxCategory('ClassifiedTaxCategory', l.vatCategory, l.vatRate, '      ')}
    </cac:Item>
    <cac:Price><cbc:PriceAmount currencyID="${esc(cur)}">${money(l.unitPrice)}</cbc:PriceAmount></cac:Price>
  </cac:${lineTag}>`,
    )
    .join('\n');

  const pm = doc.paymentMeans;
  const paymentMeans = pm?.code
    ? `  <cac:PaymentMeans><cbc:PaymentMeansCode>${esc(pm.code)}</cbc:PaymentMeansCode><cbc:PaymentID>${esc(doc.docNumber)}</cbc:PaymentID>${
        pm.iban
          ? `<cac:PayeeFinancialAccount><cbc:ID>${esc(pm.iban)}</cbc:ID>${
              pm.bic
                ? `<cac:FinancialInstitutionBranch><cbc:ID>${esc(pm.bic)}</cbc:ID></cac:FinancialInstitutionBranch>`
                : ''
            }</cac:PayeeFinancialAccount>`
          : ''
      }</cac:PaymentMeans>\n`
    : '';
  // Tax in a second currency (the document's TaxTotal with the tax currency), when the invoice gives one.
  const taxInTaxCurrency =
    doc.taxCurrency && doc.taxAmountInTaxCurrency !== undefined && doc.taxAmountInTaxCurrency !== null
      ? `  <cac:TaxTotal>\n    <cbc:TaxAmount currencyID="${esc(doc.taxCurrency)}">${money(doc.taxAmountInTaxCurrency)}</cbc:TaxAmount>\n  </cac:TaxTotal>\n`
      : '';
  const terms = pm?.terms
    ? `  <cac:PaymentTerms><cbc:Note>${esc(pm.terms)}</cbc:Note></cac:PaymentTerms>\n`
    : '';
  const billing = doc.referencedInvoice?.docNumber
    ? `  <cac:BillingReference><cac:InvoiceDocumentReference><cbc:ID>${esc(doc.referencedInvoice.docNumber)}</cbc:ID>${
        doc.referencedInvoice.issueDate
          ? `<cbc:IssueDate>${iso(doc.referencedInvoice.issueDate)}</cbc:IssueDate>`
          : ''
      }</cac:InvoiceDocumentReference></cac:BillingReference>\n`
    : '';

  return `<?xml version="1.0" encoding="UTF-8"?>
<${root} xmlns="${ns}" xmlns:cac="${CAC}" xmlns:cbc="${CBC}">
  <cbc:CustomizationID>${esc(doc.customizationId || CUSTOMIZATION_ID)}</cbc:CustomizationID>
  <cbc:ProfileID>${esc(doc.profileId || PROFILE_ID)}</cbc:ProfileID>
  <cbc:ID>${esc(doc.docNumber)}</cbc:ID>
  <cbc:UUID>${esc(doc.uuid)}</cbc:UUID>
  <cbc:IssueDate>${iso(doc.issueDate)}</cbc:IssueDate>
${doc.issueTime ? `  <cbc:IssueTime>${esc(doc.issueTime)}</cbc:IssueTime>\n` : ''}${doc.dueDate && !credit ? `  <cbc:DueDate>${iso(doc.dueDate)}</cbc:DueDate>\n` : ''}  <cbc:${typeTag}>${typeCode}</cbc:${typeTag}>
  <cbc:DocumentCurrencyCode>${esc(cur)}</cbc:DocumentCurrencyCode>
${billing}${party('AccountingSupplierParty', doc.seller)}
${party('AccountingCustomerParty', doc.buyer)}
  <cac:Delivery><cbc:ActualDeliveryDate>${iso(doc.issueDate)}</cbc:ActualDeliveryDate></cac:Delivery>
${paymentMeans}${terms}  <cac:TaxTotal>
    <cbc:TaxAmount currencyID="${esc(cur)}">${money(t.vatTotal)}</cbc:TaxAmount>
${subtotals}
  </cac:TaxTotal>
${taxInTaxCurrency}  <cac:LegalMonetaryTotal>
    <cbc:LineExtensionAmount currencyID="${esc(cur)}">${money(t.lineExtension)}</cbc:LineExtensionAmount>
    <cbc:TaxExclusiveAmount currencyID="${esc(cur)}">${money(t.taxExclusive)}</cbc:TaxExclusiveAmount>
    <cbc:TaxInclusiveAmount currencyID="${esc(cur)}">${money(t.taxInclusive)}</cbc:TaxInclusiveAmount>
    <cbc:PayableAmount currencyID="${esc(cur)}">${money(t.payable)}</cbc:PayableAmount>
  </cac:LegalMonetaryTotal>
${lines}
</${root}>
`;
}
