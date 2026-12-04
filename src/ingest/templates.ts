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
