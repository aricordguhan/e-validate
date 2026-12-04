// UBL 2.1 Invoice / CreditNote (Peppol / PINT AE style) mapped to the canonical invoice input.
// Output objects are validated afterwards by InvoiceInputSchema, exactly like JSON input.
import { findPath, parseXml, textAt, XmlError, type XmlNode } from './xml.js';
import type { IngestIssue } from './types.js';

export interface UblInvoice {
  index: number;
  value: Record<string, unknown>;
}

const EMIRATE_NAMES: Record<string, string> = {
  'abu dhabi': 'AUH',
  dubai: 'DXB',
  sharjah: 'SHJ',
  ajman: 'AJM',
  'umm al quwain': 'UAQ',
  'ras al khaimah': 'RAK',
  fujairah: 'FUJ',
};

function emirateCode(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (/^[A-Za-z]{3}$/.test(trimmed) && Object.values(EMIRATE_NAMES).includes(trimmed.toUpperCase())) {
    return trimmed.toUpperCase();
  }
  return EMIRATE_NAMES[trimmed.toLowerCase()];
}

function endpoint(party: XmlNode): string | undefined {
  const node = findPath(party, ['EndpointID']);
  if (!node || !node.text.trim()) return undefined;
  const value = node.text.trim();
  const scheme = node.attrs.schemeID;
  return scheme && !value.includes(':') ? `${scheme}:${value}` : value;
}

function party(
  root: XmlNode,
  side: 'AccountingSupplierParty' | 'AccountingCustomerParty',
): Record<string, unknown> | undefined {
  const node = findPath(root, [side, 'Party']);
  if (!node) return undefined;
  const name = textAt(node, ['PartyName', 'Name']) ?? textAt(node, ['PartyLegalEntity', 'RegistrationName']);
  const out: Record<string, unknown> = { name: name ?? '' };

  const trn = textAt(node, ['PartyTaxScheme', 'CompanyID']);
  if (trn) out.trn = trn;
  const ep = endpoint(node);
  if (ep) out.endpointId = ep;
  const legalId = textAt(node, ['PartyLegalEntity', 'CompanyID']);
  if (legalId) out.legalId = legalId;

  const address = findPath(node, ['PostalAddress']);
  if (address) {
    const emirate = emirateCode(textAt(address, ['CountrySubentity']));
    if (emirate) out.emirate = emirate;
    const addr: Record<string, string> = {};
    const street = textAt(address, ['StreetName']);
    const city = textAt(address, ['CityName']);
    const zone = textAt(address, ['PostalZone']);
    const country = textAt(address, ['Country', 'IdentificationCode']);
    if (street) addr.street = street;
    if (city) addr.city = city;
    if (zone) addr.postalZone = zone;
    if (country) addr.countryCode = country;
    if (Object.keys(addr).length > 0) out.address = addr;
  }
  return out;
}

function invoiceType(root: XmlNode): 'invoice' | 'creditNote' {
  if (root.name === 'CreditNote') return 'creditNote';
  const code = textAt(root, ['InvoiceTypeCode']);
  return code === '381' || code === '383' ? 'creditNote' : 'invoice';
}

function line(node: XmlNode): Record<string, unknown> {
  const quantityNode = findPath(node, ['InvoicedQuantity']) ?? findPath(node, ['CreditedQuantity']);
  const item = findPath(node, ['Item']);
  const category = item ? findPath(item, ['ClassifiedTaxCategory']) : undefined;
  const out: Record<string, unknown> = {
    description: (item && (textAt(item, ['Description']) ?? textAt(item, ['Name']))) ?? '',
    quantity: quantityNode?.text.trim() ?? '',
    unitPrice: textAt(node, ['Price', 'PriceAmount']) ?? '',
    vatCategory: category ? (textAt(category, ['ID']) ?? '') : '',
    vatRate: category ? (textAt(category, ['Percent']) ?? '0') : '0',
  };
  const unit = quantityNode?.attrs.unitCode;
  if (unit) out.unitCode = unit;
  const commodity = item ? textAt(item, ['CommodityClassification', 'ItemClassificationCode']) : undefined;
  if (commodity) out.commodityCode = commodity;
  return out;
}

// Maps every Invoice / CreditNote in the file. A wrapper element with several invoices is accepted.
export function mapUbl(xml: string): { invoices: UblInvoice[]; errors: IngestIssue[] } {
  let root: XmlNode;
  try {
    root = parseXml(xml);
  } catch (err) {
    const message = err instanceof XmlError ? err.message : 'The file is not valid XML.';
    return { invoices: [], errors: [{ message, fix: 'Export the invoice again as UBL 2.1 XML.' }] };
  }

  // The document element is an Invoice / CreditNote, or a wrapper holding them (one level down is enough).
  const isInvoice = (node: XmlNode) => node.name === 'Invoice' || node.name === 'CreditNote';
  const invoiceNodes = root.children.flatMap((child) =>
    isInvoice(child) ? [child] : child.children.filter(isInvoice),
  );
  if (invoiceNodes.length === 0) {
    return { invoices: [], errors: [{ message: 'The XML holds no UBL Invoice or CreditNote.' }] };
  }

  const invoices = invoiceNodes.map((node, index) => {
    const lines = node.children
      .filter((child) => child.name === 'InvoiceLine' || child.name === 'CreditNoteLine')
      .map(line);
    const value: Record<string, unknown> = {
      docType: invoiceType(node),
      docNumber: textAt(node, ['ID']) ?? '',
      issueDate: textAt(node, ['IssueDate']) ?? '',
      currency: textAt(node, ['DocumentCurrencyCode']) ?? 'AED',
      seller: party(node, 'AccountingSupplierParty') ?? { name: '' },
      buyer: party(node, 'AccountingCustomerParty') ?? { name: '' },
      lines,
    };
    const issueTime = textAt(node, ['IssueTime']);
    if (issueTime) value.issueTime = issueTime;
    const dueDate = textAt(node, ['PaymentMeans', 'PaymentDueDate']) ?? textAt(node, ['DueDate']);
    if (dueDate) value.dueDate = dueDate;

    const paymentCode = textAt(node, ['PaymentMeans', 'PaymentMeansCode']);
    const iban = textAt(node, ['PaymentMeans', 'PayeeFinancialAccount', 'ID']);
    const terms = textAt(node, ['PaymentTerms', 'Note']);
    if (paymentCode || iban || terms) {
      value.paymentMeans = {
        ...(paymentCode ? { code: paymentCode } : {}),
        ...(iban ? { iban } : {}),
        ...(terms ? { terms } : {}),
      };
    }

    const ref = textAt(node, ['BillingReference', 'InvoiceDocumentReference', 'ID']);
    if (ref) {
      const refDate = textAt(node, ['BillingReference', 'InvoiceDocumentReference', 'IssueDate']);
      value.referencedInvoice = { docNumber: ref, ...(refDate ? { issueDate: refDate } : {}) };
    }
    return { index: index + 1, value };
  });

  return { invoices, errors: [] };
}
