/**
 * THE FIELDS OF THE NESTED OBJECTS A VERB TAKES: import rows, wage and cash lines, update patches.
 *
 * The input boundary (`./input-boundary.ts`) names an unknown field inside a line only where the schema says which
 * fields a line has. An object declared as a bare `{ type: 'object' }` is OPEN: whatever a caller misspells in it
 * falls away in silence, a price or an account included. So every nested object that carries money, a record or a
 * patch of one declares its fields, here when more than one verb or a longer list needs them, else at its verb.
 *
 * What stays open is a true map, whose keys are the caller's own: setting and custom-field values, saved-view
 * filters, texts per language, column mappings, amounts keyed by a leg, asset or item id, thresholds, and a
 * document of another format with its own validation (a settlement file, a configuration package, a chart).
 * `test/api/schema-survey.test.mjs` holds the list of open objects, each with its reason.
 *
 * A leaf: plain schema fragments, and the account reference the boundary resolves.
 */

import { ACCOUNT_REF, LINE_READ_FIELDS, OLD_NAME_KEYWORD, READ_BACK, STORED_AS_KEYWORD, type StoredAs } from './input-boundary.js';
import { CAPTURE_MONEY_SHAPE } from '../core/purchase/captureEnums.js';

const STR = { type: 'string' } as const;
const INT = { type: 'integer' } as const;
const NUM = { type: 'number' } as const;
const BOOL = { type: 'boolean' } as const;
const BOOL_N = { type: ['boolean', 'null'] } as const;
const OPEN = { type: 'object' } as const;
/** A field a patch may clear with null. */
const STR_N = { type: ['string', 'null'] } as const;
const INT_N = { type: ['integer', 'null'] } as const;
const NUM_N = { type: ['number', 'null'] } as const;

const obj = <P extends Record<string, unknown>>(properties: P) => ({ type: 'object', properties }) as const;
const list = <I>(items: I) => ({ type: 'array', items }) as const;
const STRS = list(STR);

/** A field the verb refuses by name with its own reason: declared, so the caller reads that reason. */
const refused = (why: string) => ({ type: ['string', 'number', 'boolean', 'null'], description: `Not accepted here: ${why}.` }) as const;

// --- one name per thing ------------------------------------------------------------------------------------

/**
 * A line's price is `unitPriceMinor` and its quantity `quantityMilli` on a quote, an order and an invoice. The verbs
 * below store them under older names; both are declared, the boundary translates the common one, and `agrees` says how
 * the older ones relate to it, so two that disagree refuse. A quantity is where a slip costs a factor 1000: `per` is
 * read off the engine of each verb, never guessed from the name.
 */
const common = <S extends object>(spec: S, storedAs: StoredAs, description: string) => ({ ...spec, description, [STORED_AS_KEYWORD]: storedAs }) as const;
const older = <S extends object>(spec: S, use: string, description: string) => ({ ...spec, description, [OLD_NAME_KEYWORD]: use }) as const;

const THOUSANDTHS = 'the quantity in thousandths: 1 is 1000, 2.5 is 2500';

const PRICE_IN_MINOR = 'the unit price in minor units of the order currency: 490.00 is 49000. With priceUnit, for that many pieces (100: the price of 100)';

/** A purchase line: whole or decimal `qty`, `qtyMilli` in thousandths, the price in Rappen or in micro units. */
export const PURCHASE_LINE_AMOUNTS = {
  quantityMilli: common(INT, { field: 'qtyMilli', per: 1, agrees: { qtyMilli: 1, qty: 1000 } }, THOUSANDTHS),
  qtyMilli: older(INT, 'quantityMilli', THOUSANDTHS),
  qty: older(NUM, 'quantityMilli', 'the quantity in units: 2.5 is 2.5'),
  unitPriceMinor: common(INT, { field: 'unitPriceRappen', per: 1, agrees: { unitPriceRappen: 1, unitPriceMicro: 1 / 10000 }, finer: { field: 'unitPriceMicro', per: 'priceUnit' } }, PRICE_IN_MINOR),
  unitPriceRappen: older(INT, 'unitPriceMinor', PRICE_IN_MINOR),
  unitPriceMicro: { ...INT, description: 'the unit price in micro units, for a price finer than a Rappen: 1 Rappen is 10000. With priceUnit, for that many pieces' },
} as const;

/** A requisition line counts in thousandths. */
export const MILLI_QUANTITY = {
  quantityMilli: common(INT, { field: 'qtyMilli', per: 1, agrees: { qtyMilli: 1 } }, THOUSANDTHS),
  qtyMilli: older(INT, 'quantityMilli', THOUSANDTHS),
} as const;

/** A delivery-note line: its `qty` has always been thousandths, whatever the name says. */
export const DELIVERY_QUANTITY = {
  quantityMilli: common(INT, { field: 'qty', per: 1, agrees: { qty: 1 } }, THOUSANDTHS),
  qty: older(INT, 'quantityMilli', 'the quantity in THOUSANDTHS: 1 is 1000'),
} as const;

/** A receipt or return line counts whole units. */
export const WHOLE_QUANTITY = {
  quantityMilli: common(INT, { field: 'qty', per: 1000, agrees: { qty: 1000 } }, `${THOUSANDTHS}; whole units only here`),
  qty: older(INT, 'quantityMilli', 'the quantity in whole units: 3 is 3'),
} as const;

/** A bill, till or expense line counts units with decimals. */
export const UNIT_QUANTITY = {
  quantityMilli: common(INT, { field: 'quantity', per: 1000, agrees: { quantity: 1000 } }, THOUSANDTHS),
  quantity: older(NUM_N, 'quantityMilli', 'the quantity in units: 2.5 is 2.5'),
} as const;

/** The creditor's address on the QR-bill, under the names a contact's address has. */
export const CREDITOR_ADDRESS_NAMES = {
  houseNo: common(STR, { field: 'buildingNo', per: 1, agrees: { buildingNo: 1 } }, 'the house number'),
  city: common(STR, { field: 'town', per: 1, agrees: { town: 1 } }, 'the town'),
  buildingNo: older(STR, 'houseNo', 'the house number'),
  town: older(STR, 'city', 'the town'),
} as const;

// --- sales documents ---------------------------------------------------------------------------------------

/** D04.3a: a discount on one sales line, as every verb that takes one accepts it and every read answers it. */
export const LINE_DISCOUNT = {
  type: ['object', 'null'],
  description:
    'A discount on this line, taken off quantity x price: { percentBp } in basis points (10 % is 1000) or { amountMinor } in Rappen for the whole line, exactly one of them. Left out, a line sent with its id keeps the discount it has; null takes it away; another item on the line drops it with the price. An amount stays the same when the quantity changes, or grows with it (grows; left out: the setting documents.discount_on_quantity, read when the amount is typed). Answers carry it back with discountMinor, what comes off now. More than the line costs is refused discount_above_line.',
  properties: {
    percentBp: { type: ['integer', 'null'], description: '1 to 10000' },
    amountMinor: { type: ['integer', 'null'], description: 'above 0, at most what the line costs' },
    grows: { type: ['boolean', 'null'], description: 'an amount only: true grows and shrinks with the quantity, false stays' },
    quantityMilli: { type: ['integer', 'null'], description: 'an amount that grows only: the quantity it was typed for, as a read answers it; left out, the quantity of the line' },
  },
} as const;

/**
 * What a document line carries back from the last read: the unit stamp, the values its item filled and the price
 * row it came from. The Studio sends them with every save, so the line keeps its stamp. Beside them everything else
 * a read answers on a line (`LINE_READ_FIELDS`, the one list US-A10.31 judges by); spread before a verb's own fields.
 */
export const LINE_STAMPS = {
  ...Object.fromEntries(LINE_READ_FIELDS.map((name) => [name, READ_BACK])),
  unitNum: INT,
  unitDen: INT,
  filledPriceMinor: INT_N,
  filledTaxCode: STR_N,
  filledAccountId: STR_N,
  priceRowId: STR_N,
  creditedLinePosition: INT_N,
} as const;

/**
 * What `po_get` and the requisition reads answer on a line beside the fields their write verbs take. The write replaces
 * the lines and computes these itself, so a line read, changed and sent back whole is taken.
 */
const readBack = (...names: string[]): Record<string, typeof READ_BACK> => Object.fromEntries(names.map((name) => [name, READ_BACK]));
export const PO_LINE_READ_BACK = readBack(
  'id', 'itemName', 'unitPriceBaseRappen', 'lineTotalRappen', 'lineTotalBaseRappen', 'priceSource', 'priceStatedBy', 'receivedQty', 'billedQty', 'openQty', 'sort', 'soLineId', 'blockWarning', 'expenseAccountId', 'locationName', 'agreedLocationId', 'agreedLocationName', 'agreedPlaceDiffers',
);
/** The place of an order line. */
export const PO_LINE_PLACE = { type: ['string', 'null'], description: 'the place this line is delivered to; null: where the order goes. Left out on an edit, the line loses its place' } as const;
/** Whose word a purchase price is (`core/purchase/priceStatement.ts`). No read answers it under this name. */
export const PRICE_STATEMENT = {
  ...obj({
    by: { ...STR, description: 'person: somebody says this is this supplier\'s price. paper: a paper of the supplier says it. nobody: takes an earlier word on this price back' },
    who: { ...STR, description: 'whose word it is, 2 to 200 characters. An agent, a token or a plugin must name it with by person, and the currency of the order with every mark' },
    ref: { ...STR, description: 'the number of the paper, required with by paper' },
    on: { ...STR, description: 'YYYY-MM-DD, never in the future: the day it was said, or the date of the paper' },
  }),
  description: 'Only when somebody or a paper of the supplier really named this price: never for a price TILL proposed, filled or converted, and never because it looks right',
} as const;
const REQUISITION_LINE_READ_BACK = readBack('lineNo', 'estimatedTotalRappen', 'convertedQtyMilli', 'openQtyMilli', 'price', 'order', 'uomFactor');

/** The per-line override of an item's sale or purchase block, with its reason. */
export const LINE_BLOCK_OVERRIDE = { overrideBlock: BOOL, overrideReason: STR } as const;

/** The stamp of a recurring template line, and the pinned price D00 G1 names. */
export const TEMPLATE_LINE_STAMPS = {
  id: STR_N,
  unitNum: INT,
  unitDen: INT,
  pricePinned: BOOL,
  supplyDate: { type: 'string', description: 'Ignored: each generated invoice states its own Leistungsdatum.' },
} as const;

/** `update_recurring_schedule` patch, over the verb's own line shape. */
export const recurringPatch = (lines: unknown) =>
  obj({
    name: STR_N, contactId: STR, lines, currency: STR_N, notes: STR_N, customerReference: STR_N, dueDays: INT_N, dueDaysRule: PAYMENT_TERMS_RULE, interval: STR, customDays: INT_N, anchorDate: STR,
    endDate: STR_N, maxOccurrences: INT_N, autoIssue: BOOL, autoSend: BOOL, billingTiming: STR, intervalCount: INT_N, monthlyRule: STR_N, indexation: STR,
    indexDate: STR_N, indexPercentBp: INT_N, indexBothWays: BOOL, noticeDays: INT_N, minimumTermEnd: STR_N, renewalMonths: INT_N, prebillPeriods: INT_N,
  });

// --- contacts and items ------------------------------------------------------------------------------------

const POSTAL_ADDRESS = obj({ street: STR_N, houseNo: STR_N, zip: STR_N, city: STR_N, country: STR_N });

/** A00 §12: how the days of a Zahlungsfrist are counted, on every verb that takes the days. */
export const PAYMENT_TERMS_RULE = {
  type: ['string', 'null'],
  description:
    'How the days are counted: days (default, the document date plus N days), month_end_days (the end of the document\'s month plus N days; 0 days is the end of that month) or days_month_end (the document date plus N days, then the end of that month). Needs days beside it. Answers name it only when it is not days.',
} as const;

/** C00 US-C00.40: what a template for new customers may hold (`CONTACT_TEMPLATE_FIELDS`, contactTemplates.ts). */
export const CONTACT_TEMPLATE_VALUES = {
  type: 'object',
  properties: {
    kind: STR_N, defaultCurrency: STR_N, paymentTermsDays: INT_N, paymentTermsRule: PAYMENT_TERMS_RULE, lang: STR_N,
    roles: { type: 'array', items: STR }, segments: { type: 'array', items: STR }, ledgerGroundingEnabled: BOOL,
  },
} as const;

/** What `update_contact` patches beside the fields `create_contact` shares with it. */
export const CONTACT_PATCH_EXTRA = {
  paymentTermsDays: INT_N,
  kind: STR,
  companyContactId: STR_N,
  roles: STRS,
  segments: STRS,
  lang: STR_N,
  ledgerGroundingEnabled: BOOL,
  requiresReference: BOOL_N,
} as const;

/** `expected` of `update_contact`, open for the reason given at `ITEM_EXPECTED`. */
export const CONTACT_EXPECTED = {
  ...obj({
    partyRole: STR, name: STR, address: { ...POSTAL_ADDRESS, type: ['object', 'null'] }, vatNumber: STR_N, email: STR_N, defaultCurrency: STR, paymentTermsDays: INT_N, paymentTermsRule: PAYMENT_TERMS_RULE, kind: STR,
    companyContactId: STR_N, roles: STRS, segments: STRS, lang: STR_N, ledgerGroundingEnabled: BOOL,
  }),
  additionalProperties: true,
} as const;

/** One row of `contacts_import`. */
export const CONTACT_IMPORT_ROWS = list(
  obj({
    partyRole: STR, name: STR, kind: STR, vatNumber: STR_N, email: STR_N, address: POSTAL_ADDRESS, roles: STRS, segments: STRS, lang: STR_N,
    defaultCurrency: STR, paymentTermsDays: INT_N, paymentTermsRule: PAYMENT_TERMS_RULE, description: STR, companyContactId: STR_N, ledgerGroundingEnabled: BOOL, requiresReference: BOOL_N,
  }),
);

/** What the caller says about one row of `contacts_import`: `row` counts from 0 in the rows sent. */
export const CONTACT_IMPORT_RESOLUTIONS = list(obj({ row: INT, action: { type: 'string', enum: ['import', 'skip'] } }));

/** One row of `items_upsert`. Open on purpose: the verb answers per row and names a row's unknown field itself. */
export const ITEM_UPSERT_ROWS = list({
  ...obj({
    sku: STR, name: STR, defaultUnitPriceMinor: INT, currency: STR, defaultTaxCode: STR_N, revenueAccountId: STR_N, unit: STR_N, kind: STR,
    categoryId: STR_N, costPriceMinor: INT_N, trackStock: BOOL, reorderPointQty: INT_N, description: STR_N, note: STR_N, status: STR,
  }),
  additionalProperties: true,
} as const);

/** `expected` of `item_unit_set`: the unit's version as the caller read it, or a size (one unit is num/den stock units), null for no unit. */
export const UNIT_EXPECTED = { type: ['object', 'null'], properties: { num: { type: 'integer' }, den: { type: 'integer' }, version: STR }, additionalProperties: false };

/**
 * US-D00.72: `expected`, the values the caller saw. Open on purpose, all three: the verb names an unknown field itself, so
 * the setting that lets unknown nested fields pass can never drop an expectation unseen.
 */
export const ITEM_EXPECTED = {
  ...obj({
    name: STR, sku: STR_N, kind: STR_N, status: STR_N, categoryId: STR_N, description: STR_N, note: STR_N, defaultUnitPriceMinor: INT, currency: STR,
    defaultTaxCode: STR_N, revenueAccountId: STR_N, expenseAccountId: STR_N, purchaseTaxCode: STR_N, costPriceMinor: INT_N, creditPriceMinor: INT_N,
    kitDiscountBp: INT_N, unit: STR_N, unitPurchase: STR_N, unitSales: STR_N, unitPrice: STR_N, unitShip: STR_N, priceGroup: STR_N, discountGroup: STR_N,
    commissionGroup: STR_N, stockType: STR, trackStock: BOOL, reorderPointQty: INT_N, isSold: BOOL, isPurchased: BOOL, saleBlock: STR_N,
    saleBlockReason: STR_N, id: STR, workspaceId: STR, createdAt: STR, archived: BOOL, variantOfId: STR_N, trackingMode: STR_N,
  }),
  additionalProperties: true,
} as const;
export const ITEM_SITE_EXPECTED = {
  ...obj({
    stockType: STR_N, purchaseBlock: STR_N, purchaseBlockReason: STR_N, allowNegative: STR_N, preferredSupplierId: STR_N, reorderPointQty: INT_N,
    minOrderQty: INT_N, safetyStockQty: INT_N, leadTimeDays: INT_N, defaultLocationId: STR_N,
  }),
  additionalProperties: true,
} as const;

export const ITEM_COMPONENTS_EXPECTED = list({ ...obj({ itemId: STR, quantityMilli: INT }), additionalProperties: true } as const);

// --- migration ---------------------------------------------------------------------------------------------

/** Open items: an AR row names its customer and lines, an AP row its supplier and amounts (`side` says which). */
export const OPEN_ITEM_ROWS = list(
  obj({
    contactId: STR, vendorId: STR, number: STR, issueDate: STR, billDate: STR, dueDate: STR_N, supplyDate: STR_N, currency: STR,
    lines: list(obj({ description: STR_N, netMinor: INT, taxMinor: INT, taxCode: STR_N, supplyDate: STR_N })),
    declaredTotalMinor: INT, netMinor: INT, taxAmountMinor: INT, grossMinor: INT, payableMinor: INT, taxCode: STR_N, expenseAccountId: STR, settled: BOOL,
  }),
);

export const MAP_ENTRIES = list(obj({ source: STR, sourceName: STR_N, sourceRateBp: INT_N, balanceMinor: INT_N, target: STR_N, validFrom: STR_N, validTo: STR_N, templateTarget: STR_N, rule: STR_N }));

export const SCOPE_CLASSES = list(obj({ dataClass: STR, include: BOOL, depth: STR_N }));

// --- bank lines and journal lines --------------------------------------------------------------------------

const BANK_LEG = {
  type: 'object',
  properties: {
    accountId: ACCOUNT_REF,
    amountMinor: INT,
    taxCode: STR,
    description: STR,
    // D216 W3: a payout breakdown leg's stated VAT (with the target's settlement only).
    taxAmountMinor: INT,
    // D178 E3 (A39 §17.4): the leg's amount in the card transaction's currency.
    fx: { type: 'object', properties: { currency: STR, amountMinor: INT }, required: ['currency', 'amountMinor'] },
    eventId: { type: 'string', description: 'The settlement event a proposal names for this leg; sent back unread.' },
  },
  required: ['accountId', 'amountMinor'],
} as const;

/** What a line is booked to (spec A39 §4.3); `kind` selects which of the other fields apply. */
export const BANK_TARGET = {
  type: 'object',
  properties: {
    kind: STR,
    documentId: STR,
    remainder: STR,
    writeOffAccountId: ACCOUNT_REF,
    batchId: STR,
    entryId: STR,
    acceptDifference: BOOL,
    differenceReason: STR,
    legs: { type: 'array', items: BANK_LEG },
    // D175 (A39 §14.2): an `accounts` booking through a Durchlaufkonto, and the `rule` target.
    viaAccountId: ACCOUNT_REF,
    standardId: STR,
    asks: { type: 'object' },
    // D178 E3 (A39 §17.1 to §17.4): several documents, a contact, Spesen, the FX acknowledgement.
    allocations: { type: 'array', items: { type: 'object', properties: { documentId: STR, amountMinor: INT }, required: ['documentId', 'amountMinor'] } },
    contactId: STR,
    counterpartyKind: STR,
    mode: STR,
    overrideReason: STR,
    refundVat: STR,
    beyondGuthaben: BOOL,
    claimIds: { type: 'array', items: STR },
    acknowledgeFx: BOOL,
    // A39 §22: the line is another transfer than the one the refusal names.
    anotherTransfer: BOOL,
    // D216 W3: the payout an accounts target books with all its parts; UI pilot unit 2: its per-leg overrides.
    settlement: {
      type: 'object',
      properties: {
        system: STR,
        processor: STR,
        payoutEventId: STR,
        planSha256: STR,
        overrides: {
          type: 'array',
          items: { type: 'object', properties: { leg: INT, accountId: ACCOUNT_REF, reason: STR, taxCode: refused('the VAT code of a payout part is the one its settlement states') }, required: ['leg', 'accountId'] },
        },
      },
      required: ['system', 'processor', 'payoutEventId', 'planSha256'],
    },
  },
  required: ['kind'],
} as const;

/** What a read answers on a stored journal line beside the fields a post takes; `compose_entry` takes the line as read. */
export const STORED_LINE_FIELDS = {
  id: { ...STR, ...READ_BACK },
  entryId: { ...STR, ...READ_BACK },
  currency: { ...STR_N, ...READ_BACK },
  baseDebit: { ...INT_N, ...READ_BACK },
  baseCredit: { ...INT_N, ...READ_BACK },
  baseCurrency: { ...STR_N, ...READ_BACK },
  fxRate: { ...STR_N, ...READ_BACK },
} as const;

// --- payroll -----------------------------------------------------------------------------------------------

export const WAGE_LINES = list(obj({ accountNumber: STR, accountId: STR, debitMinor: INT, creditMinor: INT, costCenter: STR_N, description: STR_N, date: STR_N, project: STR_N }));

export const NET_PAY_LINES = list(obj({ employeeId: STR, personnelRef: STR_N, netMinor: INT, iban: STR_N, offsetUnlimitedReason: STR }));

/** The transfers the bank sent back, each with the entry its money came back with (US-Q02.21). */
export const NET_PAY_RESEND = list(obj({ transferId: STR, returnedEntryId: STR, employeeId: STR, amountMinor: INT, iban: STR }));

export const GARNISHMENT = { ...obj({ payeeName: STR, iban: STR, amountMinor: INT_N, shareBp: INT_N, floorMinor: INT, until: STR_N, reference: STR_N }), type: ['object', 'null'] } as const;

export const INSURER_RATES = list(
  obj({
    part: STR, code: STR, canton: STR, sex: STR, ageFrom: INT, ageTo: INT, employeePct: STR, employerPct: STR, employeeMinor: INT, employerMinor: INT,
    floorMinor: INT, ceilingMinor: INT, basis: STR,
  }),
);

/** What a person types for a payroll run: one line per amount; for a payment earned in other months those, and its work year. */
const WORK_YEAR = { ...obj({ requestedOn: STR, beforeInsuredEvent: BOOL, contributionsMinor: INT, officeReference: STR }), type: ['object', 'null'] } as const;
export const RUN_ENTRIES = list(obj({ employeeId: STR, employment: INT_N, wagetypeNumber: { type: ['string', 'integer'] }, amountMinor: INT, label: STR_N, workFrom: STR_N, workTo: STR_N, workYear: WORK_YEAR }));

export const RUN_BUY_INS = list(obj({ employeeId: STR, contractId: STR, amountMinor: INT }));

export const WAGETYPE_FLAGS = obj({ ahv: BOOL, alv: BOOL, uvg: BOOL, fak: BOOL, ktg: BOOL, qst: BOOL });

// --- cash --------------------------------------------------------------------------------------------------

const RATE = { type: ['number', 'string', 'null'], description: 'the VAT rate in percent (8.1)' } as const;
export const TAKINGS_LINES = list(obj({ taxCode: STR_N, rate: RATE, grossMinor: INT, revenueAccountId: STR_N }));
export const Z_REPORT_RATES = list(obj({ rate: RATE, grossMinor: INT, revenueAccountId: STR_N }));
export const TAKINGS_TENDERS = list(obj({ tender: STR, amountMinor: INT, voucherNumber: STR_N, currency: STR_N, foreignMinor: INT_N }));
export const SURPLUS_AS_SALE = { ...obj({ reason: STR }), type: ['object', 'null'] } as const;
export const POS_GWG = { ...obj({ dealRef: STR_N, idCopyFileId: STR_N, beneficialOwnerFileId: STR_N }), type: ['object', 'null'] } as const;

// --- projects and mandates ---------------------------------------------------------------------------------

export const PROJECT_PATCH = obj({
  name: STR, contactId: STR, code: STR_N, currency: STR, budgetMinor: INT_N, budgetHours: NUM_N, ceilingMinor: INT_N, startsOn: STR_N, endsOn: STR_N, parentId: STR_N,
  fxRate: { type: ['string', 'number', 'null'] }, billingMethod: STR_N, fixedFeeMinor: INT_N, kind: STR, managerUserId: STR_N, description: STR_N,
  customerReference: STR_N, contactPersonId: STR_N, isTemplate: BOOL, costCenterId: STR_N,
});

export const PHASE_PATCH = obj({ name: STR, sort: INT, budgetMinor: INT_N, budgetHours: NUM_N, milestoneOn: STR_N, feeMinor: INT_N });

export const PROJECT_ACTIVITIES = list(obj({ itemId: STR, billable: BOOL }));

export const RETAINER_PATCH = obj({
  feeRappen: INT, includedHours: NUM_N, includedMinutes: INT_N, capRappen: INT_N, rollover: BOOL, taxCode: STR_N, feeItemId: STR_N, period: STR, contactId: STR,
  projectId: STR_N, feeTiming: STR_N, overuse: STR_N, rolloverMaxMinutes: INT_N, capMode: STR_N, noticeDays: INT_N, name: STR_N, feeText: STR_N, dueDays: INT_N,
  currency: refused('a Mandat keeps the currency it was opened in'),
});

// --- people and expenses -----------------------------------------------------------------------------------

export const EMPLOYEE = obj({
  id: STR, contactId: STR_N, actorRef: STR_N, firstName: STR, lastName: STR, ahvNr: STR_N, employmentPct: NUM_N, employmentPctFrom: STR, startsOn: STR, endsOn: STR_N, createContact: BOOL,
  employmentChange: { type: 'string', enum: ['corrected', 'new', 'called_off'] },
  approverActor: STR_N, defaultCostCenterId: STR_N, defaultProjectId: STR_N,
});

/** Every employment of a person, oldest first; `endsOn` null: no last day. */
export const EMPLOYMENTS = list(obj({ startsOn: STR, endsOn: STR_N }));

export const EXPENSE_LINE = obj({
  lineId: STR, expenseDate: STR, category: STR, description: STR_N, amountMinor: INT, currency: STR, fxRate: { type: ['string', 'number', 'null'] }, amountBaseMinor: INT_N,
  taxCode: STR_N, expenseAccountId: STR_N, costCenterId: STR_N, receiptDocumentId: STR_N, projectId: STR_N, ...UNIT_QUANTITY, unitPriceMinor: INT_N,
  unitPriceReason: STR_N, merchant: STR_N, merchantVatNo: STR_N, ownNote: STR_N, guests: STR_N, venue: STR_N, purpose: STR_N, billable: BOOL, paidBy: STR, private: BOOL,
  taxAmountMinor: INT_N,
});

export const EXPENSE_CATEGORY = obj({
  id: STR, label: STR, accountNumber: STR, defaultTaxCode: STR_N, unit: STR_N, unitPriceMinor: INT_N, capMinor: INT_N, capPer: STR, requires: STRS, lohnausweisClass: STR_N, archived: BOOL,
});

// --- receipts, files, views, templates ---------------------------------------------------------------------

/** One extracted field: `key` a capture field, `value` in the shape of that key. An object stays open: its key decides its fields. */
const FIELD_VALUE = { type: ['string', 'number', 'boolean', 'object', 'array', 'null'], description: `text, a date YYYY-MM-DD, or for an amount ${CAPTURE_MONEY_SHAPE}` } as const;
export const CAPTURE_FIELDS = list(obj({ key: STR, value: FIELD_VALUE, confidence: STR }));
export const CAPTURE_CORRECTIONS = list(obj({ key: STR, value: FIELD_VALUE }));
export const CAPTURE_TARGET = obj({
  kind: STR, vendorId: STR, billDate: STR, dueDate: STR_N, expenseAccountId: STR, taxCode: STR_N, costCenterId: STR_N, projectId: STR_N, supplyDate: STR_N, claimId: STR,
  employeeId: STR, category: STR, expenseDate: STR,
});

/** The receipts an act links in its own transaction: a stored file, or a path the runtime may read. */
export const ATTACH = list(obj({ fileId: STR, sourcePath: STR }));

export const FILE_PATCH = obj({ title: STR_N, tags: STRS, folderId: STR_N, pendingDelete: BOOL });

export const SAVED_VIEW_PATCH = obj({ name: STR, filters: OPEN, sort: { type: 'array' }, columns: { type: 'array' }, widths: OPEN, layout: { type: ['string', 'object', 'null'] }, shared: BOOL, isDefault: BOOL });
/** What the caller saw of the parts of a table's view it changes (US-G00.17). */
export const SAVED_VIEW_EXPECTED = obj({ name: STR, columns: { type: 'array' }, widths: OPEN, sort: { type: 'array' }, filters: OPEN });

/** Where single values of a choice stand: each right after another one, or first when `after` is left out. */
export const OPTION_PLACES = list({ ...obj({ option: STR, after: STR_N }), required: ['option'] });

export const DOCUMENT_TEMPLATE_PATCH = obj({ name: STR, lineItemColumns: { type: 'array' }, footerI18n: { type: ['object', 'null'] }, languageMode: STR, fixedLocale: STR_N, logoDocumentId: STR_N });

/** A Vorlage with its asked amounts, keyed by the leg index (`asks` stays a map). */
export const ENTRY_TEMPLATE = { ...obj({ standardId: STR, asks: { type: ['object', 'null'] } }), type: ['object', 'null'] } as const;

// --- purchasing and stock ----------------------------------------------------------------------------------

export const REQUISITION_LINES = list(
  obj({ id: STR_N, itemId: STR_N, description: STR_N, ...MILLI_QUANTITY, uom: STR_N, estimatedUnitCostRappen: INT, preferredSupplierId: STR_N, taxCode: STR_N, ...REQUISITION_LINE_READ_BACK }),
);
export const REQUISITION_CONVERT_LINES = list(obj({ lineId: STR, ...MILLI_QUANTITY }));
export const GOODS_RECEIPT_OPS = list(
  obj({ op: STR, lineId: STR, poLineId: STR, ...WHOLE_QUANTITY, locationId: STR_N, lotId: STR_N, serialId: STR_N, unitCostRappen: INT_N, inspectionStatus: STR, note: STR_N }),
);
export const LANDED_COST_LINES = list(obj({ componentType: STR, description: STR_N, amountMinor: INT, vendorId: STR_N, taxCodeId: STR_N, deductibleShareBp: INT_N }));

const IDS = { type: ['array', 'string'] } as const;
export const SPEND_FILTER = obj({ supplier_ids: IDS, item_ids: IDS, category_ids: IDS });
export const COMMITMENT_FILTER = obj({ supplier_ids: IDS, item_ids: IDS, status: IDS, order_date_from: STR, order_date_to: STR, only_positive_commitment: BOOL, include_closed: BOOL });
export const VARIANCE_FILTER = obj({ supplier_ids: IDS });
export const STOCK_FILTER = obj({ item_ids: STRS, location_ids: STRS, warehouse_ids: STRS, lot_codes: STRS, serial_numbers: STRS, only_positive: BOOL });

// --- automation and reports ---------------------------------------------------------------------------------

/** When a rule runs (US-G01.6): judged key by key by the engine (`invalid_rule_time`); null clears one. */
export const RULE_TRIGGER = obj({ event: STR, weekdays: { type: ['array', 'null'], items: INT }, monthDay: INT_N, time: STR_N, afterDays: INT_N });
/** `inputTemplate` is another verb's input: it stays open and is judged by that verb. */
export const RULE_ACTION = obj({ tool: STR, inputTemplate: OPEN });
export const RULE_PATCH = obj({ name: STR, trigger: RULE_TRIGGER, condition: { type: ['object', 'array', 'null'] }, action: RULE_ACTION });

/** `statement` (period, compare, accountId) is judged key by key by the report engine. */
export const REPORT_PATCH = obj({ name: STR, source: STR, filters: { type: 'array' }, columns: { type: 'array' }, format: STR, statement: { type: ['object', 'null'] } });

export const SYNC_CURSOR = obj({ seq: INT, epoch: { type: ['string', 'integer'] } });

// --- shop, notes, sync -------------------------------------------------------------------------------------

export const SHOP_ITEM_PATCH = obj({
  handle: STR_N, listedOn: STRS, category: STR_N, intendedGrossMinor: INT_N, texts: OPEN,
  media: list(obj({ storedFileId: STR, role: STR, position: INT, alt: OPEN })),
});
export const SHOP_COLLECTION = obj({ id: STR, title: OPEN, handle: STR, savedViewId: STR });
/** `label` is what a read answers beside the reference; a write derives it again. */
export const NOTE_SCOPE = obj({ kind: STR, ref: STR_N, label: STR_N });
export const NOTE_COUNTERPARTY = obj({ name: STR_N, iban: STR_N, bankTxnId: STR_N });
