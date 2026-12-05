// The rules the Country Rules page shows. Taken from the old app (validation.js COMMON_RULES and the AE pack in
// countries/AE.js), with each rule mapped to the old rule codes (AE_*) and to the rule IDs of this app (AE-*), so the
// page can switch between the two ID sets. Checks that only this app has are listed separately.
import { CUSTOMIZATION_ID, PROFILE_ID } from '../drc/pintAe.js';

export interface CatalogueRule {
  text: string;
  oldIds: string[];
  newIds: string[];
}

export interface CountryPack {
  code: string;
  name: string;
  scheme: string;
  authority: string;
  payloadFormat: string;
  currency: string;
  taxRates: number[];
  cancellation: string;
  rules: CatalogueRule[];
  // Checks of this app with no counterpart in the old app.
  newOnly: { id: string; text: string }[];
}

// Old app validation.js COMMON_RULES, word for word.
const COMMON_RULES: CatalogueRule[] = [
  { text: 'Country must have a compliance pack', oldIds: [], newIds: [] },
  {
    text: 'Document type INV, CRN or DBN; credit/debit notes reference the original invoice',
    oldIds: [],
    newIds: ['AE-CREDIT-REFERENCE'],
  },
  {
    text: 'Document number, issue date (not in the future) and 3-letter currency are required',
    oldIds: [],
    newIds: ['COMMON-FUTURE-DATE', 'AE-CURRENCY'],
  },
  { text: 'Seller name and tax ID are required', oldIds: [], newIds: ['AE-TRN-SELLER'] },
  {
    text: 'At least one line; quantity > 0, unit price >= 0, discount <= line amount',
    oldIds: [],
    newIds: ['AE-DISCOUNT', 'AE-IBR-126'],
  },
  { text: "Tax rate must be one of the country's rates", oldIds: [], newIds: ['AE-VAT-CATEGORY-RATE'] },
  {
    text: 'Totals sent by the ERP must match the recalculated totals (tolerance 0.01)',
    oldIds: [],
    newIds: ['COMMON-TOTAL-MISMATCH'],
  },
];

// Old app countries/AE.js pack, rules word for word (defaults are this app's PINT AE identifiers).
const AE_PACK: CountryPack = {
  code: 'AE',
  name: 'United Arab Emirates',
  scheme: 'Peppol PINT AE (5-corner, via ASP)',
  authority: 'Accredited Service Provider (ASP), reporting to the FTA',
  payloadFormat: 'xml',
  currency: 'AED',
  taxRates: [5, 0],
  cancellation: 'not allowed — use a credit note',
  rules: [
    {
      text: 'Invoice (UBL Invoice, type code 380) or credit note (UBL CreditNote, 381); credit notes reference the original invoice',
      oldIds: ['AE_DOC_TYPE', 'AE_TYPE_CODE'],
      newIds: ['AE-CREDIT-REFERENCE'],
    },
    {
      text: `CustomizationID and ProfileID present (defaults ${CUSTOMIZATION_ID} / ${PROFILE_ID}, can be applied as a fix)`,
      oldIds: ['AE_CUSTOMIZATION_ID', 'AE_CUSTOMIZATION_ID_OTHER', 'AE_PROFILE_ID'],
      newIds: ['AE-CUSTOMIZATION', 'AE-PROFILE'],
    },
    {
      text: 'Invoice number and a valid issue date (YYYY-MM-DD; day-first dates like 05.11.2026 can be converted as a fix)',
      oldIds: ['AE_INVOICE_NUMBER', 'AE_ISSUE_DATE'],
      newIds: ['COMMON-FUTURE-DATE', 'COMMON-DATE-ORDER'],
    },
    {
      text: 'Currency: 3-letter ISO code, normally AED; any other currency needs tax currency AED and the VAT total in AED',
      oldIds: ['AE_CURRENCY', 'AE_TAX_CURRENCY', 'AE_TAX_AMOUNT_AED'],
      newIds: ['AE-CURRENCY', 'AE-TAX-CURRENCY'],
    },
    {
      text: 'Seller legal name and TRN (exactly 15 digits) required',
      oldIds: ['AE_SELLER_NAME', 'AE_SELLER_TRN'],
      newIds: ['AE-TRN-SELLER'],
    },
    {
      text: 'Buyer legal name required; buyer TRN optional (warning) but must be 15 digits when given',
      oldIds: ['AE_BUYER_NAME', 'AE_BUYER_TRN_MISSING', 'AE_BUYER_TRN'],
      newIds: ['AE-TRN-BUYER-MISSING', 'AE-TRN-BUYER'],
    },
    {
      text: 'Each line: quantity, item name, net amount and VAT category S (5%), Z (0%) or E (exempt)',
      oldIds: [
        'AE_NO_LINES',
        'AE_LINE_QTY',
        'AE_LINE_NAME',
        'AE_LINE_NET',
        'AE_LINE_VAT_CATEGORY',
        'AE_VAT_CATEGORY',
      ],
      newIds: ['AE-IBR-125', 'AE-IBR-126', 'AE-VAT-CATEGORY-RATE'],
    },
    {
      text: 'Line VAT = category rate × net; sum of lines = net total; net + VAT = gross; VAT total and payable present (tolerance 0.01)',
      oldIds: [
        'AE_VAT_RATE',
        'AE_LINE_VAT',
        'AE_NET_TOTAL',
        'AE_VAT_TOTAL',
        'AE_GROSS_TOTAL',
        'AE_VAT_TOTAL_MISSING',
        'AE_PAYABLE_MISSING',
        'AE_PAYABLE',
      ],
      newIds: ['AE-LINE-VAT', 'AE-VAT-CATEGORY-RATE', 'COMMON-TOTAL-MISMATCH'],
    },
    { text: 'No cancellation: corrections are made with a credit note', oldIds: [], newIds: [] },
  ],
  newOnly: [
    { id: 'AE-ENDPOINT-SELLER', text: 'Seller endpoint ID present, as 0235:<10-digit TIN>' },
    {
      id: 'AE-ENDPOINT-BUYER-MISSING',
      text: 'Buyer endpoint ID present (warning: delivery to the buyer may not be possible without it)',
    },
    { id: 'AE-ENDPOINT-SCHEME', text: 'Endpoint IDs use the scheme 0235' },
    {
      id: 'AE-ENDPOINT-COMPANY',
      text: "Seller endpoint ID matches the company's Peppol participant ID (warning)",
    },
    { id: 'AE-PAYMENT-MEANS-MISSING', text: 'Payment means code present (warning; PINT AE expects one)' },
    { id: 'AE-PAYMENT-MEANS', text: 'Payment means code is one of the allowed codes' },
    { id: 'AE-IBAN', text: 'IBAN, when given, is well formed' },
    { id: 'AE-COUNTRY-CODE', text: 'Country codes are ISO 3166 codes' },
    {
      id: 'AE-SELLER-ADDRESS',
      text: 'Seller address present (an error when the upload has the address columns, otherwise a warning)',
    },
    {
      id: 'AE-SELLER-LEGAL-ID',
      text: 'Seller legal ID present (an error when the upload has the legal ID columns, otherwise a warning)',
    },
    { id: 'AE-IBR-154', text: 'Transaction type (ProfileExecutionID): 8 characters of 0 and 1' },
    { id: 'COMMON-DATE-ORDER', text: 'Due date not before the issue date' },
    { id: 'COMMON-SAME-PARTY', text: 'Seller and buyer do not have the same TRN' },
    { id: 'COMMON-ZERO-PAYABLE', text: 'Invoice total of zero or less (warning)' },
  ],
};

export function rulesCatalogue(): { common: CatalogueRule[]; packs: CountryPack[] } {
  return { common: COMMON_RULES, packs: [AE_PACK] };
}
