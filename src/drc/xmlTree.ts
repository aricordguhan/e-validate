// Helpers over the XXE-safe XML tree from ingest/xml.ts (names are local names, prefixes removed).
import { parseXml, type XmlNode } from '../ingest/xml.js';

export { parseXml, type XmlNode };

export function child(node: XmlNode | undefined, name: string): XmlNode | undefined {
  return node?.children.find((item) => item.name === name);
}

export function childText(node: XmlNode | undefined, name: string): string | undefined {
  const text = child(node, name)?.text.trim();
  return text ? text : undefined;
}

// Every descendant (depth first) with this local name.
export function findAll(node: XmlNode, name: string, out: XmlNode[] = []): XmlNode[] {
  for (const item of node.children) {
    if (item.name === name) out.push(item);
    findAll(item, name, out);
  }
  return out;
}

export function findFirst(node: XmlNode, name: string): XmlNode | undefined {
  return findAll(node, name)[0];
}

// All text of a node and its descendants, in document order, one line.
export function flatText(node: XmlNode): string {
  const parts: string[] = [];
  const walk = (item: XmlNode) => {
    if (item.text) parts.push(item.text);
    item.children.forEach(walk);
  };
  walk(node);
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

export function esc(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}
