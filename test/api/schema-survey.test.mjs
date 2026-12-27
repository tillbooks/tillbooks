// @ts-nocheck
/**
 * N01 US-N01.4: THE SCHEMA SURVEY GATE. Every top-level key a real caller sends (the conformance scenarios,
 * write and read, and every Studio `client.call('<verb>', { ... })`) is a key the verb's schema declares, or
 * a transport field. This is what lets `mcp.unknown_fields_agent` / `mcp.unknown_fields_studio` move to
 * `refuse` without breaking a valid call, and what keeps a field the engine reads discoverable to an agent.
 *
 * The first run found nine gaps, all fixed at the source: `post_entry` lacked `currency`/`fxRate`,
 * `create_item`/`update_item` lacked the D00 master-data fields, `list_contacts` lacked `kind`, `segment` and
 * `role`, and the Studio sent `idempotencyKey` to four key-exempt verbs (a transport field since).
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { scenarioGaps, studioGaps, studioCallCount, topLevelKeys, stripComments } from './schema-survey.mjs';
import { engineGaps, nestedScenarioGaps, openObjects, studioNestedGaps } from './nested-survey.mjs';

test('every key the conformance scenarios send is declared by the verb\'s schema', () => {
  assert.deepEqual(scenarioGaps(), []);
});

test('every key a Studio call sends by name is declared by the verb\'s schema', () => {
  assert.ok(studioCallCount() > 600, `the survey read ${studioCallCount()} Studio calls: the parser broke, not the Studio`);
  assert.deepEqual(studioGaps(), []);
});

test('IT BITES: the reader finds a misspelled key past a comment, a spread, a nested object and a string', () => {
  const source = stripComments(`client.call('post_entry', {
    // the engine's own rule: a comment with an apostrophe and a \`backtick\`
    workspaceId,
    ...base,
    lnes: [{ account: '6500', debit: 1 }],
    description: 'a, b: c',
    nested: { notAKey: 1 },
    'quoted': true,
  })`);
  const body = source.slice(source.indexOf('{') + 1, source.lastIndexOf('}'));
  assert.deepEqual(topLevelKeys(body), ['workspaceId', 'lnes', 'description', 'nested', 'quoted']);
});

// --- below the top level: an undeclared field there is REFUSED by default (`mcp.unknown_nested_fields`) ----------

/** Fields an engine type names that no caller may send: the engine refuses each by its own rule. */
const NOT_FOR_CALLERS = new Set([
  // Written by the FX engine onto its own legs; `post_entry` refuses it from a caller.
  'post_entry lines[].baseAmountMinor',
  'save_draft lines[].baseAmountMinor',
  'compose_entry lines[].baseAmountMinor',
  // One allocation type serves three verbs; `allocate_payment` posts nothing and takes neither (D249).
  'allocate_payment allocations[].bankChargeMinor',
  'allocate_payment allocations[].recoveryMinor',
  'allocate_payment allocations[].writeOffNetAccountId',
  'allocate_payment allocations[].writeOffReason',
  // US-A14.30: the same, it writes nothing off, so nobody asks how the VAT was reported.
  'allocate_payment allocations[].vatReported',
  'allocate_payment allocations[].vatReportedSaldoRateBp',
  'allocate_payment allocations[].writeOffVat',
  // An order prices every line: "no price yet" is a quote's word (US-A10.28), the line type is shared.
  'sales_order_create lines[].priceOpen',
  'sales_order_update lines[].priceOpen',
  // Where a price on an order came from: a request that becomes an order says it. The door refuses them from a caller by
  // default; let through (`mcp.unknown_nested_fields`), they can only convert the price or keep it from being learned.
  ...['po_upsert', 'po_advice'].flatMap((verb) => ['priceCarried', 'priceCurrency', 'priceOfTill'].map((field) => `${verb} lines[].${field}`)),
  // A quote's validity goes through quotes_update; the engine takes it on this patch from its own callers alone.
  'update_document patch.validUntil',
]);

/** Fields a Studio TYPE carries and the call does not send. */
const TYPE_ONLY = [
  // `act('pos_refund_post', sale)` sends the saleId; the reader sees the sale's own line type.
  /^pos_refund_post lines\[\]\.(lineId|quantityMilli|rateBp|refundableQuantityMilli) /,
  /^(post_entry|save_draft|compose_entry) lines\[\]\.baseAmountMinor /,
];

/** Every nested object that declares no fields, and why it may not. A new one needs a reason or its fields. */
const OPEN = [
  ['a whole call of another verb, checked at the door by itself', /^(post_entries|compose_entry) items\[\]$|^book_bank_lines items\[\]\.target$|^call_tool args$|^explain_permission input$|_automation_rule (patch\.)?action\.inputTemplate$/],
  ['the verb names an unknown field itself, row by row or key by key', /^items_upsert items\[\]$|^(update_contact|update_item|item_site_set|item_copy_to_sites|stock_repeat_save) expected$|^item_components_set expected\[\]$|^payroll_profile_set profile$|^reports_(save|update) (patch\.)?statement(\.period)?$|^reports_schedule schedule$/],
  ['keyed by a leg index', /(^| |\.)asks$|^import_bank_statement fill$|^bank_csv_preview fill$/],
  ['keyed by an asset, item, line, coin or component id', /(units|days)ByAsset$|unitsForecast$|netRealisableValues$|manualShares$|targetMeasures$|quantities$|denominations$|taxCodes$|fileDays$|thresholds$|configOverride$/],
  ['a receipt value, its shape by its key, an amount judged by captureFieldGuard.ts', /^capture_(extract fields|commit corrections)\[\]\.value(\[\])?$/],
  ['texts keyed by a language', /I18n$|\.title$|\.texts$|\.alt$/],
  ['the columns of a foreign file, named by the caller', /mapping$|mapping\.kindMap$|columnMap$|profile$|^import_opening_balances rows\[\]$|^preview_opening_import rows\[\]$|^migration_purchase_orders_plan (maps|orders\[\])$/],
  ['the value of a right, its shape by its kind, judged by restoredPowerChoices.ts', /^(apply_restored_agent_powers choices|restore_backup agentPowerChoices)\[\]\.value$/],
  ['keyed by the fields the company defined itself, each judged by its definition (customization/ownValues.ts)', /^(create_contact|create_document|create_vendor_bill|project_create|record_expense) customFields$/],
  ['sums keyed by a payroll column, each judged by name', /controlSums$/],
  ['an answer keyed by a person of the file, any other key refused by name', /^payroll_ytd_import asked$/],
  ['a document of its own format, validated by its reader', /settlement$|^config_|^forms_set layout$|chart$|^(insights|turnover)_chart_update changes$|packageRef$|expectedBankKeyHashes$|params$|clientError$|summaryParams$/],
  ['a day per VAT code of the book', /chargeDay$/],
  ['a filter or view over any list, its keys the fields of that list', /filters$|filters\[\]$|sort\[\]$|columns\[\]$|widths$|layout$|condition(\[\])?$|lineItemColumns\[\]$/],
  ['a record of what was seen, stored or compared as given', /evaluation$|minedFacts$|offerFacts$|evidence$|expected\.fields$/],
  ['a list of plain values', /(currencies|order|sizes|chartIds|charts|grantedScopes|fileIds|itemIds|recipients|bvg|_ids|status|sameDaySeen)\[\]$/],
];

test('every nested field the conformance scenarios send is declared', () => {
  assert.deepEqual(nestedScenarioGaps(), []);
});

/**
 * Closed nested objects whose engine takes `unknown` or `Record<string, unknown>`: the comparison by type is blind there
 * (`migration_set_map` refused its own `templateTarget` that way). Each was read by hand against the code named here.
 * A new one is read the same way before it is added; better, its engine gets a type and it needs no line.
 */
const READ_BY_HAND = [
  ['sales/lotReservations.ts wantedLots: a lot id and whole units above zero', /^sales_order_reserve_lots lots\[\]$/],
  ['cash/book/entries.ts planParts, field by field', /^book_cash_entry parts\[\]$/],
  ['files/attach.ts: exactly one of the two', /^\S+ attach\[\]$/],
  ['banking/bankBooking.ts validateTarget, settlement/payoutLegOverrides.ts', /^(book_bank_line|compose_entry) target\.(allocations\[\]|legs\[\]|settlement)$/],
  ['banking/bankStandards.ts, one leg reader for both', /^(backtest_bank_rule recipe\.legs|set_bank_standard legs)\[\]$/],
  ['settlement/payoutRule.ts: refuses any other key itself', /^set_bank_standard payoutOverrides\[\]$/],
  ['banking/belegAssignment.ts confirmCaptureFigures', /^confirm_capture_figures captures\[\]$/],
  ['banking/importCamtFiles.ts', /^import_camt_files files\[\]$/],
  ['assets/master.ts updateAsset with ASSET_EXTRA_FIELDS', /^asset_update patch$/],
  ['reports/statements.ts and the report handlers (source)', /^(balance_sheet|income_statement|trial_balance) compareTo$/],
  ['sales/contactExpected.ts address: the five parts', /^update_contact expected\.address$/],
  ['sales/contactImport.ts', /^contacts_import rows\[\]$/],
  ['sales/contactImport.ts checkContactImport: the same rows, read by the same checks, nothing written', /^contacts_import_check rows\[\]$/],
  ['sales/contactTemplates.ts namedValues: refuses any other key itself', /^contact_template_save values$/],
  ['sales/documentEdit.ts: refuses any other key itself (OP_FIELDS)', /^document_edit ops\[\]$/],
  ['sales/lineSets.ts: refuses any other key itself', /^line_set_save rows\[\]$/],
  ['sales/issuedDocumentEdit.ts: a closed list of three words, refuses any other key itself', /^issued_document_edit fields$/],
  ['migration/parallelRun.ts, openItems.ts, maps.ts MapEntry, plan.ts setScope', /^(implementation_parallel_declare figures|(import|preview)_open_items rows|migration_set_map entries|migration_set_scope classes)\[\]$/],
  ['settlement/importSettlement.ts readAttachments', /^import_settlement attachments\[\]$/],
  ['settlement/tableMapping.ts: refuses any other column itself', /^(set_settlement_table_mapping|settlement_from_table) mapping\.(columns|kindDefault|vat)$/],
  ['settlement/template.ts readSource, both names and nothing else', /^(answer_settlement_sale of|settlement_pair_questions (other|preview\.others\[\])|state_settlement_pair others\[\])$/],
  ['settlement/saleBooking.ts prepare', /^book_settlement_sales expect$/],
  ['settlement/readingAnswer.ts and pairAnswer.ts: the fields of the act it tries, read by that act', /^settlement_(readings|pair_questions) preview$/],
  ['settlement/clearingChange.ts readDays: the account, and its first day or null', /^(set_settlement_template|settlement_clearing_question) clearingDays\[\]$/],
  ['settlement/template.ts', /^set_settlement_template kinds\.\w+$/],
  ['access/membersBulk.ts parse', /^set_members changes\[\]$/],
  ['instance/roles.ts matchInput', /^instance_role_assign match$/],
  ['payroll/inhouse: insurers.ts RATE_FIELDS and runs.ts readInputs refuse any other key themselves', /^payroll_(insurer_set rates|run_(calculate|correct|create) (entries|buyIns))\[\]$/],
  ['cash/pos/sale.ts', /^pos_(refund|sale)_post (lines\[\]|tenders\[\]|gwg)$/],
  ['sales/priceRules.ts priceSheet: refuses any other key itself', /^price_sheet columns\[\]$/],
  ['retainers/retainers.ts', /^retainer_update patch$/],
  ['sales/salesAgreements.ts AgreementLineInput and callOffSalesAgreement; sales/itemSubstitutes.ts itemSubstituteSet', /^(sales_agreement_(call_off|save) lines|item_substitute_set substitutes)\[\]$/],
  ['recurring/recurring.ts answeredOneOffs', /^update_recurring_schedule oneOffOpen\[\]$/],
  ['data/restoredPowerChoices.ts: refuses any other key itself', /^(apply_restored_agent_powers choices|restore_backup agentPowerChoices)\[\]$/],
  ['billing/timeBilling.ts generateInvoice: source and id of an open item', /^billing_generate_invoice rebill\[\]$/],
  ['inventory/stockRequests.ts: saveStockRequest and sendStockRequest', /^stock_request_(save|send) lines\[\]$/],
  ['sales/salesOrders.ts pickInvoiceLines', /^sales_order_invoice lines\[\]$/],
  ['dunning/config.ts', /^set_dunning_config levels\[\]$/],
  ['payments/payment.ts readRefundSeen: currency and overMinor', /^(record_payment|approve_drafted_action) expectedRefundOver\[\]$/],
  ['shop/verbs.ts', /^shop_item_set patch\.media\[\]$/],
  ['automation/rules.ts', /^update_automation_rule patch$/],
  ['recurring/recurring.ts normalizeTemplateLines', /^update_recurring_schedule (introductory\.lines|nextOnly)\[\]$/],
];

test('every nested field a verb hands its engine is declared, so the check never refuses what the engine reads', () => {
  const { gaps, verbs, blind } = engineGaps();
  assert.deepEqual(blind.filter((at) => !READ_BY_HAND.some(([, known]) => known.test(at))), [], 'the engine gives no type here: read its code against the schema, then name it in READ_BY_HAND');
  assert.deepEqual(READ_BY_HAND.filter(([, known]) => !blind.some((at) => known.test(at))).map(([where]) => where), [], 'a stale line');
  assert.ok(verbs > 1000, `the survey read ${verbs} handlers: the reader broke`);
  assert.deepEqual(gaps.filter((gap) => !NOT_FOR_CALLERS.has(gap)), []);
});

test('every nested field a Studio call sends, read by its type, is declared', () => {
  const { gaps, sites } = studioNestedGaps();
  assert.ok(sites > 1500, `the survey read ${sites} Studio calls: the reader broke`);
  assert.deepEqual(gaps.filter((gap) => !TYPE_ONLY.some((known) => known.test(gap))), []);
});

test('an object without declared fields is open for a stated reason, and no reason is stale', () => {
  const open = openObjects();
  assert.deepEqual(open.filter((at) => !OPEN.some(([, match]) => match.test(at))), []);
  assert.deepEqual(OPEN.filter(([, match]) => !open.some((at) => match.test(at))).map(([why]) => why), []);
});
