// Reading SAP DRC pushes: the anonymized real fixtures, the fault and rule messages, and refusal of a DOCTYPE.
import { describe, expect, it } from 'vitest';
import { parsePushEnvelope, documentReferenceIds } from '../../src/drc/push.js';
import { parseMls } from '../../src/drc/mls.js';
import { soapFault, ruleMessagesIn } from '../../src/drc/soap.js';
import { parseXml } from '../../src/drc/xmlTree.js';
import { buildPush, fixture, ftaAcceptedMls, TICKET } from '../helpers/drc.js';

describe('push kinds from the anonymized real fixtures', () => {
  it('a delivery receipt from the buyer access point (C3) is a delivery', () => {
    const push = parsePushEnvelope(fixture('anon-push-36-delivery-receipt.xml'));
    expect(push.action).toBe('SEND');
    expect(push.kind).toBe('delivery');
    expect(push.receiptFrom).toBe('C3');
    expect(push.documentName).toBe(TICKET);
    expect(push.documentId).toBe('DEMO-INV-0016');
  });

  it('a TDD receipt from the FTA (C5) is a tax data document sent', () => {
    const push = parsePushEnvelope(fixture('anon-push-37-tdd-receipt.xml'));
    expect(push.action).toBe('MAP_AND_SEND_TDD');
    expect(push.kind).toBe('tdd');
    expect(push.receiptFrom).toBe('C5');
  });

  it('the buyer access point MLS (AP) is a buyer message, not the FTA', () => {
    const push = parsePushEnvelope(fixture('anon-push-39-buyer-mls.xml'));
    expect(push.kind).toBe('mls');
    expect(push.sender).toBe('buyer');
    expect(documentReferenceIds(push.root)).toContain(TICKET);
    const mls = parseMls(push.root!);
    expect(mls.responseCode).toBe('AP');
    expect(mls.rules).toEqual([]);
  });

  it('the FTA MLS (RE) carries one message per rule with its [ibr-tdd-…] code', () => {
    const push = parsePushEnvelope(fixture('anon-push-38-fta-mls-rejected.xml'));
    expect(push.kind).toBe('mls');
    expect(push.sender).toBe('fta');
    const mls = parseMls(push.root!);
    expect(mls.responseCode).toBe('RE');
    expect(mls.summary).toBe('Validation failed with 2 issue(s)');
    expect(mls.rules.map((rule) => rule.code)).toEqual(['ibr-tdd-58', 'ibr-tdd-60']);
    expect(mls.rules[0]?.reasonCode).toBe('BV');
    expect(mls.rules[0]?.path).toContain('AccountingSupplierParty');
  });

  it('the older FTA MLS for the same document is also an FTA rejection', () => {
    const mls = parseMls(parsePushEnvelope(fixture('anon-push-35-fta-mls.xml')).root!);
    expect(mls.responseCode).toBe('RE');
    expect(mls.rules).toHaveLength(2);
  });

  it('an FTA acceptance (AP) is read as AP with no rules', () => {
    const push = parsePushEnvelope(buildFtaAp());
    expect(push.sender).toBe('fta');
    expect(parseMls(push.root!).responseCode).toBe('AP');
  });

  it('an incoming UBL invoice (CREATE / Invoice) is an incoming invoice', () => {
    const push = parsePushEnvelope(incomingPush());
    expect(push.kind).toBe('incomingInvoice');
  });

  it('an unknown action and content is kept as unknown (stored, no change made)', () => {
    const push = parsePushEnvelope(
      buildPush({
        action: 'SOMETHING',
        documentType: 'Other',
        documentId: 'X-1',
        documentName: 'X-1',
        content: '<Other/>',
      }),
    );
    expect(push.kind).toBe('unknown');
  });
});

describe('refusals and faults', () => {
  it('refuses a body that is not a DcpPushService message', () => {
    expect(() => parsePushEnvelope('<html><body/></html>')).toThrow(/DcpPushService/);
  });

  it('refuses a DOCTYPE (XXE-safe reader)', () => {
    const evil = `<!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]><soap:Envelope><DcpPushService>&e;</DcpPushService></soap:Envelope>`;
    expect(() => parsePushEnvelope(evil)).toThrow();
  });

  it('reads a SOAP fault and every rule in it', () => {
    const fault = soapFault(
      `<soap:Envelope><soap:Body><soap:Fault><faultstring>Validation failed</faultstring><detail><message>[ibr-143-ae] Seller missing.</message><message>[ibr-193-ae] UUID missing.</message></detail></soap:Fault></soap:Body></soap:Envelope>`,
    );
    expect(fault?.messages.map((m) => m.code)).toEqual(['ibr-143-ae', 'ibr-193-ae']);
  });

  it('no fault gives null', () => {
    expect(soapFault('<Received/>')).toBeNull();
  });

  it('error documents give their rule messages', () => {
    const root = parseXml('<errors><message>[ibr-27] Wrong amount.</message></errors>');
    expect(ruleMessagesIn(root).map((m) => m.code)).toEqual(['ibr-27']);
  });
});

// Built here, so the test does not depend on a fixture for every verdict.
function buildFtaAp(): string {
  const content = Buffer.from(ftaAcceptedMls('DEMO-INV-0016'), 'utf8').toString('base64');
  return `<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><ns0:DcpPushService xmlns:ns0="urn:sap-com:document:sap:soap:functions:mc-style"><Action>CREATE</Action><AltPartnerId>0235:1000000001</AltPartnerId><Country>AE</Country><Document><DocumentId>DEMO-INV-0016</DocumentId><DocumentType>MessageLevelResponse</DocumentType><DocumentName>DEMO-INV-0016</DocumentName><ContentType>application/xml</ContentType><Content>${content}</Content></Document><OrganizationId>0242:000773</OrganizationId><ReceiverId>0235:1000000001</ReceiverId></ns0:DcpPushService></soap:Body></soap:Envelope>`;
}

function incomingPush(): string {
  const invoice = `<?xml version="1.0" encoding="UTF-8"?>
<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2" xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2" xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2"><cbc:ID>SUP-1</cbc:ID></Invoice>`;
  const content = Buffer.from(invoice, 'utf8').toString('base64');
  return `<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><ns0:DcpPushService xmlns:ns0="urn:sap-com:document:sap:soap:functions:mc-style"><Action>CREATE</Action><AltPartnerId>0235:1000000001</AltPartnerId><Document><DocumentId>SUP-1</DocumentId><DocumentType>Invoice</DocumentType><DocumentName>SUP-1</DocumentName><Content>${content}</Content></Document></ns0:DcpPushService></soap:Body></soap:Envelope>`;
}
