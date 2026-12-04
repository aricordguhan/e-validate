/* eslint-disable security/detect-object-injection -- attribute names come from the XML source and are only stored as plain record keys, never used as code */
// A small XML reader for UBL invoices. XXE-safe by construction:
// - any DOCTYPE or ENTITY declaration is refused before parsing,
// - the only entities decoded are the five predefined ones and numeric character references,
// - nothing is fetched from the network or the file system.
// Limits protect against deeply nested or huge documents.

export interface XmlNode {
  name: string; // local name (namespace prefix removed)
  attrs: Record<string, string>;
  children: XmlNode[];
  text: string;
}

export class XmlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'XmlError';
  }
}

const MAX_DEPTH = 64;
const MAX_NODES = 100_000;
const PREDEFINED: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

export function decodeText(raw: string): string {
  return raw.replace(/&([^;\s&]{1,12});/g, (_match, entity: string) => {
    if (entity in PREDEFINED) return PREDEFINED[entity] ?? '';
    if (/^#\d{1,7}$/.test(entity)) return codePoint(Number(entity.slice(1)));
    if (/^#x[0-9a-fA-F]{1,6}$/.test(entity)) return codePoint(parseInt(entity.slice(2), 16));
    throw new XmlError('Entity references other than the standard ones are not allowed.');
  });
}

function codePoint(value: number): string {
  if (!Number.isInteger(value) || value < 0 || value > 0x10ffff || (value >= 0xd800 && value <= 0xdfff)) {
    throw new XmlError('Invalid character reference.');
  }
  return String.fromCodePoint(value);
}

function localName(qname: string): string {
  const index = qname.indexOf(':');
  return index === -1 ? qname : qname.slice(index + 1);
}

export function parseXml(input: string): XmlNode {
  if (/<!\s*(DOCTYPE|ENTITY)/i.test(input)) {
    throw new XmlError('DOCTYPE and ENTITY declarations are not allowed in invoice files.');
  }

  const root: XmlNode = { name: '#document', attrs: {}, children: [], text: '' };
  const stack: XmlNode[] = [root];
  let nodes = 0;
  let pos = 0;

  while (pos < input.length) {
    const lt = input.indexOf('<', pos);
    if (lt === -1) {
      appendText(stack, input.slice(pos));
      break;
    }
    if (lt > pos) appendText(stack, input.slice(pos, lt));
    pos = lt;

    if (input.startsWith('<!--', pos)) {
      const end = input.indexOf('-->', pos + 4);
      if (end === -1) throw new XmlError('Unterminated comment.');
      pos = end + 3;
    } else if (input.startsWith('<![CDATA[', pos)) {
      const end = input.indexOf(']]>', pos + 9);
      if (end === -1) throw new XmlError('Unterminated CDATA section.');
      stack[stack.length - 1]!.text += input.slice(pos + 9, end);
      pos = end + 3;
    } else if (input.startsWith('<?', pos)) {
      const end = input.indexOf('?>', pos + 2);
      if (end === -1) throw new XmlError('Unterminated processing instruction.');
      pos = end + 2;
    } else if (input.startsWith('</', pos)) {
      const end = input.indexOf('>', pos);
      if (end === -1) throw new XmlError('Unterminated closing tag.');
      const name = localName(input.slice(pos + 2, end).trim());
      const open = stack.pop();
      if (!open || stack.length === 0 || open.name !== name) throw new XmlError('Mismatched closing tag.');
      pos = end + 1;
    } else {
      const end = findTagEnd(input, pos);
      const body = input.slice(pos + 1, end);
      const selfClosing = body.endsWith('/');
      const { name, attrs } = parseTag(selfClosing ? body.slice(0, -1) : body);
      nodes += 1;
      if (nodes > MAX_NODES) throw new XmlError('The invoice file has too many elements.');
      const node: XmlNode = { name, attrs, children: [], text: '' };
      stack[stack.length - 1]!.children.push(node);
      if (!selfClosing) {
        if (stack.length >= MAX_DEPTH) throw new XmlError('The invoice file is nested too deeply.');
        stack.push(node);
      }
      pos = end + 1;
    }
  }

  if (stack.length !== 1) throw new XmlError('An element is not closed.');
  if (root.children.length === 0) throw new XmlError('The file contains no XML element.');
  return root;
}

function appendText(stack: XmlNode[], raw: string): void {
  if (raw.trim() === '') return;
  stack[stack.length - 1]!.text += decodeText(raw);
}

// Finds the '>' that closes a start tag, skipping quoted attribute values.
function findTagEnd(input: string, start: number): number {
  let quote: string | null = null;
  for (let i = start + 1; i < input.length; i += 1) {
    const ch = input[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i;
    }
  }
  throw new XmlError('Unterminated tag.');
}

function parseTag(body: string): { name: string; attrs: Record<string, string> } {
  const match = /^\s*([^\s/>]+)([\s\S]*)$/.exec(body);
  if (!match) throw new XmlError('Malformed tag.');
  const attrs: Record<string, string> = {};
  const attrPattern = /([^\s=]+)\s*=\s*("([^"]*)"|'([^']*)')/g;
  let found: RegExpExecArray | null;
  while ((found = attrPattern.exec(match[2] ?? '')) !== null) {
    const value = found[3] ?? found[4] ?? '';
    attrs[localName(found[1] ?? '')] = decodeText(value);
  }
  return { name: localName(match[1] ?? ''), attrs };
}

// First descendant matching the path of local names, e.g. ['Party', 'PartyName', 'Name'].
export function findPath(node: XmlNode, path: string[]): XmlNode | undefined {
  let current: XmlNode | undefined = node;
  for (const name of path) {
    current = current.children.find((child) => child.name === name);
    if (!current) return undefined;
  }
  return current;
}

export function allAt(node: XmlNode, path: string[]): XmlNode[] {
  let current: XmlNode[] = [node];
  for (const name of path) {
    current = current.flatMap((item) => item.children.filter((child) => child.name === name));
  }
  return current;
}

export function textAt(node: XmlNode, path: string[]): string | undefined {
  const found = findPath(node, path);
  const text = found?.text.trim();
  return text ? text : undefined;
}
