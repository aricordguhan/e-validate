// Message Level Response (UBL ApplicationResponse) from the FTA (sender 000773) or a buyer's access point.
import { child, childText, findAll, findFirst, type XmlNode } from './xmlTree.js';

export interface MlsRule {
  code: string | null;
  reasonCode: string | null;
  path: string | null;
  text: string;
}

export interface ParsedMls {
  sender: string;
  responseCode: string; // AP, AB or RE
  summary: string | null;
  reference: string | null;
  rules: MlsRule[];
}

const bracketCode = (text: string): string | null => /^\[([^\]]+)\]/.exec(text)?.[1] ?? null;

export function parseMls(root: XmlNode): ParsedMls {
  const sender = childText(findFirst(root, 'SenderParty'), 'EndpointID') ?? '';
  const docResponse = findFirst(root, 'DocumentResponse');
  const response = child(docResponse, 'Response');
  const responseCode = childText(response, 'ResponseCode') ?? '';
  const summary = childText(response, 'Description') ?? null;
  const reference = childText(child(docResponse, 'DocumentReference'), 'ID') ?? null;
  const rules: MlsRule[] = findAll(docResponse ?? root, 'LineResponse')
    .map((line) => {
      const lineResponse = child(line, 'Response');
      const text = (childText(lineResponse, 'Description') ?? '').replace(/\s+/g, ' ').trim();
      const reasonCode = childText(findFirst(line, 'Status'), 'StatusReasonCode') ?? null;
      return {
        code: bracketCode(text) ?? reasonCode,
        reasonCode,
        path: childText(findFirst(line, 'LineReference'), 'LineID') ?? null,
        text,
      };
    })
    .filter((rule) => rule.text);
  return { sender, responseCode, summary, reference, rules };
}
