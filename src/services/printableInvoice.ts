// The printable invoice: one self-contained HTML page built on the server from the stored, validated document.
// Every value is HTML-escaped. The page has no script and loads nothing from outside (see the route's CSP header).
import { Document } from '../models/index.js';
import { scopeFilter, type AuthUser } from '../security/scope.js';
import { notFound, parseObjectId } from './permissions.js';

function escapeChar(char: string): string {
  switch (char) {
    case '&':
      return '&amp;';
    case '<':
      return '&lt;';
    case '>':
      return '&gt;';
    case '"':
      return '&quot;';
    default:
      return '&#39;';
  }
}

export function esc(value: unknown): string {
  if (value === null || value === undefined) return '';
  return String(value).replace(/[&<>"']/g, escapeChar);
}

// Decimal128 values print through toString() ("105.00").
const amount = (value: unknown): string => (value === null || value === undefined ? '' : String(value));
const day = (value: Date | null | undefined): string => (value ? value.toISOString().slice(0, 10) : '');

interface PrintableParty {
  name?: string;
  trn?: string;
  endpointId?: string;
  legalId?: string;
  address?: Record<string, string | undefined> | null;
}

export interface PrintableSource {
  edocId?: string | null;
  docType: string;
  docNumber: string;
  issueDate: Date;
  dueDate?: Date | null;
  currency: string;
  seller: PrintableParty;
  buyer: PrintableParty;
  lines: {
    lineNo: number;
    description: string;
    quantity: number;
    unitCode?: string | null;
    unitPrice: unknown;
    vatCategory: string;
    vatRate: number;
    lineNet: unknown;
  }[];
  totals?: {
    taxExclusive?: unknown;
    vatTotal?: unknown;
    taxInclusive?: unknown;
    payable?: unknown;
  } | null;
  paymentMeans?: { code?: string; iban?: string; bic?: string; terms?: string } | null;
}

const STYLE = `
  body { font-family: Arial, Helvetica, sans-serif; color: #111; margin: 32px; font-size: 13px; }
  h1 { font-size: 22px; margin: 0 0 4px; }
  .muted { color: #555; }
  .parties { display: flex; gap: 24px; margin: 20px 0; }
  .party { flex: 1; border: 1px solid #ccc; padding: 10px 12px; border-radius: 4px; }
  .party h2 { font-size: 12px; text-transform: uppercase; color: #555; margin: 0 0 6px; }
  table { width: 100%; border-collapse: collapse; margin-top: 12px; }
  th, td { border-bottom: 1px solid #ddd; padding: 6px 8px; text-align: left; vertical-align: top; }
  th { font-size: 11px; text-transform: uppercase; color: #555; }
  td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
  .totals { margin-top: 16px; margin-left: auto; width: 320px; }
  .totals div { display: flex; justify-content: space-between; padding: 4px 0; }
  .totals .grand { font-weight: bold; border-top: 1px solid #111; margin-top: 4px; padding-top: 6px; }
  .pay { margin-top: 20px; border-top: 1px solid #ccc; padding-top: 10px; }
  @media print { body { margin: 12mm; } .no-print { display: none; } }
`;

function partyBlock(title: string, party: PrintableParty): string {
  const address = party.address
    ? Object.values(party.address)
        .filter((line) => typeof line === 'string' && line.length > 0)
        .map((line) => `<div>${esc(line)}</div>`)
        .join('')
    : '';
  return `<div class="party"><h2>${esc(title)}</h2>
    <div><strong>${esc(party.name)}</strong></div>
    ${party.trn ? `<div>TRN ${esc(party.trn)}</div>` : ''}
    ${party.endpointId ? `<div>Endpoint ${esc(party.endpointId)}</div>` : ''}
    ${party.legalId ? `<div>Legal ID ${esc(party.legalId)}</div>` : ''}
    ${address}</div>`;
}

function lineRows(lines: PrintableSource['lines']): string {
  return lines
    .map(
      (line) => `<tr>
      <td>${esc(line.lineNo)}</td>
      <td>${esc(line.description)}</td>
      <td class="num">${esc(line.quantity)}</td>
      <td>${esc(line.unitCode)}</td>
      <td class="num">${esc(amount(line.unitPrice))}</td>
      <td>${esc(line.vatCategory)} ${esc(line.vatRate)}%</td>
      <td class="num">${esc(amount(line.lineNet))}</td>
    </tr>`,
    )
    .join('');
}

// The whole page for one stored document.
export function renderInvoiceHtml(doc: PrintableSource): string {
  const title = doc.docType === 'creditNote' ? 'Credit note' : 'Tax invoice';
  const totals = doc.totals ?? {};
  const pay = doc.paymentMeans;
  const paymentLines = pay
    ? [
        pay.code ? `Payment means ${esc(pay.code)}` : '',
        pay.iban ? `IBAN ${esc(pay.iban)}` : '',
        pay.bic ? `BIC ${esc(pay.bic)}` : '',
        pay.terms ? `Terms: ${esc(pay.terms)}` : '',
      ].filter(Boolean)
    : [];
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} ${esc(doc.docNumber)}</title>
<style>${STYLE}</style>
</head>
<body>
<header>
  <h1>${esc(title)}</h1>
  <div class="muted">No. ${esc(doc.docNumber)} · Issued ${esc(day(doc.issueDate))}${doc.dueDate ? ` · Due ${esc(day(doc.dueDate))}` : ''} · ${esc(doc.currency)}</div>
  ${doc.edocId ? `<div class="muted">eDocument ID ${esc(doc.edocId)} · Peppol PINT AE</div>` : ''}
</header>
<section class="parties">
  ${partyBlock('Seller', doc.seller)}
  ${partyBlock('Buyer', doc.buyer)}
</section>
<table>
  <thead><tr><th>No.</th><th>Description</th><th class="num">Qty</th><th>Unit</th><th class="num">Unit price</th><th>VAT</th><th class="num">Net</th></tr></thead>
  <tbody>${lineRows(doc.lines)}</tbody>
</table>
<div class="totals">
  <div><span>Net</span><span>${esc(amount(totals.taxExclusive))}</span></div>
  <div><span>VAT</span><span>${esc(amount(totals.vatTotal))}</span></div>
  <div><span>Total incl. VAT</span><span>${esc(amount(totals.taxInclusive))}</span></div>
  <div class="grand"><span>Payable</span><span>${esc(amount(totals.payable))} ${esc(doc.currency)}</span></div>
</div>
${paymentLines.length ? `<section class="pay">${paymentLines.map((line) => `<div>${line}</div>`).join('')}</section>` : ''}
</body>
</html>
`;
}

// The page for a document the actor may see. A document outside the actor's scope is 404.
export async function printableInvoice(
  actor: AuthUser,
  id: string,
  companyParam?: string,
): Promise<{ html: string; fileName: string }> {
  const doc = await Document.findOne({ _id: parseObjectId(id), ...scopeFilter(actor, companyParam) })
    .select('-payloadXml')
    .lean();
  if (!doc) throw notFound();
  return {
    html: renderInvoiceHtml(doc as unknown as PrintableSource),
    fileName: `${doc.docNumber}.html`.replace(/[^A-Za-z0-9._-]/g, '_'),
  };
}
