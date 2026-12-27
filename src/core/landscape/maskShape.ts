/**
 * D253 rebuild (01.12.2026): A MASKED COPY KEEPS A VALUE ONLY WHEN IT HAS THE SHAPE ITS COLUMN DECLARES.
 *
 * The design (`docs/planning/d253-rebuild-design.md`) answers the cause three critics named: a column kept because
 * of its NAME is an assertion about its VALUE that nothing checks (`bank_statement.content_hash` is a plain join of
 * payer names and amounts, `bank_txn.entry_key` embeds the bank reference, `bank_standard.counterparty_key` is
 * `name:<name>`, an idempotency key is whatever a caller sent). Here:
 *
 *   1. every TEXT and BLOB column of every TILL table resolves to ONE class (`columnClass`): an explicit entry, a
 *      `CHECK (col IN (...))` literal set, a name rule PROPOSING a shape, or `text`. A name never keeps a value;
 *   2. every value is checked against its class's shape (`SHAPES`); a value that does not match is replaced
 *      (format-preserving for ids, references, codes and enums, so the copy still parses) and counted per column;
 *   3. derived keys are re-derived from the masked facts (`entry_key`, `counterparty_key`, QR and SCOR references,
 *      the audit chain), digests and opaque keys re-keyed under the copy's secret salt;
 *   4. every other text is replaced: a whole IBAN, e-mail, UID or AHV number by its family's fake, a JSON document
 *      walked leaf by leaf, anything else by a redaction token.
 *
 * v2 (paper critic round 1): a WORD is kept only from the engine vocabulary (`engineVocabulary.ts`: the string
 * literals of the engine's compiled code, the schema's CHECK literals, the settings registry), never because it has
 * a word's shape; a replaced id, reference or code is a fixed-length token (nothing of its length survives); a
 * structured key is kept only when every part is structural.
 *
 * Runs on the throwaway building file of a copy with the immutability triggers suspended (`copy.ts`), after the
 * restore and before the secret floor, the re-gate and the file rebuild.
 */

import type Database from 'better-sqlite3';

import { tillTables } from '../store/schemaShape.js';
import { normalisedName } from '../banking/bankProposals.js';
import { buildQrrReference, buildScorReference } from '../sales/qrbill.js';
import { ITEM_HISTORY_GROUPS } from '../sales/itemHistory.js';
import { KMU_CORE_SEED } from '../accounts/kmuSeed.js';
import { DEFAULT_TAX_CODES } from '../vat/enums.js';
import { auditCanonicalRow, auditHashRow, AUDIT_GENESIS_PREV } from '../ledger/auditLog.js';
import { ibanIsValid, type Cell, type Pseudonyms } from './pseudonyms.js';
import type { StoredFilesPolicy } from './maskPolicy.js';
import { parseWorkDays, unreadableHoliday } from '../payroll/absenceDays.js';
import { asWritten, fixedPattern, textPattern } from '../text/pattern.js';

// --- shapes --------------------------------------------------------------------------------------------------------

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
/** An engine id (`<prefix>_<uuid>`), a test id (`<prefix>_<n>`), or a bare uuid. */
const ID_RE = fixedPattern(`^(?:[a-z][a-z0-9]*(?:_[a-z0-9]+)*_(?:${UUID}|\\d{1,9})|${UUID})$`);
const TIME_RES = [
  /^\d{4}-\d{2}-\d{2}$/,
  /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?$/,
  /^\d{4}(?:-\d{2})?$/,
  /^\d{4}-(?:Q[1-4]|H[12]|W\d{2}|M\d{2}|Y)$/,
];
const DECIMAL_RE = /^-?\d{1,18}(?:\.\d{1,12})?$/;
const CURRENCY_RE = /^[A-Z]{3}$/;
/**
 * A document number as the numbering engine writes it: a prefix of up to six capitals and up to eight digits, or a
 * bare counter of up to six digits, then at most two more digit groups (`RE-2026-0001`, `2026-0001`, `42`). A bare
 * long digit run (a phone number) or four groups (a formatted AHV number) is no document number.
 */
const DOC_NUMBER_RE = /^(?:[A-Z]{1,6}[-/.]?\d{1,8}|\d{1,6})(?:[-/.]\d{1,8}){0,2}$/;
/** The numbering engine's own number columns (security review: a `*_number` NAME proves nothing). */
const DOC_NUMBER_COLUMNS: ReadonlySet<string> = new Set([
  'asset.number', 'cash_voucher_sale.number', 'delivery_note.number', 'document.number', 'dunning_item.number',
  'expense_claim.number', 'goods_receipt_doc.number', 'journal_entry_number.number', 'journal_number_withheld.number',
  'landed_cost_voucher.number', 'lot.number', 'purchase_order.number', 'requisition.number', 'sales_order.number',
  'serial.number', 'supplier_return.number',
]);
const ACCOUNT_NO_RE = /^\d{1,10}$/;
const LOWER_HEX_RE = /^[0-9a-f]{16,}$/;
const UPPER_HEX_RE = /^[0-9A-F]{16,}$/;

const isId = (v: string): boolean => ID_RE.test(v);
const isTime = (v: string): boolean => TIME_RES.some((r) => r.test(v));
/** `workspace.fiscal_year_start` is a month and a day (`04-01`). Written over with a date, the copy had no fiscal year and no Bilanz. */
const isYearStart = (where: string, v: string): boolean => /(^|\.)fiscal_year_start$/.test(where) && /^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(v);
/** Month numbers, comma separated: `1,4,12`. */
const isMonths = (v: string): boolean => /^(1[0-2]|[1-9])(,(1[0-2]|[1-9]))*$/.test(v);
const isDecimal = (v: string): boolean => DECIMAL_RE.test(v);
/** A small counter or ordinal: up to six digits (an AHV, phone, account or case number is longer). */
const isSmallInt = (v: string): boolean => /^\d{1,6}$/.test(v);

/** IBAN, e-mail, UID and AHV number, recognised when they are the WHOLE value. */
const IBAN_RE = /^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/;
const EMAIL_RE = /^[^\s@<>"]{1,64}@[^\s@<>"][^\s@<>".]*\.[^\s@<>"]{2,}$/;
const UID_RE = /^CHE-?\d{3}\.?\d{3}\.?\d{3}(?:\s+(?:MWST|TVA|IVA))?$/i;
const AHV_RE = /^756\.?\d{4}\.?\d{4}\.?\d{2}$/;
/** A QR reference: 27 digits, the last the mod-10 recursive check digit. */
const QRR_RE = /^\d{27}$/;
/** A SCOR (ISO 11649) creditor reference. */
const SCOR_RE = /^RF\d{2}[A-Z0-9]{1,21}$/;

// --- classes -------------------------------------------------------------------------------------------------------

export type PiiFamily =
  | 'name'
  | 'email'
  | 'street'
  | 'house'
  | 'zip'
  | 'town'
  | 'country'
  | 'line'
  | 'address'
  | 'iban'
  | 'uid'
  | 'mwst'
  | 'ahv'
  | 'phone'
  | 'domain'
  | 'birth_date';

export type DerivedHandler =
  | 'entry_key'
  | 'counterparty_key'
  | 'reference_value'
  | 'audit_hash'
  | 'account_name'
  | 'tax_code_label'
  | 'payroll_profile'
  | 'personnel_number'
  | 'denominations'
  | 'dunning_edit'
  | 'id_or_text';

export type ColumnClass =
  | { readonly kind: 'id' | 'ref' | 'skey' | 'time' | 'decimal' | 'currency' | 'code' | 'doc_number' | 'account_no' | 'actor' | 'digest' | 'opaque_key' | 'json' | 'text' | 'file_name' | 'months' }
  | { readonly kind: 'enum'; readonly literals: ReadonlySet<string> | null }
  | { readonly kind: 'pii'; readonly family: PiiFamily }
  | { readonly kind: 'derived'; readonly handler: DerivedHandler }
  | { readonly kind: 'file' }
  | { readonly kind: 'number' };

const c = (kind: Exclude<ColumnClass['kind'], 'enum' | 'pii' | 'derived' | 'file' | 'number'>): ColumnClass => ({ kind }) as ColumnClass;
const pii = (family: PiiFamily): ColumnClass => ({ kind: 'pii', family });
const derived = (handler: DerivedHandler): ColumnClass => ({ kind: 'derived', handler });
const ENUM: ColumnClass = { kind: 'enum', literals: null };

/**
 * EXPLICIT COLUMNS: what a name rule would get wrong, each with its reason in the comment beside it. A column named
 * here is resolved here, before the CHECK literals and the name rules.
 */
const EXPLICIT: ReadonlyMap<string, ColumnClass> = new Map<string, ColumnClass>([
  // Persons and companies (the families keep a fake readable and, under value keying, one fake per real value).
  ['contact.name', pii('name')],
  ['contact.address_street', pii('street')],
  ['contact.address_house_no', pii('house')],
  ['contact.address_zip', pii('zip')],
  ['contact.address_city', pii('town')],
  ['contact.address_country', pii('country')],
  ['contact.vat_number', pii('mwst')],
  ['employee.ahv_nr', pii('ahv')],
  ['workspace.uid', pii('uid')],
  ['workspace.mwst_no', pii('mwst')],
  ['workspace.creditor_address', c('json')], // the JSON `{street, buildingNo, zip, town, country}` the engine parses
  ['warehouse.address_line1', pii('line')],
  ['warehouse.address_line2', pii('line')],
  ['warehouse.postal_code', pii('zip')],
  ['warehouse.city', pii('town')],
  ['sales_order.delivery_address', pii('address')],
  ['purchase_order.deliver_to_text', pii('address')],
  ['po_price_statement.who', pii('name')], // whose word a price is, as somebody wrote it down
  ['pos_sale.buyer_address', pii('address')],
  ['mail_account.address', pii('email')],
  ['mail_message.from_address', pii('email')],
  ['mail_message.to_address', pii('email')],
  ['pos_receipt_email.recipient', pii('email')],
  ['purchase_order.mailed_to', pii('email')],
  ['sales_order.confirmation_sent_to', pii('email')],
  ['shop_channel.store_domain', pii('domain')],
  ['shop_paste_session.store_domain', pii('domain')],
  ['expense_line.merchant_vat_no', pii('mwst')],
  ['ebics_connection.user_id_ebics', c('text')], // the EBICS user id of a person at the bank
  // A10 US-A10.33: what a set of lines is called is a text, not a person; the article's unit reads like `item.unit`.
  ['line_set.name', c('text')],
  ['line_set_row.stock_unit', ENUM],
  // A10 US-A10.34: the words of an issued document, before and after.
  ['document_issued_change.old_value', c('text')],
  ['document_issued_change.new_value', c('text')],
  ['document_issued_change.field', ENUM],
  // Derived keys, re-derived from the masked facts.
  ['bank_txn.entry_key', derived('entry_key')],
  ['bank_standard.counterparty_key', derived('counterparty_key')],
  ['settlement_payout_rule.counterparty_key', derived('counterparty_key')],
  ['bank_txn.reference_value', derived('reference_value')],
  ['payment.reference_value', derived('reference_value')],
  ['payment_batch_item.reference_value', derived('reference_value')],
  ['reconciliation_match.reference_value', derived('reference_value')],
  ['vendor_bill.payment_reference', derived('reference_value')],
  ['bill_series.payment_reference', derived('reference_value')],
  ['document_snapshot.qr_reference', derived('reference_value')],
  ['document_snapshot.qrr_reference', derived('reference_value')],
  ['document_snapshot.scor_reference', derived('reference_value')],
  ['audit_log.hash', derived('audit_hash')],
  ['audit_log.prev_hash', derived('audit_hash')],
  ['audit_head.head_hash', derived('audit_hash')],
  // D253 item 6: a name a person added or changed is masked, the seeded KMU chart and tax codes stay.
  ['account.name', derived('account_name')],
  ['tax_code.label', derived('tax_code_label')],
  // An opaque digest of something the copy replaces: re-keyed (model_decision.input_sha256 as before D253).
  ['bank_statement.content_hash', c('digest')],
  ['captures.bill_identity', c('digest')],
  ['bank_statement.fill_proof', c('digest')],
  // Keys the ENGINE reads by name (a setting key, a field key): words of its own vocabulary, checked as enums.
  ['workspace_setting.key', ENUM],
  ['workspace_setting_change.key', ENUM],
  ['person_pref.key', ENUM],
  ['person_workspace_pref.key', ENUM],
  ['custom_field_def.key', ENUM],
  ['capture_fields.key', ENUM],
  ['asset_depreciation_method_setting.method_key', ENUM],
  ['dunning_config.template_key', ENUM],
  ['inbox_item.summary_i18n_key', ENUM],
  ['audit_log.action', ENUM], // a verb; any text after it fails the shape and is substituted
  ['audit_log.entity_kind', ENUM],
  // D00 US-D00.25: the item history's own references, kept consistent with its `id`.
  ['item_history.change_set', c('id')],
  // A column name of `item`, written by the engine's own trigger: the known columns stay, anything else is replaced.
  ['item_history.field', { kind: 'enum', literals: new Set<string>(Object.values(ITEM_HISTORY_GROUPS).flat()) }],
  ['item_history.restores', c('id')],
  // D343: when a record left its customer. Masked as prose it would sort after every date, and an erasure in the copy would
  // ask the wrong customer.
  ['customer_record_was.until', c('time')],
  // The account number the chart is keyed on (digits, a fake would break every lookup by number).
  ['account.number', c('account_no')],
  // Code critic r1 minor 1: engine codes a name rule would misread (`*domain` is a web domain, `*digest` a hash).
  ['bank_txn.btc_domain', ENUM],
  ['bank_txn_fact.btc_domain', ENUM],
  ['notification_pref.digest', ENUM],
  // A lock note of the autopilot is told from a decision by this one word (`autobookLockNoteSql`, in two unique indexes):
  // masked, a line noted while its month was locked and booked later would count as decided twice. In `detail` (older
  // books) only that word stays, everything else there is replaced.
  ['autobook_run.reason', ENUM],
  ['autobook_run.detail', { kind: 'enum', literals: new Set(['period_locked']) }],
  // US-A07.33: what makes a month FILED or a year CLOSED is the word in `reason`; masked, a copy's filed VAT periods read as
  // open. Only the two words TILL writes itself stay (`SEALED_LOCK_REASONS`), a person's note is replaced.
  ['period_lock.reason', { kind: 'enum', literals: new Set(['vat_filed', 'year_close']) }],
  ['period_lock.vat_reductions_line', ENUM],
  // Code critic r1 minor 4: a personnel number is the person's, as inside the profile JSON.
  ['payroll_profile.personnel_number', derived('personnel_number')],
  // Paper critic B2: the payroll profile JSON, field by field (`PROFILE_FIELDS`).
  ['payroll_profile.data', derived('payroll_profile')],
  // Paper critic B1: the counted notes and coins, counts scaled with the money factor.
  ['cash_count.denominations_json', derived('denominations')],
  // D344: what a change on a reminder run says depends on its kind: a level, a fee in Rappen, typed words or an item (JSON).
  ['dunning_run_edit.old_value', derived('dunning_edit')],
  ['dunning_run_edit.new_value', derived('dunning_edit')],
  // D04 §4.11: the engine's words of a price rule (whom and what it names, how its scale counts) and the day of a stop
  // that waits. A named value is an id, or a segment or group somebody typed, masked as the item's own column is.
  ['price_rule.version_of', c('id')],
  ['price_rule.close_last_day', c('time')],
  // G22 §13: replaced, a company's own step would never be asked again, and the month would close without it.
  ['checklist_own_step.from_day', c('time')],
  ['checklist_own_step.months', c('months')],
  ['price_rule_axis.side', ENUM],
  ['price_rule_axis.axis', ENUM],
  ['price_rule_axis.value', derived('id_or_text')],
  ['price_rule_scale.of', ENUM],
  // File names keep their extension, nothing else.
  ['stored_file.filename', c('file_name')],
  ['stored_file_pending.filename', c('file_name')],
]);

/** Name rules, in order: the first match PROPOSES a class; its shape is checked on every value. */
const NAME_RULES: readonly { readonly re: RegExp; readonly cls: ColumnClass }[] = [
  // Personal families first, so `payer_name` is a name before `_name` could be anything else.
  { re: /iban/, cls: pii('iban') },
  { re: /ahv/, cls: pii('ahv') },
  { re: /e_?mail|_email$/, cls: pii('email') },
  { re: /phone|mobile|(^|_)fax$/, cls: pii('phone') },
  { re: /birth/, cls: pii('birth_date') },
  { re: /(^|_)uid$|vat_no$|vat_number$|mwst_no$/, cls: pii('mwst') },
  { re: /street/, cls: pii('street') },
  { re: /house_no|building_no/, cls: pii('house') },
  { re: /(^|_)zip$|postal_code|postcode/, cls: pii('zip') },
  { re: /(^|_)(city|town|municipality)$/, cls: pii('town') },
  { re: /address/, cls: pii('address') },
  { re: /(^|_)domain$/, cls: pii('domain') },
  { re: /(^|_)(name|first_name|last_name|payee_name|merchant|counterparty|party|buyer_name|holder|external_party|venue|store_name)$|_name$/, cls: pii('name') },
  // Structure.
  { re: /^id$|_id$/, cls: c('id') },
  { re: /_ids(_json)?$/, cls: c('json') },
  { re: /sha256$|(^|_)hash(es)?$|_hashes_json$|digest$|fingerprint$|signature$|_pin$|(^|_)secret$/, cls: c('digest') },
  // Paper critic M5: only idempotency keys are opaque (re-keyed whole); every other key is kept when structural.
  { re: /idempotency_key$|caller_key$|(^|_)token$/, cls: c('opaque_key') },
  { re: /(^|_)key$/, cls: c('skey') },
  { re: /_at$|^at$|_date$|^date$|_on$|_until$|^(valid_from|valid_to|effective_from|range_from|range_to|period_from|period_to|interest_from|paused_from|skip_through|day_to|from_period|last_period_before|last_depreciation_period|effective_period|freeze_start|freeze_end|horizon_end|minimum_term_end|supply_period_end|cre_dt_tm|wage_month|run_month|tax_period|fiscal_year_start|business_day|as_of|since|year|day|reversed_day|month|period|period_start|period_end|period_key|worked_period_key)$/, cls: c('time') },
  { re: /currency$/, cls: c('currency') },
  { re: /(^|_)(rate|fx_rate|fx_effective_rate|purchase_fx_rate|rate_basis|threshold|review_threshold|confidence|cap|quantity|qty)$/, cls: c('decimal') },
  { re: /^(actor|seat|run_as|reviewer|owner)$|_by$|_seat$|_actor$/, cls: c('actor') },
  { re: /_ref$|^ref$|reference$|_reference_kind$/, cls: c('ref') },
  {
    re: /^(status|kind|state|type|mode|method|direction|outcome|role|locale|lang|language|format|channel|unit|uom|tender|level|scope|basis|timing|op|decision|origin|source|consumption|resolution|cause|ownership|depth|interval|urgency|via|action|verb|field|event|trigger_event|provider|adapter|decoder|capability|reserved|half_day|credit_debit|classification|incoterm|phase|step|cadence|category|purpose|mime|data_class|consumer|contingency|layout|segment|dimension|every|optimality|overuse|intent|carrier|ship_via|delivered_via|charge_bearer|pdfa_profile|bc_function|vat_accounting|vat_class|estv_class|lohnausweis_class|legal_form|signature_level|retention_source|fee_timing|billing_timing|posting_granularity|indexation|dial_capability|required_capability|action_tool|source_system|source_processor|source_adapter|btc_domain|btc_family|btc_sub_family|z_series)$|_(kind|kinds|status|mode|method|type|class|policy|timing|rule|basis|granularity|level|scope|unit|profile|function|capability|tool|event|bearer|origin|source|state|reason_code)$/,
    cls: ENUM,
  },
  { re: /account_number$|account_no$/, cls: c('account_no') },
  { re: /(^|_)(number|no|nb|code|codes|sku|series|display|form_line|esa_form_line|barcode|electronic_seq_nb|version|api_version|contract_version|protocol_version|till_version|compat_range)$/, cls: c('code') },
  { re: /json$|_snapshot$|(^|_)(payload|data|params|summary_params|filters|options|changes|items|entries|results|figures|counts|columns|column_map|controls|permissions|scopes|roles|requires|capabilities|enabled_methods|month_amounts|recurrence|recurrence_rule|monthly_rule|schedule|segments|tags|warnings|evaluation_snapshot|override_deviations|conflict_resolutions|skip_requests|last_pushed_fields|line_item_columns|key_params|btf_params|charges_records|bill_control|accepted_selection|index_proposal|pending_change|style_card|footer_i18n|locale_pack|table_manifest|fill_proof|condition|coverage)$/, cls: c('json') },
];

/** The literals of `CHECK (col IN ('a', 'b'))` in a table's SQL, or null when it has none. */
function checkLiterals(tableSql: string, column: string): ReadonlySet<string> | null {
  const re = textPattern(`(?:^|[^A-Za-z0-9_"])"?${asWritten(column)}"?\\s+IN\\s*\\(([^)]*)\\)`, 'i');
  const m = re.exec(tableSql);
  if (m === null) return null;
  const lits = [...(m[1] as string).matchAll(/'((?:[^']|'')*)'/g)].map((x) => (x[1] as string).replace(/''/g, "'"));
  return lits.length > 0 ? new Set(lits) : null;
}

/** THE ONE RESOLVER: the class of `table.column` (declared type `type`) inside a table whose SQL is `tableSql`. */
export function columnClass(table: string, column: string, type: string, tableSql: string): ColumnClass {
  if (/BLOB/i.test(type)) return { kind: 'file' };
  if (!/TEXT|CHAR|CLOB/i.test(type) && type.trim() !== '') return { kind: 'number' };
  const explicit = EXPLICIT.get(`${table}.${column}`);
  if (explicit !== undefined) return explicit;
  if (DOC_NUMBER_COLUMNS.has(`${table}.${column}`)) return c('doc_number');
  const lits = checkLiterals(tableSql, column);
  if (lits !== null) return { kind: 'enum', literals: lits };
  for (const rule of NAME_RULES) if (rule.re.test(column)) return rule.cls;
  return c('text');
}

// --- the masker ----------------------------------------------------------------------------------------------------

export interface ShapeMaskOptions {
  readonly level: 'pseudonymize' | 'structure_synthetic';
  /** The workspaces to mask (empty = every workspace, an instance copy). */
  readonly workspaceIds: readonly string[];
  readonly pseudonyms: Pseudonyms;
  readonly storedFiles: StoredFilesPolicy;
  /** The secret money factor of this copy (1 when amounts are kept). Scales amounts inside text and JSON. */
  readonly amountFactor: number;
  /** The words a copy keeps in a word-shaped position (`engineVocabulary.ts copyVocabulary`). */
  readonly vocabulary: ReadonlySet<string>;
  /** The JSON keys a copy keeps (`engineVocabulary.ts engineIdentifiers`); the vocabulary when omitted. */
  readonly keyVocabulary?: ReadonlySet<string> | undefined;
  /** The scope clause of a table (`sanitize.ts workspaceScope`), passed in to keep one source of truth. */
  readonly scopeOf: (table: string) => { clause: string; params: unknown[] };
}

export interface ShapeMaskSummary {
  cellsMasked: number;
  ibansReplaced: number;
  filesDropped: number;
  auditChainsResealed: number;
  /** Values that did not match the shape their column declares, per `table.column` (names only, never values). */
  shapeMismatches: Record<string, number>;
}

/** The seeded KMU chart (number -> name) and the seeded tax codes (code -> label), item 6. */
const SEED_ACCOUNT_NAMES: ReadonlyMap<string, string> = new Map(KMU_CORE_SEED.map((a) => [a.number, a.name]));
const SEED_TAX_LABELS: ReadonlyMap<string, string> = new Map(DEFAULT_TAX_CODES.map((t) => [t.code, t.label]));

/** JSON keys that name a personal family (camelCase or snake_case, matched on the lowercased key). */
const JSON_KEY_FAMILIES: readonly { readonly re: RegExp; readonly family: PiiFamily | 'text' | 'qst' }[] = [
  { re: /iban/, family: 'iban' },
  { re: /ahv/, family: 'ahv' },
  { re: /tariffcode|tariff_code/, family: 'qst' },
  { re: /e_?mail/, family: 'email' },
  { re: /phone|mobile/, family: 'phone' },
  { re: /birth/, family: 'birth_date' },
  { re: /^(uid|mwstno|mwst_no|vatno|vat_no|vatnumber|vat_number)$/, family: 'mwst' },
  { re: /street/, family: 'street' },
  { re: /^(houseno|house_no|buildingno|building_no)$/, family: 'house' },
  { re: /^(zip|postalcode|postal_code|postcode|plz)$/, family: 'zip' },
  { re: /^(town|city|municipality|residencemunicipality|residence_municipality|workplace|place)$/, family: 'town' },
  { re: /address|^lines?$/, family: 'address' },
  { re: /domain|website|url$/, family: 'domain' },
  { re: /(^|_)(name|firstname|first_name|lastname|last_name|payee|payeename|payer|payername|counterparty|party|buyer|buyername|merchant|holder|recipient|creditor|debtor|vendor|customer|label|title)$|name$/, family: 'name' },
  { re: /text|note|memo|comment|description|reason|remark|message|subject|body|purpose|guests|dealref|deal_ref|personnel/, family: 'text' },
];
/** JSON keys whose string value is an engine word (an enum) or a code. */
const JSON_ENUM_KEY = /(^|_)(status|kind|type|mode|method|rule|scope|level|source|origin|state|direction|locale|lang|language|format|channel|unit|tender|op|action|verb|event|role|policy|timing|basis|outcome|decision|cause|resolution|reason_code|code|currency|tax_code|taxcode|formline|form_line|canton|nationality|permit|country|reference_type|referencetype|version)$|(Kind|Mode|Status|Type|Rule|Scope|Level|Source|Origin|State|Code|Currency|Policy|Timing|Basis|Version)$/;
/** JSON keys whose decimal string is a rate or a quantity: kept. */
const JSON_QUANTITY_KEY = /(rate|ratio|percent|pct|bp|quantity|qty|hours|days|weeks|factor|share)$/i;
/** JSON keys whose number (or decimal string) is an amount: scaled at `structure_synthetic`. */
const JSON_AMOUNT_KEY = /(minor|_minor|rappen)$|^(amount|total|net|gross|tax|vat|balance|subtotal|price|fee)$|(Amount|Total|Minor)$/i;

export class ShapeMasker {
  readonly summary: ShapeMaskSummary = { cellsMasked: 0, ibansReplaced: 0, filesDropped: 0, auditChainsResealed: 0, shapeMismatches: {} };
  private readonly p: Pseudonyms;
  private readonly factor: number;
  private readonly vocab: ReadonlySet<string>;
  private readonly keys: ReadonlySet<string>;

  constructor(opts: ShapeMaskOptions) {
    this.p = opts.pseudonyms;
    this.factor = opts.amountFactor;
    this.vocab = opts.vocabulary;
    this.keys = opts.keyVocabulary ?? opts.vocabulary;
  }

  private mismatch(where: string): void {
    this.summary.shapeMismatches[where] = (this.summary.shapeMismatches[where] ?? 0) + 1;
  }

  /** A word of the engine (the vocabulary, exact case), never a word because of its shape. */
  isWord(v: string): boolean {
    return this.vocab.has(v);
  }

  /** A JSON key the engine names: one of its words, or an identifier of its code (a property it reads or writes). */
  isKeyWord(k: string): boolean {
    return this.vocab.has(k) || this.keys.has(k);
  }

  /** An engine id: the id shape AND a prefix the engine itself mints (`frei_42` is not one). */
  isEngineId(v: string): boolean {
    if (!isId(v)) return false;
    const m = /^(.*)_(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\d{1,9})$/.exec(v);
    return m === null || this.isWord(m[1] as string) || this.isWord(`${m[1] as string}_`) || (m[1] as string) === 'ext';
  }

  /**
   * The references of the copy's OWN documents and reminders, real -> rebuilt from the masked number (paper critic
   * r2): a QR or SCOR reference is kept only as `buildQrrReference(n)` / `buildScorReference(n)` of such a number.
   */
  private readonly ownRefs = new Map<string, Map<string, string>>();
  /** The workspace of the row being masked (§H-TENANT: a reference matches only its own book's numbers). */
  currentWorkspace: string | null = null;

  registerNumber(workspaceId: string, real: string, masked: string): void {
    let refs = this.ownRefs.get(workspaceId);
    if (refs === undefined) this.ownRefs.set(workspaceId, (refs = new Map()));
    refs.set(buildQrrReference(real), buildQrrReference(masked));
    refs.set(buildScorReference(real), buildScorReference(masked));
  }

  /**
   * A STRUCTURED value: split on its separators (`: | # ~ /`), every part an id, a time, a short number
   * or an engine word. `2026-05:rule_1` is one; `name:qwerzfrau`, `iban:CH93...`, `RE 7 Muster AG` are not.
   */
  isStructural(v: string): boolean {
    if (v.length > 200) return false;
    // Code critic r1 MAJOR 2: the separators are the design's (`: | # ~ /`), never a space, so a sentence made only
    // of engine words ("Lohn Max Frei Juni") is no structural value.
    const parts = v.split(/[:|#~/]/).filter((part) => part !== '');
    if (parts.length === 0 || !parts.every((part) => this.isEngineId(part) || isTime(part) || isSmallInt(part) || this.isWord(part))) return false;
    // Security review: digits split into small groups are still one long number (`079 123 45 67`, `756/1234/5678/97`):
    // a structural value carries at least one part that is no bare number, and at most six digits in bare numbers.
    const digitParts = parts.filter((part) => /^\d+$/.test(part));
    if (digitParts.length === parts.length) return parts.length === 1;
    return digitParts.join('').length <= 6;
  }

  /** A whole-value personal datum, or undefined. */
  private wholeValueFake(value: string, cell: Cell): string | null | undefined {
    const v = value.trim();
    const compact = v.replace(/\s+/g, '').toUpperCase();
    if (IBAN_RE.test(compact) && ibanIsValid(compact)) {
      this.summary.ibansReplaced += 1;
      return this.p.iban({ ...cell, value: compact });
    }
    if (EMAIL_RE.test(v)) return this.p.email({ ...cell, value: v });
    if (UID_RE.test(v)) return /\s(MWST|TVA|IVA)$/i.test(v) ? this.p.mwst({ ...cell, value: v }) : this.p.uid({ ...cell, value: v });
    if (AHV_RE.test(v)) return this.p.ahv({ ...cell, value: v });
    return undefined;
  }

  /** A personal family's fake. */
  family(family: PiiFamily, cell: Cell): string | null {
    const v = cell.value;
    switch (family) {
      case 'name':
        return this.p.name(cell);
      case 'email':
        return this.p.email(cell);
      case 'street':
        return this.p.street(cell);
      case 'house':
        return this.p.houseNo(cell);
      case 'zip':
        return this.p.zip(cell);
      case 'town':
        return this.p.town(cell);
      case 'country':
        return 'CH';
      case 'line':
        return this.p.streetLine(cell);
      case 'address': {
        const json = parseContainer(v);
        if (json !== undefined) return JSON.stringify(this.walk(json, null, cell));
        return this.p.addressLines(cell);
      }
      case 'iban': {
        this.summary.ibansReplaced += 1;
        return this.p.iban({ ...cell, value: v.replace(/\s+/g, '').toUpperCase() });
      }
      case 'uid':
        return this.p.uid(cell);
      case 'mwst':
        return /\s(MWST|TVA|IVA)$/i.test(v.trim()) ? this.p.mwst(cell) : this.p.uid(cell);
      case 'ahv':
        return this.p.ahv(cell);
      case 'phone':
        return this.p.phone(cell);
      case 'domain':
        return this.p.domain(cell);
      case 'birth_date':
        return this.p.birthDate(cell);
    }
  }

  /** A text value: a whole personal datum gets its fake, JSON is walked, anything else is redacted. */
  text(cell: Cell): string | null {
    const whole = this.wholeValueFake(cell.value, cell);
    if (whole !== undefined) return whole;
    const json = parseContainer(cell.value);
    if (json !== undefined) return JSON.stringify(this.walk(json, null, cell));
    return this.p.text(cell);
  }

  /** A word that is not the engine's: one token per distinct value (value keying), so references to it still join. */
  wordToken(cell: Cell): string {
    return this.p.token('word', cell, 'X', 15);
  }

  /**
   * A reference: one of the copy's own document or reminder references is rebuilt from the masked number (equal to
   * the original when the number is kept, so `documentReferences` still matches); an engine id or a structural value
   * stays; any other QR or SCOR reference is rebuilt from a token with valid check digits; anything else is a token.
   */
  reference(cell: Cell): string {
    const v = cell.value.replace(/\s+/g, '');
    const own = this.currentWorkspace === null ? undefined : this.ownRefs.get(this.currentWorkspace)?.get(v);
    if (own !== undefined) return own;
    if (this.isEngineId(cell.value) || this.isStructural(cell.value)) return cell.value;
    if (QRR_RE.test(v)) return buildQrrReference(this.p.digest('qrr', { ...cell, value: v }).replace(/[^0-9]/g, '').slice(0, 26));
    if (SCOR_RE.test(v)) return buildScorReference(this.p.token('scor', { ...cell, value: v }, '', 15));
    return this.p.token('ref', { ...cell, value: v }, 'R', 15);
  }

  /** An amount field inside a key: an integer scaled with the money factor, anything else a token. */
  private keyAmount(v: string, cell: Cell): string {
    return /^-?\d+$/.test(v) ? String(Number(v) * this.factor) : v === '' ? '' : this.p.token('amount', { ...cell, value: v }, 'A', 11);
  }

  /** A structural field of a content key kept, anything else a reference token. */
  private keyField(v: string, cell: Cell): string {
    return v === '' || isTime(v) || CURRENCY_RE.test(v) || this.isWord(v) ? v : this.reference({ ...cell, value: v });
  }

  /**
   * `asr:R`, `nr:R`, `m9:R` (with `#n`, `~dupN`) rebuilt on the masked reference (the same token the reference
   * column gets, so `refOfKey` still finds it); the content keys `ck:` (date, amount, currency, direction, reference
   * kind, reference, payer), `m9c:` (value date, entry date, mark, amount, currency) and `csv:` (date, direction,
   * amount, currency) field by field, amounts scaled; any other form re-keyed whole.
   */
  entryKey(cell: Cell): string {
    const v = cell.value;
    const ref = /^(asr|nr|m9):(.*?)((?:#\d+)?(?:~dup\d+)?)$/.exec(v);
    if (ref !== null) return `${ref[1]}:${this.reference({ ...cell, value: ref[2] as string })}${ref[3]}`;
    const content = /^(ck|m9c|csv):(.*?)((?:#\d+)?(?:~dup\d+)?)$/.exec(v);
    if (content !== null) {
      const kind = content[1] as string;
      const f = (content[2] as string).split('|');
      let out: string[] | null = null;
      if (kind === 'ck' && f.length === 7) {
        const [date, amount, currency, cd, refKind, refValue, payer] = f as [string, string, string, string, string, string, string];
        out = [this.keyField(date, cell), this.keyAmount(amount, cell), this.keyField(currency, cell), this.keyField(cd, cell), this.keyField(refKind, cell), refValue === '' ? '' : this.reference({ ...cell, value: refValue }), payer === '' ? '' : (this.p.name({ ...cell, value: payer }) as string)];
      } else if (kind === 'm9c' && f.length === 5) {
        out = [this.keyField(f[0] as string, cell), this.keyField(f[1] as string, cell), this.keyField(f[2] as string, cell), this.keyAmount(f[3] as string, cell), this.keyField(f[4] as string, cell)];
      } else if (kind === 'csv' && f.length === 4) {
        out = [this.keyField(f[0] as string, cell), this.keyField(f[1] as string, cell), this.keyAmount(f[2] as string, cell), this.keyField(f[3] as string, cell)];
      }
      if (out !== null) return `${kind}:${out.join('|')}${content[3]}`;
    }
    return this.p.rekey('entry_key', cell);
  }

  /** `iban:<IBAN>` and `name:<normalised name>` on the masked line's own fakes; `card:` and `bank:` a token. */
  counterpartyKey(cell: Cell): string {
    const v = cell.value;
    if (v.startsWith('iban:')) return `iban:${this.p.iban({ ...cell, value: v.slice(5).replace(/\s+/g, '').toUpperCase() })}`;
    if (v.startsWith('name:')) {
      // The masked line's key is `normalisedName(fake)`, and the fake of a name is keyed on its normalised form.
      const fake = this.p.name({ ...cell, value: v.slice(5) }) as string;
      return `name:${normalisedName(fake) ?? fake.toLowerCase()}`;
    }
    const m = /^(card|bank):(.*)$/.exec(v);
    if (m !== null) return `${m[1]}:${this.p.token('cpkey', { ...cell, value: m[2] as string }, 'k', 16, false)}`;
    return this.p.rekey('cpkey', cell);
  }

  /**
   * D253 item 7, paper critic B2, code critic r1 MAJOR 1: THE PROFILE FIELDS, by KEY, wherever they sit in JSON (the
   * profile column, an agent call's arguments, a proposal's payload, a change history), never by column. Returns
   * `undefined` for a key that is not one of them. The birth date is shifted, the personnel number a token, the
   * nationality a bucket (`CH` or `DE`), sex one fixed value, a permit other than `C` and `G` becomes `B` (N, F and S
   * reveal asylum or protection status), the QST tariff keeps its letter group and children with church letter `N`.
   * Civil status and children stay: the kept tariff letter and digit encode them anyway (the paper critic's ruling).
   */
  profileField(k: string, x: unknown, sub: Cell): unknown {
    switch (k) {
      case 'birthDate':
        return typeof x === 'string' && x !== '' ? this.p.birthDate({ ...sub, value: x }) : x;
      case 'personnelNumber':
        return (typeof x === 'string' && x !== '') || typeof x === 'number' ? this.p.token('personnel', { ...sub, value: String(x) }, 'P', 7) : x;
      case 'sex':
        return typeof x === 'string' ? 'f' : x;
      case 'permit':
        return typeof x === 'string' ? (x === 'C' || x === 'G' ? x : 'B') : x;
      case 'nationality':
        return typeof x === 'string' ? (x === 'CH' ? 'CH' : 'DE') : x;
      case 'tariffCode':
        return typeof x === 'string' ? (qstNeutral(x) ?? this.wordToken({ ...sub, value: x })) : x;
      case 'workDays': // weekdays, which name nobody: a token would silently count an even week in the copy
        return parseWorkDays(x) === null ? undefined : x;
      default:
        return undefined;
    }
  }

  /** One payroll profile (`payroll_profile.data`): the profile fields by key, everything else through the walk. */
  payrollProfile(cell: Cell): string | null {
    const json = parseContainer(cell.value);
    if (json === undefined || Array.isArray(json)) return this.text(cell);
    return JSON.stringify(this.walk(json, null, cell));
  }

  /** One value of `dunning_run_edit`: a level stays, a fee is scaled with the money factor, everything else is text or JSON. */
  dunningEdit(kind: string, cell: Cell): string | null {
    if (kind === 'level' && /^[1-3]$/.test(cell.value)) return cell.value;
    if (kind === 'fee' && /^\d{1,15}$/.test(cell.value)) return String(Number(cell.value) * this.factor);
    return this.text(cell);
  }

  /** `cash_count.denominations_json`: `{ "<denomination>": count }`, the counts scaled with the money factor. */
  denominations(cell: Cell): string | null {
    const json = parseContainer(cell.value);
    if (json === undefined || Array.isArray(json)) return this.text(cell);
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(json)) {
      if (!isDecimal(k)) continue;
      out[k] = typeof x === 'number' && Number.isInteger(x) ? x * this.factor : 0;
    }
    return JSON.stringify(out);
  }

  /**
   * THE JSON WALK. A key is kept when it is an identifier the engine writes (`[a-z][A-Za-z0-9_]*`), a number, an id
   * or a date, else replaced by a token. A leaf under a key that names a personal family gets that family's fake; a
   * number is kept (scaled under an amount key; a long integer under any other key is a possible AHV, phone or
   * account number and becomes 0); a string is kept as an id or a time, as a decimal under an amount, rate or
   * quantity key, as an engine word or a structural value; a digest is re-keyed; everything else is redacted.
   * Never throws.
   */
  walk(v: unknown, key: string | null, cell: Cell, depth = 0): unknown {
    if (depth > 40) return null;
    if (v === null || typeof v === 'boolean') return v;
    if (typeof v === 'number') {
      if (!Number.isFinite(v)) return 0;
      if (key !== null && JSON_AMOUNT_KEY.test(key)) return scaleNumber(v, this.factor);
      // Security review: a number under a personal key (`phone`, `personnelNumber`, `ahv`) is that person's datum.
      if (key !== null && JSON_KEY_FAMILIES.some((f) => f.re.test(key.toLowerCase()))) return 0;
      if (key !== null && JSON_QUANTITY_KEY.test(key)) return v;
      // A long integer under any other key is a possible phone, AHV or account number.
      return Number.isInteger(v) && Math.abs(v) >= 1e6 ? 0 : v;
    }
    if (Array.isArray(v)) return v.map((x) => this.walk(x, key, cell, depth + 1));
    if (typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
        // Security review: a key is kept only when the ENGINE names it (an identifier or literal of its code), an
        // id, a date or a small number; a key shaped like an identifier proves nothing (`{"qwerzfrau": ...}`).
        const safeKey = this.isKeyWord(k) || this.isEngineId(k) || isTime(k) || isSmallInt(k) ? k : this.p.token('jsonkey', { ...cell, value: k }, 'k', 12, false);
        const field = this.profileField(k, x, { rowKey: `${cell.rowKey}/${k}`, value: typeof x === 'string' ? x : JSON.stringify(x) });
        out[safeKey] = field !== undefined ? field : this.walk(x, k, cell, depth + 1);
        // D04.3a: a stored line's discount is Rappen or basis points by its kind.
        if (k === 'discount_value' && typeof x === 'number' && /^amount/.test(String((v as Record<string, unknown>).discount_kind))) out[safeKey] = scaleNumber(x, this.factor);
      }
      return out;
    }
    if (typeof v !== 'string') return null;
    const s = v;
    const sub: Cell = { rowKey: `${cell.rowKey}/${key ?? ''}`, value: s };
    if (s === '') return s;
    // Only calendar days and names of public holidays: a token would stop every holiday balance of the copy.
    if (key === 'hr.public_holidays' && unreadableHoliday(s) === null) return s;
    const lk = (key ?? '').toLowerCase();
    // A payment reference inside JSON (a reminder's frozen account, a snapshot) follows the reference rule: kept
    // only as one of the copy's own numbers' references, else rebuilt with valid check digits (adjacent-suite r1).
    if (key !== null && /(^|_)reference$|Reference$/.test(key)) return this.reference(sub);
    const fam = key === null ? undefined : JSON_KEY_FAMILIES.find((f) => f.re.test(lk));
    if (fam !== undefined) {
      if (fam.family === 'qst') return qstNeutral(s) ?? this.wordToken(sub);
      if (fam.family === 'text') return this.text(sub);
      if (this.isEngineId(s)) return s;
      return this.family(fam.family, sub);
    }
    const whole = this.wholeValueFake(s, sub);
    if (whole !== undefined) return whole;
    if (this.isEngineId(s) || isTime(s)) return s;
    if (isDecimal(s)) {
      if (key !== null && JSON_AMOUNT_KEY.test(key)) return scaleDecimalString(s, this.factor);
      if (key !== null && JSON_QUANTITY_KEY.test(key)) return s;
      return isSmallInt(s) ? s : this.p.text(sub);
    }
    if (LOWER_HEX_RE.test(s) || UPPER_HEX_RE.test(s)) return this.p.rekey('digest', sub);
    if (this.isWord(s) || this.isStructural(s)) return s;
    if (key !== null && JSON_ENUM_KEY.test(key)) return this.wordToken(sub);
    const nested = parseContainer(s);
    if (nested !== undefined) return JSON.stringify(this.walk(nested, key, sub, depth + 1));
    return this.p.text(sub);
  }

  /** The JSON of a cell, walked with `rootKey` as the key of its top value (a setting's key names its amount). */
  json(cell: Cell, rootKey: string | null): string | null {
    const json = parseContainer(cell.value);
    if (json !== undefined) return JSON.stringify(this.walk(json, rootKey, cell));
    // A scalar JSON value (`"on"`, `42`, `"Qwerz Einkaufsbedingungen"`).
    let scalar: unknown;
    try {
      scalar = JSON.parse(cell.value);
    } catch {
      return this.text(cell);
    }
    return JSON.stringify(this.walk(scalar, rootKey, cell));
  }

  /** One cell of class `cls`: the value to write (unchanged when it is kept). */
  cell(cls: ColumnClass, where: string, cell: Cell, rootKey: string | null = null): string | null {
    const v = cell.value;
    switch (cls.kind) {
      case 'number':
      case 'file':
        return v;
      case 'id':
        if (this.isEngineId(v) || this.isStructural(v)) return v;
        return this.p.idToken(cell);
      case 'ref':
        return this.reference(cell);
      case 'skey':
        if (this.isStructural(v)) return v;
        return this.p.rekey('skey', cell);
      case 'time':
        if (isTime(v) || isYearStart(where, v)) return v;
        this.mismatch(where);
        return '2000-01-01';
      case 'months':
        if (isMonths(v)) return v;
        this.mismatch(where);
        return null; // every month
      case 'decimal':
        if (isDecimal(v)) return v;
        this.mismatch(where);
        return '0';
      case 'currency':
        if (CURRENCY_RE.test(v)) return v;
        this.mismatch(where);
        return 'CHF';
      case 'doc_number':
        if (DOC_NUMBER_RE.test(v) || this.isWord(v)) return v;
        return this.p.token('docno', cell, 'D', 11);
      case 'code':
        if (this.isWord(v) || this.isStructural(v)) return v;
        return this.wordToken(cell);
      case 'account_no':
        if (ACCOUNT_NO_RE.test(v)) return v;
        this.mismatch(where);
        return this.p.token('account', cell, '9', 5);
      case 'actor':
        if (this.isEngineId(v) || this.isWord(v) || this.isStructural(v)) return v;
        return this.wordToken(cell);
      case 'enum':
        if (cls.literals !== null ? cls.literals.has(v) : this.isWord(v) || this.isStructural(v)) return v;
        this.mismatch(where);
        return this.wordToken(cell);
      case 'digest':
        return this.p.rekey('digest', cell);
      case 'opaque_key':
        return this.p.rekey('opaque_key', cell);
      case 'json':
        return this.json(cell, rootKey);
      case 'text':
        return this.text(cell);
      case 'file_name': {
        const ext = /\.([A-Za-z0-9]{1,8})$/.exec(v);
        return `datei-${this.p.digest('file', cell).slice(0, 16)}${ext === null ? '' : `.${(ext[1] as string).toLowerCase()}`}`;
      }
      case 'pii':
        return this.family(cls.family, cell);
      case 'derived':
        return this.derivedCell(cls.handler, cell);
    }
  }

  private derivedCell(handler: DerivedHandler, cell: Cell): string | null {
    switch (handler) {
      case 'entry_key':
        return this.entryKey(cell);
      case 'counterparty_key':
        return this.counterpartyKey(cell);
      case 'reference_value':
        return this.reference(cell);
      case 'payroll_profile':
        return this.payrollProfile(cell);
      case 'personnel_number':
        // The same token the number gets inside the profile JSON (`profileField`), keyed on the value.
        return this.p.token('personnel', cell, 'P', 7);
      case 'denominations':
        return this.denominations(cell);
      case 'id_or_text':
        return this.isEngineId(cell.value) ? cell.value : this.text(cell);
      case 'audit_hash':
      case 'account_name':
      case 'tax_code_label':
        // Handled with their row (`applyShapeMasking`): they need another column of the same row.
        return cell.value;
      case 'dunning_edit':
        // Its kind stands in another column of the row (`applyShapeMasking`); without it the value counts as typed words.
        return this.text(cell);
    }
  }
}

/** `{...}` or `[...]` parsed, or undefined when the text is not a JSON container. */
function parseContainer(text: string): unknown[] | Record<string, unknown> | undefined {
  const t = text.trim();
  if (!(t.startsWith('{') || t.startsWith('['))) return undefined;
  try {
    const v: unknown = JSON.parse(t);
    return v !== null && typeof v === 'object' ? (v as unknown[] | Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function scaleNumber(v: number, factor: number): number {
  return factor === 1 ? v : Number.isInteger(v) ? v * factor : Math.round(v * factor * 100) / 100;
}

function scaleDecimalString(s: string, factor: number): string {
  if (factor === 1) return s;
  const dot = s.indexOf('.');
  const places = dot < 0 ? 0 : s.length - dot - 1;
  return (Number(s) * factor).toFixed(places);
}

/** D253 item 7: a QST tariff code keeps its letter group and children, the church letter becomes `N` (no membership). */
function qstNeutral(code: string): string | null {
  const m = /^([A-Z])(\d{1,2})([YN])$/.exec(code.trim());
  return m === null ? null : `${m[1]}${m[2]}N`;
}

/** A masked value the file refused (a constraint): which table and columns, and the SQLite code, never a value. */
export class MaskWriteError extends Error {
  constructor(
    readonly table: string,
    readonly columns: readonly string[],
    readonly reason: string,
  ) {
    super(`mask_write_failed:${table}`);
    this.name = 'MaskWriteError';
  }
}

// --- the pass over the file ------------------------------------------------------------------------------------------

interface ColInfo {
  readonly name: string;
  readonly cls: ColumnClass;
}

/** The classes of every text and blob column of `table`, the numbers left out. */
export function tableClasses(db: Database.Database, table: string): ColInfo[] {
  const sql = (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as { sql: string } | undefined)?.sql ?? '';
  // A declared reference to an `id` is masked as that id, whatever its own name says (`reopen_of`, `revert_of`,
  // `superseded_by`): masked as free text it points nowhere, and the copy's gate refuses the whole copy.
  const pointsToId = new Set(
    (db.pragma(`foreign_key_list("${table}")`) as { from: string; to: string | null }[]).filter((f) => f.to === null || f.to === 'id').map((f) => f.from),
  );
  return (db.pragma(`table_info("${table}")`) as { name: string; type: string }[])
    .map((col) => ({ name: col.name, cls: pointsToId.has(col.name) ? c('id') : columnClass(table, col.name, col.type ?? '', sql) }))
    .filter((x) => x.cls.kind !== 'number');
}

/** Verify one workspace's audit chain as it stands (the shape of `getAuditLog`'s walk). */
function auditChainVerifies(db: Database.Database, wsId: string): boolean {
  const rows = db
    .prepare('SELECT id, workspace_id, entity_kind, entity_id, action, actor, at, prev_hash, hash FROM audit_log WHERE workspace_id = ? ORDER BY rowid ASC')
    .all(wsId) as { id: string; workspace_id: string; entity_kind: string; entity_id: string; action: string; actor: string; at: string; prev_hash: string | null; hash: string }[];
  let prev = AUDIT_GENESIS_PREV;
  for (const r of rows) {
    const expected = auditHashRow(prev, auditCanonicalRow({ id: r.id, workspaceId: r.workspace_id, entityKind: r.entity_kind, entityId: r.entity_id, action: r.action, actor: r.actor, at: r.at }));
    if ((r.prev_hash ?? AUDIT_GENESIS_PREV) !== prev || r.hash !== expected) return false;
    prev = r.hash;
  }
  const head = db.prepare('SELECT row_count, head_hash FROM audit_head WHERE workspace_id = ?').get(wsId) as { row_count: number; head_hash: string } | undefined;
  return (head?.row_count ?? 0) === rows.length && (head?.head_hash ?? AUDIT_GENESIS_PREV) === prev;
}

/** Re-seal one workspace's audit chain over its masked rows. */
function resealAuditChain(db: Database.Database, wsId: string): void {
  const rows = db
    .prepare('SELECT rowid AS rid, id, workspace_id, entity_kind, entity_id, action, actor, at FROM audit_log WHERE workspace_id = ? ORDER BY rowid ASC')
    .all(wsId) as { rid: number; id: string; workspace_id: string; entity_kind: string; entity_id: string; action: string; actor: string; at: string }[];
  const update = db.prepare('UPDATE audit_log SET prev_hash = ?, hash = ? WHERE rowid = ?');
  let prev = AUDIT_GENESIS_PREV;
  for (const r of rows) {
    const hash = auditHashRow(prev, auditCanonicalRow({ id: r.id, workspaceId: r.workspace_id, entityKind: r.entity_kind, entityId: r.entity_id, action: r.action, actor: r.actor, at: r.at }));
    update.run(prev === AUDIT_GENESIS_PREV ? null : prev, hash, r.rid);
    prev = hash;
  }
  db.prepare('UPDATE audit_head SET row_count = ?, head_hash = ? WHERE workspace_id = ?').run(rows.length, prev, wsId);
}

/**
 * Drop every stored file's content in scope (`copies.stored_files`), the rows that name the files stay. Shared by the
 * value-shape pass and the `name_patterns` path, so both honour the setting the copy records (code critic r1 minor 2).
 */
export function dropStoredFileContents(db: Database.Database, scopeOf: (table: string) => { clause: string; params: unknown[] }): number {
  const present = new Set(tillTables(db));
  let dropped = 0;
  for (const f of FILE_CONTENT_TABLES) {
    if (!present.has(f.table)) continue;
    const scope = scopeOf(f.table);
    if (scope.clause === '1 = 0') continue;
    const info =
      f.action === 'delete'
        ? db.prepare(`DELETE FROM "${f.table}" WHERE (${scope.clause})`).run(...scope.params)
        : db.prepare(`UPDATE "${f.table}" SET "${f.column}" = x'' WHERE (${scope.clause})`).run(...scope.params);
    dropped += info.changes;
  }
  return dropped;
}

/** The BLOB columns whose content a dropped file carries, and how a row of each is emptied. */
const FILE_CONTENT_TABLES: readonly { readonly table: string; readonly action: 'delete' | 'empty'; readonly column: string }[] = [
  { table: 'stored_file_blob', action: 'delete', column: 'content' },
  { table: 'stored_file_segment', action: 'delete', column: 'content' },
  { table: 'file_upload_chunk', action: 'delete', column: 'content' },
  { table: 'report_run_artifact', action: 'empty', column: 'content' },
  { table: 'voice_exemplar', action: 'empty', column: 'embedding' },
];

/**
 * THE PASS: every text column of every TILL table in scope, every value through its class. Throws on a SQL error
 * (the copy's build-then-swap then keeps the prior target).
 */
export function applyShapeMasking(db: Database.Database, opts: ShapeMaskOptions): ShapeMaskSummary {
  const masker = new ShapeMasker(opts);
  const tables = tillTables(db);
  const present = new Set(tables);
  const dropFiles = opts.storedFiles === 'drop' || (opts.storedFiles === 'keep_pseudonymize' && opts.level === 'structure_synthetic');

  // The audit chains that verify BEFORE the mask are re-sealed after it; a broken one stays broken.
  const wsIds =
    opts.workspaceIds.length > 0 ? [...opts.workspaceIds] : (db.prepare('SELECT id FROM workspace').all() as { id: string }[]).map((r) => r.id);
  const sealable = present.has('audit_log') && present.has('audit_head') ? wsIds.filter((ws) => auditChainVerifies(db, ws)) : [];

  // The copy's own document and reminder numbers, before any reference is masked (paper critic r2).
  for (const t of ['document', 'dunning_item']) {
    if (!present.has(t)) continue;
    const scope = opts.scopeOf(t);
    if (scope.clause === '1 = 0') continue;
    const cls = columnClass(t, 'number', 'TEXT', '');
    const rows = db.prepare(`SELECT rowid AS rid, workspace_id AS ws, number FROM "${t}" WHERE number IS NOT NULL AND (${scope.clause})`).all(...scope.params) as { rid: number; ws: string; number: string }[];
    for (const r of rows) {
      const masked = masker.cell(cls, `${t}.number`, { rowKey: `${t}.number:${r.rid}`, value: r.number }) ?? r.number;
      masker.registerNumber(r.ws, r.number, masked);
    }
  }

  // A key and the rows that reference it are masked one after the other, to the same value-keyed fake: on the
  // throwaway build file the foreign keys wait until the pass is done, and the copy's gate then proves every one
  // (`foreign_key_check`), so an inconsistent mask refuses the copy instead of landing.
  const fkWas = db.pragma('foreign_keys', { simple: true }) as number;
  db.pragma('foreign_keys = OFF');
  try {
    maskTables();
  } finally {
    db.pragma(`foreign_keys = ${fkWas === 1 ? 'ON' : 'OFF'}`);
  }

  function maskTables(): void {
  for (const table of tables) {
    const scope = opts.scopeOf(table);
    if (scope.clause === '1 = 0') continue;
    let cols = tableClasses(db, table);
    // Kept files keep their digests (a hash of content the copy keeps leaks nothing more than the content).
    if (!dropFiles && /^stored_file/.test(table)) cols = cols.filter((col) => !(col.cls.kind === 'digest' || col.name === 'storage_ref'));
    cols = cols.filter((col) => col.cls.kind !== 'file' && !(col.cls.kind === 'derived' && col.cls.handler === 'audit_hash'));
    if (cols.length === 0) continue;
    const names = cols.map((col) => `"${col.name}"`).join(', ');
    const tableCols = (db.pragma(`table_info("${table}")`) as { name: string }[]).map((col) => col.name);
    const hasKey = tableCols.includes('key');
    const wsCol = table === 'workspace' ? 'id' : tableCols.includes('workspace_id') ? 'workspace_id' : null;
    const extra = `${table === 'account' ? ', "number" AS __number' : table === 'tax_code' ? ', "code" AS __code' : table === 'dunning_run_edit' ? ', "kind" AS __kind' : ''}${hasKey ? ', "key" AS __key' : ''}${wsCol !== null ? `, "${wsCol}" AS __ws` : ''}`;
    const rows = db.prepare(`SELECT rowid AS __rid, ${names}${extra} FROM "${table}" WHERE (${scope.clause})`).all(...scope.params) as Record<string, unknown>[];
    for (const row of rows) {
      masker.currentWorkspace = typeof row.__ws === 'string' ? row.__ws : null;
      const sets: string[] = [];
      const vals: unknown[] = [];
      for (const col of cols) {
        const raw = row[col.name];
        if (typeof raw !== 'string' || raw === '') continue;
        // The row's key (not the column's), so under `row` keying a derived key and its source share a fake.
        const cell: Cell = { rowKey: `${table}:${String(row.__rid)}`, value: raw };
        let next: string | null;
        if (col.cls.kind === 'derived' && col.cls.handler === 'account_name') {
          next = SEED_ACCOUNT_NAMES.get(String(row.__number)) === raw ? raw : `Konto ${String(row.__number)}`;
        } else if (col.cls.kind === 'derived' && col.cls.handler === 'tax_code_label') {
          next = SEED_TAX_LABELS.get(String(row.__code)) === raw ? raw : `Steuercode ${String(row.__code)}`;
        } else if (col.cls.kind === 'derived' && col.cls.handler === 'dunning_edit') {
          next = masker.dunningEdit(String(row.__kind), cell);
        } else {
          // A setting's value is walked with the setting's key as its key, so `*_minor` scales and `*text*` is text.
          next = masker.cell(col.cls, `${table}.${col.name}`, cell, hasKey && typeof row.__key === 'string' ? row.__key : null);
        }
        if (next !== raw) {
          sets.push(`"${col.name}" = ?`);
          vals.push(next);
        }
      }
      if (sets.length > 0) {
        try {
          db.prepare(`UPDATE "${table}" SET ${sets.join(', ')} WHERE rowid = ?`).run(...vals, row.__rid);
        } catch (e) {
          // Names only, never a value: the copy answers `copy_mask_failed` and keeps the prior target.
          throw new MaskWriteError(table, sets.map((x) => x.slice(1, x.indexOf('"', 1))), (e as { code?: string }).code ?? 'write_failed');
        }
        masker.summary.cellsMasked += sets.length;
      }
    }
  }

  }

  // Stored files: their content goes (`copies.stored_files`), the rows that name them stay with masked names.
  if (dropFiles) masker.summary.filesDropped += dropStoredFileContents(db, opts.scopeOf);

  for (const ws of sealable) {
    resealAuditChain(db, ws);
    masker.summary.auditChainsResealed += 1;
  }
  return masker.summary;
}
