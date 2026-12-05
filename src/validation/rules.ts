// Validation rules: common rules and UAE PINT AE rules. Each rule has a stable id, a field path, a severity
// (error blocks submission, warning does not) and, where safe, one suggested fix.
// Fixes never change amounts, VAT data or party identity (see README "Suggested fixes").
import { centsText, type NormalizedInvoice } from '../ingest/normalize.js';
import { CUSTOMIZATION_ID, PROFILE_ID } from '../drc/pintAe.js';

export interface RuleFix {
  id: string;
  label: string;
  patch: { path: string };
}

export interface RuleIssue {
  ruleId: string;
  severity: 'error' | 'warning';
  path: string;
  message: string;
  fix?: RuleFix;
}

export interface RuleContext {
  invoice: NormalizedInvoice;
  companyParticipantId?: string;
  now: Date;
  // The upload had the seller address or legal ID columns (old template): their missing values are errors.
  partyDetailsRequired?: boolean;
}

type Rule = (ctx: RuleContext) => RuleIssue[];

const TRN = /^\d{15}$/;
const ENDPOINT = /^0235:\d{10}$/;
const IBAN = /^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/;
// UNCL 4461 payment means codes accepted for PINT AE (a practical subset).
const PAYMENT_CODES = new Set(['10', '20', '30', '42', '48', '49', '58', '59', '97']);
const DAY_MS = 24 * 60 * 60 * 1000;

// Strip spaces and dashes from a TRN, but only offer the fix when exactly 15 digits remain.
function separatorFix(path: 'seller.trn' | 'buyer.trn', value: string | undefined): RuleFix | undefined {
  const digits = (value ?? '').replace(/[\s-]/g, '');
  return TRN.test(digits) && digits !== value
    ? { id: 'strip-separators', label: 'Remove spaces and dashes from the TRN', patch: { path } }
    : undefined;
}

const sellerTrn: Rule = ({ invoice }) => {
  const trn = invoice.seller.trn;
  if (trn !== undefined && TRN.test(trn)) return [];
  return [
    {
      ruleId: 'AE-TRN-SELLER',
      severity: 'error',
      path: 'seller.trn',
      message: 'Seller TRN must be exactly 15 digits.',
      fix: separatorFix('seller.trn', trn),
    },
  ];
};

const buyerTrn: Rule = ({ invoice }) => {
  const trn = invoice.buyer.trn;
  if (trn === undefined) {
    return [
      {
        ruleId: 'AE-TRN-BUYER-MISSING',
        severity: 'warning',
        path: 'buyer.trn',
        message: 'Buyer TRN is missing. Add it if the buyer is VAT-registered.',
      },
    ];
  }
  if (TRN.test(trn)) return [];
  return [
    {
      ruleId: 'AE-TRN-BUYER',
      severity: 'error',
      path: 'buyer.trn',
      message: 'Buyer TRN must be 15 digits when it is given.',
      fix: separatorFix('buyer.trn', trn),
    },
  ];
};

const sellerEndpoint: Rule = ({ invoice }) => {
  const endpoint = invoice.seller.endpointId;
  if (endpoint === undefined) {
    return [
      {
        ruleId: 'AE-ENDPOINT-SELLER',
        severity: 'error',
        path: 'seller.endpointId',
        message: 'Seller endpoint (0235:<TIN>) is missing.',
      },
    ];
  }
  if (ENDPOINT.test(endpoint)) return [];
  return [
    {
      ruleId: 'AE-ENDPOINT-SCHEME',
      severity: 'error',
      path: 'seller.endpointId',
      message: 'Seller endpoint must use the 0235 scheme: 0235:<10-digit TIN>.',
    },
  ];
};

const buyerEndpoint: Rule = ({ invoice }) => {
  const endpoint = invoice.buyer.endpointId;
  if (endpoint === undefined) {
    return [
      {
        ruleId: 'AE-ENDPOINT-BUYER-MISSING',
        severity: 'warning',
        path: 'buyer.endpointId',
        message: 'Buyer endpoint is missing; delivery to the buyer may not be possible.',
      },
    ];
  }
  if (ENDPOINT.test(endpoint)) return [];
  return [
    {
      ruleId: 'AE-ENDPOINT-SCHEME',
      severity: 'error',
      path: 'buyer.endpointId',
      message: 'Buyer endpoint must use the 0235 scheme: 0235:<10-digit TIN>.',
    },
  ];
};

const endpointMatchesCompany: Rule = ({ invoice, companyParticipantId }) => {
  const endpoint = invoice.seller.endpointId;
  if (!companyParticipantId || !endpoint || endpoint === companyParticipantId) return [];
  return [
    {
      ruleId: 'AE-ENDPOINT-COMPANY',
      severity: 'warning',
      path: 'seller.endpointId',
      message: "Seller endpoint differs from the company's Peppol participant ID.",
    },
  ];
};

const creditNoteReference: Rule = ({ invoice }) => {
  if (invoice.docType !== 'creditNote' || invoice.referencedInvoice) return [];
  return [
    {
      ruleId: 'AE-CREDIT-REFERENCE',
      severity: 'error',
      path: 'referencedInvoice.docNumber',
      message: 'A credit note must reference the original invoice number.',
    },
  ];
};

const currency: Rule = ({ invoice }) => {
  if (invoice.currency === 'AED') return [];
  return [
    {
      ruleId: 'AE-CURRENCY',
      severity: 'error',
      path: 'currency',
      message: 'Only AED invoices are supported in this version.',
    },
  ];
};

const paymentMeans: Rule = ({ invoice }) => {
  const issues: RuleIssue[] = [];
  const code = invoice.paymentMeans?.code;
  if (code === undefined) {
    issues.push({
      ruleId: 'AE-PAYMENT-MEANS-MISSING',
      severity: 'warning',
      path: 'paymentMeans.code',
      message: 'Payment means code is missing (PINT AE expects one).',
    });
  } else if (!PAYMENT_CODES.has(code)) {
    issues.push({
      ruleId: 'AE-PAYMENT-MEANS',
      severity: 'error',
      path: 'paymentMeans.code',
      message: 'Payment means code is not a supported UNCL 4461 code.',
    });
  }
  const iban = invoice.paymentMeans?.iban;
  if (iban !== undefined && !IBAN.test(iban)) {
    issues.push({
      ruleId: 'AE-IBAN',
      severity: 'warning',
      path: 'paymentMeans.iban',
      message: 'IBAN does not look valid (2 letters, 2 check digits, then the account).',
    });
  }
  return issues;
};

// Standard rate 5% for S; zero for Z and E. The VAT amount per line is always rate x net (computed).
const vatCategoryRate: Rule = ({ invoice }) => {
  const issues: RuleIssue[] = [];
  invoice.lines.forEach((line, index) => {
    const expected = line.vatCategory === 'S' ? 5 : 0;
    if (line.vatRate !== expected) {
      issues.push({
        ruleId: 'AE-VAT-CATEGORY-RATE',
        severity: 'error',
        path: `lines[${index}].vatRate`,
        message:
          line.vatCategory === 'S'
            ? 'Standard-rated (S) lines must use the 5% rate.'
            : `Category ${line.vatCategory} lines must use a 0% rate.`,
      });
    }
  });
  return issues;
};

const dateOrder: Rule = ({ invoice }) => {
  if (!invoice.dueDate || invoice.dueDate >= invoice.issueDate) return [];
  return [
    {
      ruleId: 'COMMON-DATE-ORDER',
      severity: 'error',
      path: 'dueDate',
      message: 'Due date is before the issue date.',
    },
  ];
};

const futureDate: Rule = ({ invoice, now }) => {
  if (invoice.issueDate.getTime() <= now.getTime() + DAY_MS) return [];
  return [
    {
      ruleId: 'COMMON-FUTURE-DATE',
      severity: 'error',
      path: 'issueDate',
      message: 'Issue date is in the future.',
    },
  ];
};

const sameParty: Rule = ({ invoice }) => {
  if (!invoice.seller.trn || invoice.seller.trn !== invoice.buyer.trn) return [];
  return [
    {
      ruleId: 'COMMON-SAME-PARTY',
      severity: 'error',
      path: 'buyer.trn',
      message: 'Seller and buyer have the same TRN.',
    },
  ];
};

const zeroPayable: Rule = ({ invoice }) => {
  if (invoice.docType !== 'invoice' || Number(invoice.totals.payable) > 0) return [];
  return [
    {
      ruleId: 'COMMON-ZERO-PAYABLE',
      severity: 'warning',
      path: 'totals.payable',
      message: 'The invoice total is zero or less. Check the amounts.',
    },
  ];
};

// Amounts are compared in whole cents. Declared values may differ from the calculated ones by one cent (rounding).
const cents = (value: string | number) => Math.round(Number(value) * 100);
const CENT_TOLERANCE = 1;

// The seller's address (street, city, country) and legal ID. Postal code is optional. An error when the upload
// had these columns (old template); otherwise only a warning, so the 25-column template keeps working.
const sellerDetails: Rule = ({ invoice, partyDetailsRequired }) => {
  const severity = partyDetailsRequired ? 'error' : 'warning';
  const issues: RuleIssue[] = [];
  const address = invoice.seller.address;
  const missing = [
    !address?.street ? 'street' : null,
    !address?.city ? 'city' : null,
    !address?.countryCode ? 'country' : null,
  ].filter((part): part is string => part !== null);
  if (missing.length > 0) {
    issues.push({
      ruleId: 'AE-SELLER-ADDRESS',
      severity,
      path: 'seller.address',
      message: `Seller address is missing: ${missing.join(', ')}.`,
    });
  }
  if (!invoice.seller.legalId) {
    issues.push({
      ruleId: 'AE-SELLER-LEGAL-ID',
      severity,
      path: 'seller.legalId',
      message: 'Seller legal ID is missing.',
    });
  }
  return issues;
};

// ISO 3166 alpha-2 codes, checked with the platform's region names (a code without a name is not a country).
const REGION_NAMES = new Intl.DisplayNames(['en'], { type: 'region' });
// ISO 3166 reserves these for users and they are not countries (ZZ is "Unknown Region" in the region names).
const RESERVED_CODES = /^(AA|Q[M-Z]|X[A-Z]|ZZ)$/;
export function isIsoCountry(code: string): boolean {
  if (!/^[A-Z]{2}$/.test(code) || RESERVED_CODES.test(code)) return false;
  const name = REGION_NAMES.of(code);
  return name !== undefined && name !== code;
}

const countryCodes: Rule = ({ invoice }) => {
  const issues: RuleIssue[] = [];
  for (const [side, party] of [
    ['Seller', invoice.seller],
    ['Buyer', invoice.buyer],
  ] as const) {
    const code = party.address?.countryCode;
    if (code !== undefined && !isIsoCountry(code)) {
      issues.push({
        ruleId: 'AE-COUNTRY-CODE',
        severity: 'error',
        path: `${side.toLowerCase()}.address.countryCode`,
        message: `${side} country code "${code}" is not a valid ISO country code.`,
      });
    }
  }
  return issues;
};

// Line VAT (declared in the file) must equal the line net x rate.
const lineVat: Rule = ({ invoice }) =>
  invoice.lines.flatMap((line, index) => {
    if (line.lineTaxAmount === undefined) return [];
    const expected = Math.round((cents(line.lineNet) * line.vatRate) / 100);
    if (Math.abs(cents(line.lineTaxAmount) - expected) <= CENT_TOLERANCE) return [];
    return [
      {
        ruleId: 'AE-LINE-VAT',
        severity: 'error' as const,
        path: `lines[${index}].lineTaxAmount`,
        message: `Line ${index + 1}: VAT ${line.lineTaxAmount} is not the line net x rate (${centsText(expected)}).`,
      },
    ];
  });

// The discount is taken off the line amount (quantity x unit price): it cannot be negative or larger than that.
const discount: Rule = ({ invoice }) =>
  invoice.lines.flatMap((line, index) => {
    if (line.discount === undefined) return [];
    if (cents(line.discount) < 0) {
      return [
        {
          ruleId: 'AE-DISCOUNT',
          severity: 'error' as const,
          path: `lines[${index}].discount`,
          message: `Line ${index + 1}: the discount cannot be negative.`,
        },
      ];
    }
    const amount = Math.round(line.quantity * cents(line.unitPrice));
    if (cents(line.discount) <= amount) return [];
    return [
      {
        ruleId: 'AE-DISCOUNT',
        severity: 'error' as const,
        path: `lines[${index}].discount`,
        message: `Line ${index + 1}: the discount is more than the line amount.`,
      },
    ];
  });

// Declared totals (declaredNet, declaredTax, declaredGross, declaredPayable) must match the calculated totals.
const declaredTotals: Rule = ({ invoice }) => {
  const declared = invoice.declaredTotals;
  if (!declared) return [];
  const checks = [
    {
      label: 'Declared net',
      declared: declared.net,
      calculated: invoice.totals.taxExclusive,
      path: 'declaredNet',
    },
    {
      label: 'Declared tax',
      declared: declared.tax,
      calculated: invoice.totals.vatTotal,
      path: 'declaredTax',
    },
    {
      label: 'Declared gross',
      declared: declared.gross,
      calculated: invoice.totals.taxInclusive,
      path: 'declaredGross',
    },
    {
      label: 'Declared payable',
      declared: declared.payable,
      calculated: invoice.totals.payable,
      path: 'declaredPayable',
    },
  ];
  return checks
    .filter((check) => Math.abs(cents(check.declared) - cents(check.calculated)) > CENT_TOLERANCE)
    .map((check) => ({
      ruleId: 'COMMON-TOTAL-MISMATCH',
      severity: 'error' as const,
      path: check.path,
      message: `${check.label} ${check.declared} does not match the calculated ${check.calculated}.`,
    }));
};

// A tax-currency amount needs its currency, and a currency needs its amount.
const taxCurrency: Rule = ({ invoice }) => {
  const hasCurrency = invoice.taxCurrency !== undefined;
  const hasAmount = invoice.taxAmountInTaxCurrency !== undefined;
  if (hasCurrency === hasAmount) return [];
  return [
    {
      ruleId: 'AE-TAX-CURRENCY',
      severity: 'error',
      path: hasCurrency ? 'taxAmountInTaxCurrency' : 'taxCurrency',
      message: hasCurrency
        ? 'The tax currency needs the tax amount in that currency.'
        : 'The tax amount in the tax currency needs the tax currency.',
    },
  ];
};

// The PINT AE identifiers written to the XML. Other values would not be the PINT AE profile.
const pintIdentifiers: Rule = ({ invoice }) => {
  const issues: RuleIssue[] = [];
  if (invoice.customizationId !== undefined && invoice.customizationId !== CUSTOMIZATION_ID) {
    issues.push({
      // Old app AE_CUSTOMIZATION_ID_OTHER: a warning; the document's value is used as sent.
      ruleId: 'AE-CUSTOMIZATION',
      severity: 'warning',
      path: 'customizationId',
      message: `CustomizationID (customizationId): found "${invoice.customizationId}"; the configured PINT AE value is "${CUSTOMIZATION_ID}". The document's value is used as sent.`,
    });
  }
  if (invoice.profileId !== undefined && invoice.profileId !== PROFILE_ID) {
    issues.push({
      ruleId: 'AE-PROFILE',
      severity: 'error',
      path: 'profileId',
      message: `Profile ID must be ${PROFILE_ID}.`,
    });
  }
  return issues;
};

// Order matters only for reading the list; every rule runs.
// Pre-send checks for the UBL writer (pintAe.ts). Conditions and messages follow the old app's AE pack.
// ibr-154: ProfileExecutionID is the transaction type, eight characters of 0 and 1 (default 00000000).
const profileExecution: Rule = ({ invoice }) =>
  !invoice.transactionType || /^[01]{8}$/.test(invoice.transactionType)
    ? []
    : [
        {
          ruleId: 'AE-IBR-154',
          severity: 'error' as const,
          path: 'transactionType',
          message: `Transaction type (ProfileExecutionID): found "${invoice.transactionType}"; expected 8 characters, each 0 or 1.`,
        },
      ];

// ibr-125: every line has an item name (written as cbc:Description and cbc:Name).
const itemName: Rule = ({ invoice }) =>
  invoice.lines.flatMap((line, index) =>
    line.description.trim()
      ? []
      : [
          {
            ruleId: 'AE-IBR-125',
            severity: 'error' as const,
            path: `lines[${index}].description`,
            message: `Line ${index + 1} item name (lines[${index}].description): found nothing; expected a description of the goods or service.`,
          },
        ],
  );

// ibr-126: every line has a unit price that is a number (written as the gross price, cbc:PriceAmount and cbc:BaseAmount).
const grossPrice: Rule = ({ invoice }) =>
  invoice.lines.flatMap((line, index) =>
    Number.isFinite(Number(String(line.unitPrice)))
      ? []
      : [
          {
            ruleId: 'AE-IBR-126',
            severity: 'error' as const,
            path: `lines[${index}].unitPrice`,
            message: `Line ${index + 1} unit price (lines[${index}].unitPrice): found "${String(line.unitPrice)}"; expected a number.`,
          },
        ],
  );

const RULES: Rule[] = [
  sellerTrn,
  buyerTrn,
  sellerEndpoint,
  buyerEndpoint,
  endpointMatchesCompany,
  creditNoteReference,
  currency,
  paymentMeans,
  vatCategoryRate,
  dateOrder,
  futureDate,
  sameParty,
  zeroPayable,
  sellerDetails,
  countryCodes,
  lineVat,
  discount,
  declaredTotals,
  taxCurrency,
  pintIdentifiers,
  profileExecution,
  itemName,
  grossPrice,
];

export function validateInvoice(ctx: RuleContext): RuleIssue[] {
  return RULES.flatMap((rule) => rule(ctx));
}

export function hasErrors(issues: RuleIssue[]): boolean {
  return issues.some((issue) => issue.severity === 'error');
}
