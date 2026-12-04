// PINT AE (UAE e-invoicing) UBL 2.1 writer. Built from a stored, validated document.
// The output is deterministic (no clock, no random values), so the golden-file tests can compare it.
// cbc:UUID is always written: DRC rejects a document without it (ibr-193-ae).
// Element order, amounts and emirate codes follow the old app's AE pack (countries/AE.js).
import { esc } from './xmlTree.js';

export const CUSTOMIZATION_ID = 'urn:peppol:pint:billing-1@ae-1';
export const PROFILE_ID = 'urn:peppol:bis:billing';
export const CURRENCY = 'AED';
const PEPPOL_TRN_SCHEME = '0235';
const UBL_NS = {
  Invoice: 'urn:oasis:names:specification:ubl:schema:xsd:Invoice-2',
  CreditNote: 'urn:oasis:names:specification:ubl:schema:xsd:CreditNote-2',
};
const CAC = 'urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2';
const CBC = 'urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2';
const DEFAULT_TRANSACTION_TYPE = '00000000';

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
  // Eight characters of 0 and 1 (old 53-column template). Written as cbc:ProfileExecutionID.
  transactionType?: string | null;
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

// Emirate codes for CountrySubentity (PINT AE). Common spellings are mapped; anything else is written as given.
const EMIRATES: Record<string, string> = {
  DXB: 'DXB',
  DU: 'DXB',
  DUBAI: 'DXB',
  AUH: 'AUH',
  AZ: 'AUH',
  AD: 'AUH',
  'ABU DHABI': 'AUH',
  SHJ: 'SHJ',
  SH: 'SHJ',
  SHARJAH: 'SHJ',
  AJM: 'AJM',
  AJ: 'AJM',
  AJMAN: 'AJM',
  UAQ: 'UAQ',
  UQ: 'UAQ',
  'UMM AL QUWAIN': 'UAQ',
  RAK: 'RAK',
  RK: 'RAK',
  'RAS AL KHAIMAH': 'RAK',
  FUJ: 'FUJ',
  FU: 'FUJ',
  FUJAIRAH: 'FUJ',
};
export function emirateCode(value: string): string {
  return EMIRATES[value.trim().toUpperCase()] ?? value;
}

const iso = (date: Date) => date.toISOString().slice(0, 10);
const money = (value: Money) => Number(String(value)).toFixed(2);
// Old app's round2: half away from zero at two decimals.
const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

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
  // A supplier carries a contact name (old app). Empty elements are removed by stripEmptyElements.
  const contact =
    tag === 'AccountingSupplierParty'
      ? `      <cac:Contact><cbc:Name>${esc(p.name)}</cbc:Name></cac:Contact>\n`
      : '';
  return `  <cac:${tag}>
    <cac:Party>
${ep ? `      <cbc:EndpointID schemeID="${esc(ep.scheme)}">${esc(ep.id)}</cbc:EndpointID>\n` : ''}      <cac:PartyName><cbc:Name>${esc(p.name)}</cbc:Name></cac:PartyName>
      <cac:PostalAddress>
        <cbc:StreetName>${esc(addr.street)}</cbc:StreetName>
        <cbc:CityName>${esc(addr.city)}</cbc:CityName>
        <cbc:PostalZone>${esc(addr.postalZone)}</cbc:PostalZone>
${p.emirate ? `        <cbc:CountrySubentity>${esc(emirateCode(p.emirate))}</cbc:CountrySubentity>\n` : ''}        <cac:Country><cbc:IdentificationCode>${esc(addr.countryCode || 'AE')}</cbc:IdentificationCode></cac:Country>
      </cac:PostalAddress>
${p.trn ? `      <cac:PartyTaxScheme><cbc:CompanyID>${esc(p.trn)}</cbc:CompanyID><cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme></cac:PartyTaxScheme>\n` : ''}      <cac:PartyLegalEntity><cbc:RegistrationName>${esc(p.name)}</cbc:RegistrationName>${legal}</cac:PartyLegalEntity>
${contact}    </cac:Party>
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

// Removes every element with no content, then each parent that is left empty (old app: never write an empty element).
// Only leaf and wrapper elements are removed; the XML declaration and the root keep their place.
export function stripEmptyElements(xml: string): string {
  const EMPTY = /<([A-Za-z][\w.-]*(?::[A-Za-z][\w.-]*)?)(?:\s[^<>]*)?>\s*<\/\1>/g;
  let previous = '';
  let current = xml;
  while (current !== previous) {
    previous = current;
    current = current.replace(EMPTY, '');
  }
  return current;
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
  const cur = doc.currency || CURRENCY;
  // An invoice in another currency also states its VAT in AED (old app: the second TaxTotal and TaxCurrencyCode).
  const foreign = cur !== CURRENCY;
  const t = doc.totals;
  const transactionType =
    doc.transactionType && /^[01]{8}$/.test(doc.transactionType)
      ? doc.transactionType
      : DEFAULT_TRANSACTION_TYPE;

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
    .map((l) => {
      const net = Number(String(l.lineNet));
      const unit = money(l.unitPrice);
      const lineVat = round2((net * l.vatRate) / 100);
      return `  <cac:${lineTag}>
    <cbc:ID>${l.lineNo}</cbc:ID>
    <cbc:${qtyTag} unitCode="${esc(l.unitCode)}">${esc(l.quantity)}</cbc:${qtyTag}>
    <cbc:LineExtensionAmount currencyID="${esc(cur)}">${money(l.lineNet)}</cbc:LineExtensionAmount>
    <cac:Item>
      <cbc:Description>${esc(l.description)}</cbc:Description>
      <cbc:Name>${esc(l.description)}</cbc:Name>
${l.itemCode ? `      <cac:SellersItemIdentification><cbc:ID>${esc(l.itemCode)}</cbc:ID></cac:SellersItemIdentification>\n` : ''}${l.commodityCode ? `      <cac:CommodityClassification><cbc:ItemClassificationCode listID="HS">${esc(l.commodityCode)}</cbc:ItemClassificationCode></cac:CommodityClassification>\n` : ''}${taxCategory('ClassifiedTaxCategory', l.vatCategory, l.vatRate, '      ')}
    </cac:Item>
    <cac:Price>
      <cbc:PriceAmount currencyID="${esc(cur)}">${unit}</cbc:PriceAmount>
      <cbc:BaseQuantity unitCode="${esc(l.unitCode)}">1</cbc:BaseQuantity>
      <cac:AllowanceCharge>
        <cbc:ChargeIndicator>false</cbc:ChargeIndicator>
        <cbc:Amount currencyID="${esc(cur)}">0.00</cbc:Amount>
        <cbc:BaseAmount currencyID="${esc(cur)}">${unit}</cbc:BaseAmount>
      </cac:AllowanceCharge>
    </cac:Price>
    <cac:ItemPriceExtension>
      <cbc:Amount currencyID="${esc(cur)}">${round2(net + lineVat).toFixed(2)}</cbc:Amount>
      <cac:TaxTotal><cbc:TaxAmount currencyID="${esc(cur)}">${lineVat.toFixed(2)}</cbc:TaxAmount></cac:TaxTotal>
    </cac:ItemPriceExtension>
  </cac:${lineTag}>`;
    })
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
  const taxInAed =
    foreign && doc.taxAmountInTaxCurrency !== undefined && doc.taxAmountInTaxCurrency !== null
      ? `  <cac:TaxTotal>\n    <cbc:TaxAmount currencyID="${CURRENCY}">${money(doc.taxAmountInTaxCurrency)}</cbc:TaxAmount>\n  </cac:TaxTotal>\n`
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

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<${root} xmlns="${ns}" xmlns:cac="${CAC}" xmlns:cbc="${CBC}">
  <cbc:CustomizationID>${esc(doc.customizationId || CUSTOMIZATION_ID)}</cbc:CustomizationID>
  <cbc:ProfileID>${esc(doc.profileId || PROFILE_ID)}</cbc:ProfileID>
  <cbc:ProfileExecutionID>${esc(transactionType)}</cbc:ProfileExecutionID>
  <cbc:ID>${esc(doc.docNumber)}</cbc:ID>
  <cbc:UUID>${esc(doc.uuid)}</cbc:UUID>
  <cbc:IssueDate>${iso(doc.issueDate)}</cbc:IssueDate>
${doc.issueTime ? `  <cbc:IssueTime>${esc(doc.issueTime)}</cbc:IssueTime>\n` : ''}${doc.dueDate && !credit ? `  <cbc:DueDate>${iso(doc.dueDate)}</cbc:DueDate>\n` : ''}  <cbc:${typeTag}>${typeCode}</cbc:${typeTag}>
  <cbc:DocumentCurrencyCode>${esc(cur)}</cbc:DocumentCurrencyCode>
${foreign ? `  <cbc:TaxCurrencyCode>${CURRENCY}</cbc:TaxCurrencyCode>\n` : ''}${billing}${party('AccountingSupplierParty', doc.seller)}
${party('AccountingCustomerParty', doc.buyer)}
  <cac:Delivery><cbc:ActualDeliveryDate>${iso(doc.issueDate)}</cbc:ActualDeliveryDate></cac:Delivery>
${paymentMeans}${terms}  <cac:TaxTotal>
    <cbc:TaxAmount currencyID="${esc(cur)}">${money(t.vatTotal)}</cbc:TaxAmount>
${subtotals}
  </cac:TaxTotal>
${taxInAed}  <cac:LegalMonetaryTotal>
    <cbc:LineExtensionAmount currencyID="${esc(cur)}">${money(t.lineExtension)}</cbc:LineExtensionAmount>
    <cbc:TaxExclusiveAmount currencyID="${esc(cur)}">${money(t.taxExclusive)}</cbc:TaxExclusiveAmount>
    <cbc:TaxInclusiveAmount currencyID="${esc(cur)}">${money(t.taxInclusive)}</cbc:TaxInclusiveAmount>
    <cbc:PayableAmount currencyID="${esc(cur)}">${money(t.payable)}</cbc:PayableAmount>
  </cac:LegalMonetaryTotal>
${lines}
</${root}>
`;
  return stripEmptyElements(xml);
}
