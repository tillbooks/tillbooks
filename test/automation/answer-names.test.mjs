// @ts-nocheck
/**
 * G01 US-G01.8: EVERY NAME AN ACTION CAN ANSWER IS PLACED, EVERY GUARDED NAME IS JUDGED, EVERY VERB HAS A PAGE.
 *
 * The scenarios of the contract show an answer once; a part that comes only now and then would first be met by somebody's
 * rule, which then stops. So the names are read from the source: what each write verb returns, followed through
 * `return f(...)`. Reading types, it sees a few names no answer has (`NOT_SAID`), and it does not see a name built at run
 * time, which the conformance test meets.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

import { ACTIONS } from '../../dist/api/registry.js';
import { CAPABILITY_FOR_ACTION } from '../../dist/core/access/actionCapabilities.js';
import { isJudged, isPlacedName } from '../../dist/core/automation/answerNames.js';
import { pageGap, pageOfVerb } from '../../dist/core/automation/eventReads.js';
import { measurable } from '../api/rule-page-measure.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

/** The names each write registration of `src/api` can return at the top of its answer. */
function namesByVerb() {
  const config = ts.getParsedCommandLineOfConfigFile(`${ROOT}tsconfig.json`, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: assert.fail });
  const program = ts.createProgram(config.fileNames, { ...config.options, noEmit: true });
  const checker = program.getTypeChecker();
  const unwrap = (e) => (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e) || ts.isAwaitExpression(e) ? unwrap(e.expression) : e);
  const declared = (e) => {
    let symbol = checker.getSymbolAtLocation(ts.isPropertyAccessExpression(e) ? e.name : e);
    if (symbol !== undefined && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
    const d = symbol?.valueDeclaration;
    return d !== undefined && ts.isVariableDeclaration(d) ? d.initializer : d;
  };
  const fields = (raw, names) => {
    if (raw === undefined) return;
    const e = unwrap(raw);
    if (ts.isConditionalExpression(e)) {
      fields(e.whenTrue, names);
      fields(e.whenFalse, names);
    } else if (ts.isObjectLiteralExpression(e)) {
      for (const p of e.properties) {
        if (ts.isSpreadAssignment(p)) fields(p.expression, names);
        else if (p.name.text !== undefined) names.add(p.name.text);
      }
    } else {
      for (const p of checker.getTypeAtLocation(e).getProperties()) if (/^[A-Za-z]\w*$/.test(p.name) && checker.getTypeOfSymbol(p).getCallSignatures().length === 0) names.add(p.name);
      // A record of loose type: what the function that makes it returns.
      const made = ts.isCallExpression(e) ? declared(e.expression) : undefined;
      if (names.size === 0 && made !== undefined && ts.isFunctionLike(made)) returns(made, names, new Set());
    }
  };
  const answer = (raw, names, seen) => {
    const e = unwrap(raw);
    if (ts.isConditionalExpression(e)) {
      answer(e.whenTrue, names, seen);
      answer(e.whenFalse, names, seen);
    } else if (ts.isBinaryExpression(e)) {
      answer(e.left, names, seen);
      answer(e.right, names, seen);
    } else if (ts.isObjectLiteralExpression(e)) fields(e, names);
    else if (ts.isIdentifier(e)) {
      const d = declared(e);
      if (d !== undefined && ts.isExpression(d) && !ts.isFunctionLike(d) && !seen.has(d)) answer(d, names, seen.add(d));
    } else if (ts.isCallExpression(e)) {
      const callee = e.expression.getText();
      if (callee === 'err') return;
      if (callee === 'ok') return fields(e.arguments[0], names);
      for (const a of e.arguments) {
        // The work handed over as a function, written here or by its name: `store.tx(run)`.
        const work = ts.isIdentifier(a) ? declared(a) : a;
        if (work !== undefined && ts.isFunctionLike(work)) returns(work, names, seen);
      }
      const d = declared(e.expression);
      if (d !== undefined && ts.isFunctionLike(d)) returns(d, names, seen);
    }
    return undefined;
  };
  const returns = (fn, names, seen) => {
    if (fn.body === undefined || seen.has(fn)) return;
    seen.add(fn);
    if (!ts.isBlock(fn.body)) return answer(fn.body, names, seen);
    const visit = (n) => {
      if (ts.isFunctionLike(n)) return;
      // `if (!made.ok) return made;` hands a refusal on, and a refusal fires no rule.
      if (ts.isIfStatement(n) && /^!\w+\.ok$/.test(n.expression.getText())) return n.elseStatement === undefined ? undefined : visit(n.elseStatement);
      if (ts.isReturnStatement(n) && n.expression !== undefined) answer(n.expression, names, seen);
      else ts.forEachChild(n, visit);
    };
    return visit(fn.body);
  };
  const out = new Map();
  for (const file of program.getSourceFiles()) {
    if (!file.fileName.includes('/src/api/')) continue;
    const visit = (n) => {
      if (ts.isCallExpression(n) && n.arguments.length >= 4 && ts.isStringLiteralLike(n.arguments[0]) && ts.isStringLiteralLike(n.arguments[1]) && n.arguments[1].text.startsWith('write:')) {
        const names = new Set();
        for (const a of n.arguments.slice(2)) {
          const d = ts.isIdentifier(a) ? declared(a) : a;
          if (d !== undefined && ts.isFunctionLike(d)) returns(d, names, new Set());
        }
        out.set(n.arguments[0].text, names);
      }
      ts.forEachChild(n, visit);
    };
    visit(file);
  }
  return out;
}

/** Verbs that hand on an answer of loose type (`Result`), so no name is found: `rule-reads-its-page` runs them. */
const UNREAD =
  'enable_plugin disable_plugin uninstall_plugin refresh_plugin_compat delivery_note_notify receipts_export check_backup try_backup delete_backup ' +
  'archive_account unarchive_account delete_account unarchive_cost_center delete_cost_center delete_draft';

/** What the connector to a shop can do, not what a verb answers. */
const CONNECTOR =
  'apiVersion grantedScopes shopInfo publications taxonomySearch readProduct productByHandle pushProduct setProductStatus deleteProduct publish ' +
  'unpublish ensureCollection collectionProductIds addToCollection removeFromCollection uploadMedia';
const PROJECT_COLUMNS =
  'billing_method fixed_fee_minor manager_user_id description customer_reference contact_person_id is_template cost_center_id';
/** Names the reading of types finds in a value the verb works with, and no answer has. */
const NOT_SAID = {
  asset_dispose:
    'override storedType storedId invoiceFromPayment invoice paymentInvoiceIds disposalDate acquisitionCostRappen proceedsRappen proceedsAccountId ' +
    'gainLossAccountId description proceedsLink clears overrides',
  shop_push:
    `${CONNECTOR} ` +
    'locator statusReason storeName taxesIncluded connectedAt connectedBy disconnectedAt disconnectedBy cachePurgedAt ' +
    'pushStartedAt adapter priceMode archiveStatus',
  shop_connect_shopify: CONNECTOR,
  // What the verb reads or works with on its way.
  project_create: PROJECT_COLUMNS,
  project_update: PROJECT_COLUMNS,
  requisition_upsert: 'micro mainMilli',
  requisition_convert_to_po: 'lineNo',
  goods_receipt_upsert_lines: 'unitCostRappen cost overridden explicit',
  supplier_return_send: 'override',
  // The planned step, which `bookVatStep` then books.
  correct_vendor_bill_vat: 'bill newCode carried payableId costLegs homeAccount homeCostCenter newLines computed',
  wage_journal_post: 'runKindReason supplementary supplementaryReason',
  state_settlement_reading: 'book',
  answer_settlement_rows: 'book',
  answer_settlement_sale: 'book of',
  state_settlement_pair: 'book',
  book_settlement_sales: 'expect',
  restore_backup: 'db close',
  // Its notices are the drafted verb's, which is judged by its own name. `requested` stands only on the refusal that
  // files a request for a second person, and a refusal fires no rule.
  approve_drafted_action: 'warnings requested',
  // The question whether a bill is there twice, and the way out: both stand on refusals only.
  create_vendor_bill: 'duplicateOf hint',
  record_expense: 'duplicateOf hint',
  update_vendor_bill_draft: 'duplicateOf hint',
  ic_document_take: 'wayOut',
};

test('every name a write verb can answer is placed, and every guarded one is judged for that verb', () => {
  const byVerb = namesByVerb();
  assert.deepEqual([...byVerb].filter(([, names]) => names.size === 0).map(([verb]) => verb), UNREAD.split(' '), 'a verb whose names the reading of the source cannot find');
  assert.ok(byVerb.size > 700, 'the reading of the source found the verbs');
  const open = [];
  for (const [verb, names] of byVerb) {
    for (const name of names) {
      if (name === 'error' || (NOT_SAID[verb] ?? '').split(' ').includes(name)) continue;
      if (!isPlacedName(name)) open.push(`${verb}: ${name}`);
      else if (!isJudged(verb, name)) open.push(`${verb}: ${name} (guarded, no verdict)`);
    }
  }
  assert.deepEqual(open, [], 'Whose data is this? Place it in src/core/automation/answerNames.ts.');
});

/** The right follows the kind of record in the call, so each call has one page. */
const PAGE_BY_INPUT = ['set_field_value', 'create_saved_view', 'files_link'];
/**
 * Verbs that ask for no right, or decide it in the engine: a person's own settings and tokens, groups of companies, the
 * whole company at once. No page shows their record, none moves a status or a stock, so a rule reads them with every right.
 */
const NO_PAGE =
  /^(?:create_workspace|bootstrap_workspace|prepare_feedback|(?:set|clear)_diagnostics|accept_invite|(?:mint|revoke)_api_token|(?:update|delete)_saved_view|disable_automation_rule|notifications_\w+|portal_resolve|prefs_\w+|insights_\w+|onboard_client|call_tool|discard_orphan_testmandant|(?:create|discard)_demo_workspace|restore_backup|group_\w+|account_mapping_set|ic_partner_set|instance_\w+)$/;

test('every write verb has one page, by its event, by its own row or by its right', () => {
  const gaps = ACTIONS.filter((a) => a.kind === 'write' && !NO_PAGE.test(a.name) && !PAGE_BY_INPUT.includes(a.name)).flatMap((a) => {
    const gap = pageGap(a.name);
    return gap === undefined ? [] : [`${a.name}: ${gap}`];
  });
  assert.deepEqual(gaps, [], 'Which read shows the record this verb answers? Name it in PAGE_BY_VERB, src/core/automation/eventReads.ts.');
  for (const verb of PAGE_BY_INPUT) assert.equal(typeof CAPABILITY_FOR_ACTION[verb], 'function', verb);
});

test('a verb with a page is compared with it', () => {
  // `rule-reads-its-page` cannot let a member into an archived company, and a customer's yes comes from outside.
  const unseen = ['archive_workspace', 'portal_quote_accept'];
  const compared = new Set(measurable().map((a) => a.name));
  const open = ACTIONS.filter((a) => a.kind === 'write' && !compared.has(a.name) && !unseen.includes(a.name) && !pageOfVerb(a.name, {}).includes('every_right')).map((a) => a.name);
  assert.deepEqual(open, []);
});
