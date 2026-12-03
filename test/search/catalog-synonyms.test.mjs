// @ts-check
/**
 * F11 of the AEO audit (28.11.2026, action A6): `get_api_catalog { query: "QR-Rechnung" }` found 3 weak verbs while
 * "QR bill" found 19. The words of the trade (de-CH, fr-CH, it-CH) now find the verbs named in English, through the
 * ONE matcher's query synonyms (`queryGroups` in `src/core/search/matcher.ts`) and the shipped table
 * `src/core/search/catalogSynonyms.ts`, under the per-call `synonyms` (`on` default | `off`, D172).
 *
 * 1. The matcher: without a table a query's groups are its tokens exactly; a phrase key wins over its words; an
 *    alternative matches only when every one of its words does.
 * 2. The table: a term listed twice throws; no key is an English word.
 * 3. English results are unchanged: every English query ranks exactly as with the synonyms off.
 * 4. Through the real verb (REST twin): every market term finds a correct verb near the top; "QR-Rechnung" five
 *    QR verbs or more; `synonyms: off` is the old answer; the default is on; a bad value is refused.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { queryGroups, queryTokens, searchSettings } from '../../dist/core/search/matcher.js';
import { CATALOG_SYNONYMS, DEFAULT_CATALOG_SYNONYMS, synonymTable } from '../../dist/core/search/catalogSynonyms.js';
import { CATALOG_SYNONYM_DEFAULT, rankTools } from '../../dist/core/search/catalogSearch.js';
import { freshDeps } from '../api/support.mjs';

/** A synthetic index entry, every field empty but the ones a case sets. */
function entry(/** @type {string} */ id, /** @type {string} */ label, /** @type {string[]} */ descriptions = []) {
  return {
    kind: /** @type {const} */ ('setting'),
    id,
    area: '',
    areaLabel: '',
    subgroup: '',
    label,
    current: '',
    valueLabels: [],
    keywords: [],
    areaKeywords: [],
    otherLabel: '',
    descriptions,
    keyWords: id.split('_'),
    route: '',
  };
}

// --- 1. The matcher -------------------------------------------------------------------------------------------

test('queryGroups without a table is queryTokens, one alternative per token', () => {
  for (const q of ['QR bill', 'wo die details', 'die', 'Kontoauszug importieren', '']) {
    assert.deepEqual(queryGroups(q), queryTokens(q).map((t) => [[t]]), q);
    assert.deepEqual(queryGroups(q, new Map()), queryTokens(q).map((t) => [[t]]), q);
  }
});

test('queryGroups: the longest phrase key wins, its own words stay an alternative, stop words are left out', () => {
  const table = synonymTable([
    { terms: ['relevé bancaire'], means: ['bank statement'] },
    { terms: ['relevé'], means: ['statement'] },
    { terms: ['note de crédit'], means: ['credit note'] },
  ]);
  assert.deepEqual(queryGroups('Relevé bancaire', table), [[['releve', 'bancaire'], ['bank', 'statement']]]);
  assert.deepEqual(queryGroups('relevé détaillé', table), [[['releve'], ['statement']], [['detaille']]]);
  // "de" is not a stop word, "the" is: the phrase keeps the words it was typed with.
  assert.deepEqual(queryGroups('the note de crédit', table), [[['note', 'de', 'credit'], ['credit', 'note']]]);
});

test('searchSettings with synonyms: an alternative matches only when every word does; the typed word still counts', () => {
  const index = [entry('import_bank_statement', 'import bank statement'), entry('income_statement', 'income statement'), entry('releve_tool', 'releve tool')];
  const table = synonymTable([{ terms: ['Kontoauszug'], means: ['bank statement'] }, { terms: ['relevé'], means: ['statement'] }]);
  assert.deepEqual(searchSettings(index, 'Kontoauszug').map((h) => h.entry.id), [], 'no table: no hit');
  assert.deepEqual(searchSettings(index, 'Kontoauszug', { synonyms: table }).map((h) => h.entry.id), ['import_bank_statement'], 'both words of the alternative');
  assert.deepEqual(
    searchSettings(index, 'relevé', { synonyms: table }).map((h) => h.entry.id).sort(),
    ['import_bank_statement', 'income_statement', 'releve_tool'],
    'the alternative and the typed word',
  );
});

// --- 2. The table ---------------------------------------------------------------------------------------------

test('synonymTable refuses a term listed twice, also when two spellings fold to one key', () => {
  assert.throws(() => synonymTable([{ terms: ['Kontoauszüge'], means: ['a'] }, { terms: ['Kontoauszuege'], means: ['b'] }]), /listed twice/);
  assert.ok(DEFAULT_CATALOG_SYNONYMS.size > 100, `the default table is real (${DEFAULT_CATALOG_SYNONYMS.size} keys)`);
  assert.ok(CATALOG_SYNONYMS.every((r) => r.terms.length > 0 && r.means.length > 0));
});

/** English words a key must never be: a key adds alternatives to English queries too. */
const ENGLISH_GUARD = ['client', 'journal', 'stock', 'article', 'invoice', 'bill', 'statement', 'entry', 'payment', 'project', 'cash', 'asset', 'vat', 'time', 'report', 'rapport', 'order', 'item', 'quote', 'account', 'bank'];

test('no key of the default table is an English word the verbs use', () => {
  const clash = ENGLISH_GUARD.filter((w) => DEFAULT_CATALOG_SYNONYMS.has(w));
  assert.deepEqual(clash, []);
});

// --- 3. English results unchanged ----------------------------------------------------------------------------

/** @type {ReturnType<typeof freshDeps> | undefined} */
let shared;
const deps = () => (shared ??= freshDeps());
test.after(() => shared?.store.close());

/** @param {Record<string, unknown>} input */
const catalog = (input, d = deps()) => /** @type {any} */ (handleRest('get_api_catalog', input, d).body);
const toolHits = (/** @type {any} */ body) => /** @type {{ kind: string, name: string, score: number }[]} */ (body.hits ?? []).filter((h) => h.kind === 'tool');

const ENGLISH = [
  'QR bill', 'invoice', 'bank statement', 'journal entry', 'vat return', 'credit note', 'dunning', 'quote', 'payment batch',
  'vendor bill', 'supplier', 'customer', 'inventory', 'stock', 'payroll', 'expense', 'time', 'close year', 'balance sheet',
  'income statement', 'camt', 'receipt', 'depreciation', 'delivery note', 'purchase order', 'sales order', 'cash register',
  'exchange rate', 'list accounts', 'post entry', 'import camt', 'reverse entry', 'open items', 'settings', 'backup',
];

test('English queries rank exactly as without the synonyms (the default table is on)', () => {
  assert.equal(CATALOG_SYNONYM_DEFAULT, 'on', 'the measurement is of the default');
  for (const q of ENGLISH) {
    const on = toolHits(catalog({ query: q }));
    const off = toolHits(catalog({ query: q, synonyms: 'off' }));
    assert.ok(on.length > 0, `${q}: finds something`);
    assert.deepEqual(on, off, q);
  }
});

test('every tool name typed as a query ranks the same with the synonyms on, unless a word of it is a synonym key', () => {
  const rows = /** @type {{ name: string, summary: string }[]} */ (
    Object.values(catalog({}).openapi.paths).flatMap((p) => Object.values(/** @type {object} */ (p)).map((op) => ({ name: op.operationId, summary: op.summary ?? '' })))
  ).filter((r) => typeof r.name === 'string');
  assert.ok(rows.length > 500, `the catalog is real (${rows.length})`);
  let ran = 0;
  for (const [i, row] of rows.entries()) {
    if (i % 7 !== 0) continue; // a seventh of the surface keeps the suite fast; the sample moves with the catalog
    const q = row.name.replace(/_/g, ' ');
    if (queryGroups(q, DEFAULT_CATALOG_SYNONYMS).some((g) => g.length > 1)) continue;
    ran += 1;
    const names = (/** @type {'on' | 'off'} */ s) => rankTools(rows, q, { match: 'ranked', typos: 'one', synonyms: s }).map((h) => `${h.row.name}:${h.score}`);
    assert.deepEqual(names('on'), names('off'), q);
  }
  assert.ok(ran > 50, `ran ${ran}`);
});

// --- 4. Through the real verb ---------------------------------------------------------------------------------

/** term -> verbs of which at least one must be among the first ten tool hits. */
const MARKET = {
  'QR-Rechnung': ['match_qr_payment', 'apply_qr_match', 'issue_invoice'],
  Kontoauszug: ['import_camt', 'import_bank_statement', 'list_bank_statements'],
  Lieferantenrechnung: ['create_vendor_bill', 'post_vendor_bill', 'list_vendor_bills'],
  Rechnung: ['issue_invoice', 'send_invoice', 'create_vendor_bill'],
  Offerte: ['quotes_create', 'quotes_send'],
  Gutschrift: ['create_credit_note', 'issue_credit_note', 'create_vendor_credit'],
  Mahnung: ['propose_dunning_run', 'issue_dunning_run', 'get_dunning_config'],
  Zahlungsauftrag: ['create_payment_batch', 'generate_pain001', 'payment_batch_transmit'],
  Buchung: ['post_entry', 'reverse_entry'],
  Beleg: ['receipt_record', 'attach_receipt', 'assign_beleg'],
  'MWST-Abrechnung': ['vat_return', 'vat_settlement_post', 'vat_settlement_preview'],
  Kreditor: ['create_vendor_bill', 'vendor_aging', 'list_vendor_bills', 'vendor_spend'],
  Debitor: ['customer_balance', 'list_open_items', 'aging_report'],
  Lager: ['stock_on_hand', 'inventory_balance', 'stock_move'],
  Zeiterfassung: ['time_start', 'time_log'],
  Kontenplan: ['create_account', 'list_accounts', 'update_account'],
  Spesen: ['expense_claim_create', 'expense_line_upsert'],
  Lohnabrechnung: ['payroll_settlement_post', 'payroll_year', 'payroll_net_pay'],
  Jahresabschluss: ['close_year'],
  Bilanz: ['balance_sheet'],
  Erfolgsrechnung: ['income_statement'],
  'facture QR': ['match_qr_payment', 'apply_qr_match', 'issue_invoice'],
  facture: ['issue_invoice', 'send_invoice'],
  'relevé bancaire': ['import_camt', 'import_bank_statement', 'list_bank_statements'],
  devis: ['quotes_create', 'quotes_send'],
  'note de crédit': ['create_credit_note', 'issue_credit_note'],
  rappel: ['propose_dunning_run', 'issue_dunning_run', 'get_dunning_config'],
  TVA: ['vat_return', 'vat_config', 'vat_codes'],
  fournisseur: ['vendor_aging', 'create_vendor_bill', 'supplier_price_list'],
  'plan comptable': ['create_account', 'list_accounts', 'update_account'],
};

test('every market term finds a correct verb among the first ten tool hits', () => {
  const failed = [];
  for (const [q, want] of Object.entries(MARKET)) {
    const top = toolHits(catalog({ query: q })).slice(0, 10).map((h) => h.name);
    if (!want.some((w) => top.includes(w))) failed.push(`${q}: ${top.join(', ')}`);
  }
  assert.deepEqual(failed, []);
});

test('"QR-Rechnung" returns five QR verbs or more, first; with the synonyms off it does not', () => {
  const summaries = new Map(
    Object.values(catalog({}).openapi.paths).flatMap((p) => Object.values(/** @type {object} */ (p)).map((op) => [op.operationId, `${op.operationId} ${op.summary ?? ''}`.toLowerCase()])),
  );
  const qr = (/** @type {string} */ name) => /qr/.test(summaries.get(name) ?? '');
  const on = toolHits(catalog({ query: 'QR-Rechnung' }));
  assert.ok(on.length >= 5, `${on.length} hits`);
  assert.ok(on.slice(0, 5).every((h) => qr(h.name)), on.slice(0, 5).map((h) => h.name).join(', '));
  const off = toolHits(catalog({ query: 'QR-Rechnung', synonyms: 'off' }));
  assert.ok(off.filter((h) => qr(h.name)).length < 5, `off: ${off.map((h) => h.name).join(', ')}`);
});

test('synonyms: the default is on, a call may turn it off, a bad value is refused, and no tenant is taken', () => {
  const on = toolHits(catalog({ query: 'Kontoauszug' }));
  const off = toolHits(catalog({ query: 'Kontoauszug', synonyms: 'off' }));
  assert.notDeepEqual(on, off, 'the table changes this query');
  assert.deepEqual(toolHits(catalog({ query: 'Kontoauszug', synonyms: 'on' })), on, 'on is the default');
  assert.ok(on.some((h) => h.name === 'import_camt') && !off.some((h) => h.name === 'import_camt'));
  assert.equal(catalog({ query: 'x', synonyms: 'maybe' }).error, 'invalid_input');
  // all_words is the pre-R8 rule and stays exactly that.
  assert.deepEqual(toolHits(catalog({ query: 'Kontoauszug', match: 'all_words' })), toolHits(catalog({ query: 'Kontoauszug', match: 'all_words', synonyms: 'off' })));
  const props = Object.keys(catalog({ names: ['get_api_catalog'] }).openapi.paths['/api/get_api_catalog'].post.requestBody.content['application/json'].schema.properties);
  assert.ok(props.includes('synonyms') && !props.includes('workspaceId'), props.join(','));
});
