import { CSV_OPTIONAL, CSV_REQUIRED } from './csv.js';

// Downloadable starting points for customers and ERP teams.
export const JSON_SAMPLE = {
  documents: [
    {
      docType: 'invoice',
      docNumber: 'INV-2026-0001',
      issueDate: '2026-12-01',
      currency: 'AED',
      seller: {
        name: 'Sample Seller LLC',
        trn: '100000000000001',
        endpointId: '0235:1000000001',
        emirate: 'DXB',
      },
      buyer: { name: 'Sample Buyer LLC', trn: '100000000000011', emirate: 'AUH' },
      lines: [
        { description: 'Consulting hours', quantity: 10, unitPrice: 150, vatCategory: 'S', vatRate: 5 },
        { description: 'Export service', quantity: 1, unitPrice: 500, vatCategory: 'Z', vatRate: 0 },
      ],
    },
  ],
};

// UBL 2.1 sample: the same invoice as JSON_SAMPLE, in the shape the XML importer (ubl.ts) reads.
export const XML_SAMPLE = `<?xml version="1.0" encoding="UTF-8"?>
<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2"
         xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2"
         xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2">
  <cbc:UBLVersionID>2.1</cbc:UBLVersionID>
  <cbc:ID>INV-2026-0003</cbc:ID>
  <cbc:IssueDate>2026-12-01</cbc:IssueDate>
  <cbc:InvoiceTypeCode>380</cbc:InvoiceTypeCode>
  <cbc:DocumentCurrencyCode>AED</cbc:DocumentCurrencyCode>
  <cac:AccountingSupplierParty>
    <cac:Party>
      <cbc:EndpointID schemeID="0235">1000000001</cbc:EndpointID>
      <cac:PartyName><cbc:Name>Sample Seller LLC</cbc:Name></cac:PartyName>
      <cac:PostalAddress>
        <cbc:CityName>Dubai</cbc:CityName>
        <cbc:CountrySubentity>DXB</cbc:CountrySubentity>
        <cac:Country><cbc:IdentificationCode>AE</cbc:IdentificationCode></cac:Country>
      </cac:PostalAddress>
      <cac:PartyTaxScheme>
        <cbc:CompanyID>100000000000001</cbc:CompanyID>
        <cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme>
      </cac:PartyTaxScheme>
    </cac:Party>
  </cac:AccountingSupplierParty>
  <cac:AccountingCustomerParty>
    <cac:Party>
      <cac:PartyName><cbc:Name>Sample Buyer LLC</cbc:Name></cac:PartyName>
      <cac:PostalAddress>
        <cbc:CityName>Abu Dhabi</cbc:CityName>
        <cbc:CountrySubentity>AUH</cbc:CountrySubentity>
        <cac:Country><cbc:IdentificationCode>AE</cbc:IdentificationCode></cac:Country>
      </cac:PostalAddress>
      <cac:PartyTaxScheme>
        <cbc:CompanyID>100000000000011</cbc:CompanyID>
        <cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme>
      </cac:PartyTaxScheme>
    </cac:Party>
  </cac:AccountingCustomerParty>
  <cac:InvoiceLine>
    <cbc:ID>1</cbc:ID>
    <cbc:InvoicedQuantity unitCode="HUR">10</cbc:InvoicedQuantity>
    <cbc:LineExtensionAmount currencyID="AED">1500.00</cbc:LineExtensionAmount>
    <cac:Item>
      <cbc:Name>Consulting hours</cbc:Name>
      <cac:ClassifiedTaxCategory>
        <cbc:ID>S</cbc:ID>
        <cbc:Percent>5</cbc:Percent>
        <cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme>
      </cac:ClassifiedTaxCategory>
    </cac:Item>
    <cac:Price><cbc:PriceAmount currencyID="AED">150.00</cbc:PriceAmount></cac:Price>
  </cac:InvoiceLine>
</Invoice>
`;

// The columns of the CSV and Excel templates, in order.
export function templateHeader(): string[] {
  return [...CSV_REQUIRED, ...CSV_OPTIONAL];
}

// One example line (an invoice with one line), the same in CSV and Excel.
export function templateExample(): string[] {
  const example = [
    'invoice',
    'INV-2026-0002',
    '2026-12-01',
    'Sample Seller LLC',
    '100000000000001',
    'Sample Buyer LLC',
    'Consulting hours',
    '10',
    '150',
    'S',
    '5',
  ];
  // Optional cells are left empty for the example line, except the seller endpoint.
  return [
    ...example,
    ...CSV_OPTIONAL.map((column) => (column === 'sellerEndpointId' ? '0235:1000000001' : '')),
  ];
}

export function csvTemplate(): string {
  return `${templateHeader().join(',')}\n${templateExample().join(',')}\n`;
}
