// DRC test helpers: a sample invoice for the golden file, push and runtime builders, and a company with DRC settings.
// Test data is fictional. The push fixtures in tests/fixtures/drc are anonymized copies of real pushes.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import type { Types } from 'mongoose';
import { Company } from '../../src/models/index.js';
import { encryptValue, type KeyRing } from '../../src/security/crypto.js';
import type { DrcRuntime } from '../../src/drc/runtime.js';
import type { PintInvoice } from '../../src/drc/pintAe.js';

export const FIXTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/drc');
// Test fixtures only: the names are fixed in the tests.
// eslint-disable-next-line security/detect-non-literal-fs-filename
export const fixture = (name: string) => readFileSync(path.join(FIXTURES, name), 'utf8');

// The ticket the fixtures refer to (the SBDH instance ID of the submitted document).
export const TICKET = 'A1B2C3D4E5F60718293A4B5C6D7E8F90';
export const PUSH_TOKEN = 'test-push-token-that-is-long-enough-0123456789';
export const SEND_SYSTEM = 'EDOCAPP';

// A stored-document shape (Decimal128 values print through toString()).
const money = (value: string) => ({ toString: () => value });

export function sampleInvoice(overrides: Partial<PintInvoice> = {}): PintInvoice {
  return {
    docType: 'invoice',
    docNumber: 'INV-2026-0001',
    uuid: '8F3A0C1D2E4B4A6F9C7D1E2F3A4B5C6D',
    issueDate: new Date('2026-12-01T00:00:00Z'),
    issueTime: '10:30:00',
    dueDate: new Date('2026-12-31T00:00:00Z'),
    currency: 'AED',
    seller: {
      name: 'Seller LLC',
      trn: '100000000000001',
      endpointId: '0235:1000000001',
      legalId: '1234567',
      legalIdType: 'TL',
      emirate: 'DXB',
      address: { street: 'Sheikh Zayed Road', city: 'Dubai', postalZone: '00000', countryCode: 'AE' },
    },
    buyer: {
      name: 'Buyer LLC',
      trn: '100000000000011',
      endpointId: '0235:1000000011',
      emirate: 'AUH',
      address: { street: 'Corniche Road', city: 'Abu Dhabi', postalZone: '00000', countryCode: 'AE' },
    },
    paymentMeans: { code: '30', iban: 'AE070331234567890123456', terms: 'Net 30' },
    referencedInvoice: null,
    lines: [
      {
        lineNo: 1,
        description: 'Consulting hours',
        quantity: 10,
        unitCode: 'HUR',
        unitPrice: money('150.00'),
        vatCategory: 'S',
        vatRate: 5,
        commodityCode: null,
        lineNet: money('1500.00'),
      },
      {
        lineNo: 2,
        description: 'Export service',
        quantity: 1,
        unitCode: 'EA',
        unitPrice: money('500.00'),
        vatCategory: 'Z',
        vatRate: 0,
        commodityCode: null,
        lineNet: money('500.00'),
      },
      {
        lineNo: 3,
        description: 'Exempt item',
        quantity: 1,
        unitCode: 'EA',
        unitPrice: money('100.00'),
        vatCategory: 'E',
        vatRate: 0,
        commodityCode: '2208',
        lineNet: money('100.00'),
      },
    ],
    totals: {
      lineExtension: money('2100.00'),
      taxExclusive: money('2100.00'),
      vatTotal: money('75.00'),
      taxInclusive: money('2175.00'),
      payable: money('2175.00'),
      vatBreakdown: [
        { category: 'S', rate: 5, taxable: money('1500.00'), tax: money('75.00') },
        { category: 'Z', rate: 0, taxable: money('500.00'), tax: money('0.00') },
        { category: 'E', rate: 0, taxable: money('100.00'), tax: money('0.00') },
      ],
    },
    ...overrides,
  };
}

// The runtime the tests use: push token and systemid set, no fallback settings.
export function testDrcRuntime(overrides: Partial<DrcRuntime> = {}): DrcRuntime {
  return {
    pushToken: PUSH_TOKEN,
    pushSystemIds: [SEND_SYSTEM],
    pushUser: '',
    pushPassword: '',
    uuidMode: 'hash',
    submitPath: '/cxf/PeppolSendDocumentTest',
    fallback: {},
    ...overrides,
  };
}

// A DcpPushService SOAP message around one business document (base64 in Content, as SAP sends it).
export function buildPush(options: {
  action: string;
  documentType: string;
  documentId: string;
  documentName: string;
  content?: string;
  altPartnerId?: string;
}): string {
  const content = options.content ? Buffer.from(options.content, 'utf8').toString('base64') : '';
  return `<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><ns0:DcpPushService xmlns:ns0="urn:sap-com:document:sap:soap:functions:mc-style"><Action>${options.action}</Action><AltPartnerId>${options.altPartnerId ?? '0235:1000000001'}</AltPartnerId><Country>AE</Country><Document><DocumentId>${options.documentId}</DocumentId><DocumentType>${options.documentType}</DocumentType><DocumentName>${options.documentName}</DocumentName><ContentType>application/xml</ContentType><SchemaVersion>01</SchemaVersion><Content>${content}</Content><Attachments/><AdditionalInfo/><IsEncrypted>-</IsEncrypted></Document><OrganizationId>0235:1000000001</OrganizationId><Process>PEPPOLINVPUSH</Process><ReceiverId>0235:1000000001</ReceiverId><System>EDOCAPP</System><Version>2.0</Version></ns0:DcpPushService></soap:Body></soap:Envelope>`;
}

// A minimal AP (accepted) FTA verdict, written for the tests.
export function ftaAcceptedMls(docNumber: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<ApplicationResponse xmlns="urn:oasis:names:specification:ubl:schema:xsd:ApplicationResponse-2" xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2" xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2">
<cbc:ID>MLS-TEST-${docNumber}</cbc:ID>
<cac:SenderParty><cbc:EndpointID schemeID="0242">000773</cbc:EndpointID></cac:SenderParty>
<cac:DocumentResponse><cac:Response><cbc:ResponseCode>AP</cbc:ResponseCode><cbc:Description>Accepted by the FTA</cbc:Description></cac:Response>
<cac:DocumentReference><cbc:ID>TDD-TEST-0001</cbc:ID></cac:DocumentReference></cac:DocumentResponse>
</ApplicationResponse>`;
}

// Creates a company with the participant ID the fixtures use, and optionally its own DRC settings (encrypted).
export async function makeDrcCompany(options: {
  participant?: string;
  trn?: string;
  name?: string;
  keys?: KeyRing;
  drc?: { baseUrl: string; tokenUrl: string; clientId: string; clientSecret: string };
  suspended?: boolean;
}): Promise<{ _id: Types.ObjectId }> {
  const drc =
    options.drc && options.keys
      ? {
          baseUrl: options.drc.baseUrl,
          tokenUrl: options.drc.tokenUrl,
          clientId: encryptValue(options.drc.clientId, options.keys),
          clientSecret: encryptValue(options.drc.clientSecret, options.keys),
          autoSubmit: false,
        }
      : undefined;
  return Company.create({
    name: options.name ?? `DRC Company ${Math.random().toString(36).slice(2, 8)}`,
    trn: options.trn ?? '100000000000001',
    peppolParticipantId: options.participant ?? '0235:1000000001',
    status: 'active',
    suspendedAt: options.suspended ? new Date() : undefined,
    createdBy: null,
    drc,
  });
}
