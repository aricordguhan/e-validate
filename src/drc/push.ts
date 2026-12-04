// Reads one SAP DRC push (DcpPushService SOAP). Everything is read through the XXE-safe parser.
import { parseXml, childText, child, findFirst, findAll, type XmlNode } from './xmlTree.js';

export type PushKind = 'delivery' | 'tdd' | 'mls' | 'incomingInvoice' | 'error' | 'unknown';

export interface ParsedPush {
  action: string;
  documentType: string;
  documentId: string;
  documentName: string;
  altPartnerId: string;
  receiverId: string;
  organizationId: string;
  contentType: string;
  // The business XML inside Content (base64 decoded), '' when absent.
  content: string;
  // Parsed business XML; null when there is none or it is not XML.
  root: XmlNode | null;
  kind: PushKind;
  // For MLS: which party sent it. For receipts: the hop from the AS4 receipt (C3 buyer access point, C5 FTA).
  sender: 'fta' | 'buyer' | null;
  receiptFrom: string | null;
}

const FTA_SENDER = /^000773/;

function senderEndpoint(root: XmlNode): string {
  return childText(findFirst(root, 'SenderParty'), 'EndpointID') ?? '';
}

function classify(
  action: string,
  documentType: string,
  root: XmlNode | null,
): Pick<ParsedPush, 'kind' | 'sender' | 'receiptFrom'> {
  if (/ERR/i.test(action)) return { kind: 'error', sender: null, receiptFrom: null };
  if (/^MessageLevelResponse$/i.test(documentType) || root?.name === 'ApplicationResponse') {
    const sender = FTA_SENDER.test(root ? senderEndpoint(root) : '') ? 'fta' : 'buyer';
    return { kind: 'mls', sender, receiptFrom: null };
  }
  const rootName = root?.name ?? '';
  if (
    /^CREATE$/i.test(action) &&
    (/^Invoice$/i.test(documentType) || rootName === 'Invoice' || rootName === 'CreditNote')
  ) {
    return { kind: 'incomingInvoice', sender: null, receiptFrom: null };
  }
  if (/^(SEND|MAP_AND_SEND_TDD)$/i.test(action)) {
    const receiptFrom = root ? findFirst(root, 'From')?.text.trim() || null : null;
    if (receiptFrom === 'C5') return { kind: 'tdd', sender: null, receiptFrom };
    if (receiptFrom === 'C3') return { kind: 'delivery', sender: null, receiptFrom };
    return { kind: /^SEND$/i.test(action) ? 'delivery' : 'tdd', sender: null, receiptFrom };
  }
  return { kind: 'unknown', sender: null, receiptFrom: null };
}

// Throws when the body is not a DcpPushService message (or contains a DOCTYPE, which the parser refuses).
export function parsePushEnvelope(body: string): ParsedPush {
  const envelope = parseXml(body);
  const service = findFirst(envelope, 'DcpPushService');
  if (!service) throw new Error('The body is not a DcpPushService message.');
  const doc = child(service, 'Document');
  const encoded = childText(doc, 'Content') ?? '';
  let content = '';
  if (encoded) {
    content = Buffer.from(encoded.replace(/\s+/g, ''), 'base64').toString('utf8');
  }
  let root: XmlNode | null = null;
  if (content.trim()) {
    try {
      root = parseXml(content);
    } catch {
      root = null;
    }
  }
  const action = childText(service, 'Action') ?? '';
  const documentType = childText(doc, 'DocumentType') ?? '';
  return {
    action,
    documentType,
    documentId: childText(doc, 'DocumentId') ?? '',
    documentName: childText(doc, 'DocumentName') ?? '',
    altPartnerId: childText(service, 'AltPartnerId') ?? '',
    receiverId: childText(service, 'ReceiverId') ?? '',
    organizationId: childText(service, 'OrganizationId') ?? '',
    contentType: childText(doc, 'ContentType') ?? '',
    content,
    root,
    ...classify(action, documentType, root),
  };
}

// Every <DocumentReference><ID> in the business document (used to match an MLS to a submission).
export function documentReferenceIds(root: XmlNode | null): string[] {
  if (!root) return [];
  return findAll(root, 'DocumentReference')
    .map((ref) => childText(ref, 'ID') ?? '')
    .filter(Boolean);
}
