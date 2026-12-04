// SOAP and SBDH helpers: the send envelope, and reading faults and rule messages from replies.
import { esc, findAll, findFirst, flatText, parseXml, childText, type XmlNode } from './xmlTree.js';

export interface RuleMessage {
  code: string;
  message: string;
}

// Rule IDs as DRC and the Peppol Schematron print them: bracketed ([ibr-143-ae], [ibr-tdd-58], [aligned-ibrp-…],
// [PEPPOL-…]) or bare PEPPOL-… codes.
const RULE_BRACKET = /\[((?:ibr|aligned-ibrp)[\w.-]{0,80}|PEPPOL-[\w.-]{1,80})\]/g;
const RULE_BARE = /(?<![\w[-])(PEPPOL-[A-Z0-9-]{1,80})(?![\w-])/g;
// The rule hits in text, in order: the code (bracketed or bare) and where it starts.
function ruleHits(flat: string): { code: string; index: number }[] {
  const hits: { code: string; index: number }[] = [];
  for (const m of flat.matchAll(RULE_BRACKET)) hits.push({ code: m[1] ?? '', index: m.index ?? 0 });
  for (const m of flat.matchAll(RULE_BARE)) hits.push({ code: m[1] ?? '', index: m.index ?? 0 });
  return hits.sort((a, b) => a.index - b.index);
}
const MAX_MESSAGE = 500;

// Each rule is its ID followed by its text, up to the next rule ID.
function rulesIn(flat: string): RuleMessage[] {
  const hits = ruleHits(flat);
  const seen = new Set<string>();
  const out: RuleMessage[] = [];
  hits.forEach((hit, i) => {
    const end = i + 1 < hits.length ? (hits[i + 1]?.index ?? flat.length) : flat.length;
    const message = flat.slice(hit.index, end).trim().slice(0, MAX_MESSAGE);
    const code = hit.code || 'DRC';
    const key = `${code}|${message}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push({ code, message });
    }
  });
  return out;
}

export interface SoapFault {
  faultCode: string;
  faultString: string;
  messages: RuleMessage[];
}

// The SOAP Fault in a reply, or null. Every rule in it is kept; with no rule IDs the fault string is the message.
export function soapFault(text: string): SoapFault | null {
  let root: XmlNode;
  try {
    root = parseXml(text);
  } catch {
    return null;
  }
  const fault = findFirst(root, 'Fault');
  if (!fault) return null;
  const faultCode = childText(fault, 'faultcode') ?? '';
  const faultString = childText(fault, 'faultstring') ?? '';
  let messages = rulesIn(flatText(fault));
  if (!messages.length) {
    messages = [
      {
        code: faultCode || 'SOAP_FAULT',
        message: (faultString || 'SAP DRC returned a SOAP fault').slice(0, MAX_MESSAGE),
      },
    ];
  }
  return { faultCode, faultString, messages };
}

// Rule messages in a parsed reply, read from every <Description> and <message> element (used for error documents).
export function ruleMessagesIn(root: XmlNode): RuleMessage[] {
  const texts = [...findAll(root, 'Description'), ...findAll(root, 'message')].map((n) => flatText(n));
  return rulesIn(texts.join(' | '));
}

export interface SbdhMeta {
  root: 'Invoice' | 'CreditNote';
  customizationId: string;
  sender: string; // 0235:<TIN> of the seller
  receiver: string; // 0235:<TIN> of the buyer
  instanceId: string;
  createdAt: string;
}

// Wraps a UBL Invoice or CreditNote in a Standard Business Document Header (SBDH), as Peppol Exchange expects.
export function wrapSbdh(ublXml: string, meta: SbdhMeta): string {
  const body = ublXml.replace(/^\s*<\?xml[^>]*\?>\s*/, '').trim();
  const ns = `urn:oasis:names:specification:ubl:schema:xsd:${meta.root}-2`;
  const identifier = (value: string) =>
    `<sh:Identifier Authority="iso6523-actorid-upis">${esc(value)}</sh:Identifier>`;
  return `<sh:StandardBusinessDocument xmlns:sh="http://www.unece.org/cefact/namespaces/StandardBusinessDocumentHeader">
<sh:StandardBusinessDocumentHeader>
<sh:HeaderVersion>1.0</sh:HeaderVersion>
<sh:Sender>${identifier(meta.sender)}</sh:Sender>
<sh:Receiver>${identifier(meta.receiver)}</sh:Receiver>
<sh:DocumentIdentification>
<sh:Standard>${esc(ns)}</sh:Standard>
<sh:TypeVersion>2.1</sh:TypeVersion>
<sh:InstanceIdentifier>${esc(meta.instanceId)}</sh:InstanceIdentifier>
<sh:Type>${meta.root}</sh:Type>
<sh:CreationDateAndTime>${esc(meta.createdAt)}</sh:CreationDateAndTime>
</sh:DocumentIdentification>
<sh:BusinessScope>
<sh:Scope><sh:Type>DOCUMENTID</sh:Type><sh:InstanceIdentifier>${esc(`${ns}::${meta.root}##${meta.customizationId}::2.1`)}</sh:InstanceIdentifier></sh:Scope>
<sh:Scope><sh:Type>PROCESSID</sh:Type><sh:InstanceIdentifier/></sh:Scope>
</sh:BusinessScope>
</sh:StandardBusinessDocumentHeader>
${body}
</sh:StandardBusinessDocument>`;
}

export function soapEnvelope(inner: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/"><soapenv:Header/><soapenv:Body>
${inner}
</soapenv:Body></soapenv:Envelope>`;
}
