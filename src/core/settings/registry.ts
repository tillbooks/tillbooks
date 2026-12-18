/**
 * D172, THE WORKSPACE SETTINGS REGISTRY: the one code-side list of every user setting.
 *
 * The owner's standing principle (15.10.2026): "give full configurability always. so users can
 * customize all of this. make a general note for future decisions to always leave all options for
 * configurability for the users with default setups". So every behaviour choice a decision makes is a
 * setting here, with the decided rule as its DEFAULT and the alternatives available as values.
 *
 * ONE ENTRY IS THE WHOLE OPT-IN. A capability that wants a setting adds one row below and reads it with
 * `getSetting(ctx, key)` (`./settings.ts`). The verbs (`settings_list`, `settings_get`, `settings_set`,
 * `settings_reset`), the A24 gate, the agent dial, the Vorschlag pin, the history and the Studio's
 * Einstellungen section all derive from the row; nothing else is edited.
 *
 * WHAT A ROW DECLARES.
 *  - `key`: stable, dotted, lower-case (`<area>.<name>`). Never renamed once shipped (a stored row is
 *    addressed by it); a retired key stays listed as `retired` rather than disappearing.
 *  - `schema`: the closed value shape. Integer and number carry inclusive bounds, a string carries a
 *    maximum length, an enum its members. A write is checked against it (`invalid_setting_value`), and a
 *    stored value that no longer fits reads as the default, so a read never throws.
 *  - `default`: the decided rule. It must itself satisfy the schema (asserted at load).
 *  - `owningCapability`: the A24 capability a person needs to CHANGE it (reading is `read_master_data`).
 *  - `dialCapability`: the agent-dial family a governed seat's change drafts under. `customize` is the
 *    floor; a setting that changes what money does names its family (`pay`, `post`, `vat-file`, ...),
 *    exactly as the per-capability config verbs do (`set_qr_auto_apply` is `pay`).
 *  - `area`: the owning capability (spec id and name) the Studio groups by.
 *  - `label` / `description`: en and de-CH, shown in the Studio and returned by `settings_list`.
 *
 * Module load ASSERTS the registry (unique keys, a key shape, a default that fits its schema, a known
 * capability and a known dial family), so a malformed row is a crash on import, not a runtime surprise.
 */

import { isCapability, type Capability } from '../access/capabilities.js';
// N00: the brief's section names. A leaf module (it imports nothing), so this creates no cycle.
import { BRIEF_SECTIONS_DEFAULT, BRIEF_SECTIONS_MAX_LENGTH } from '../hausbuch/sections.js';
// D188: the default fee phrases, from a leaf module for the same reason.
import { BANK_FEE_TEXTS_DEFAULT } from '../banking/feeTexts.js';
// D202: the closed area names, from a leaf module for the same reason.
import { SETTINGS_SECTIONS_MAX_LENGTH } from './areas.js';
import { OWNER_WORD_EXCLUDED_DEFAULT, OWNER_WORD_EXCLUDED_MAX_LENGTH } from '../agent/ownerWordExcluded.js';
import { GRANT_FAMILIES_DEFAULT_VALUE, GRANT_FAMILIES_MAX_LENGTH } from '../agent/grantFamilies.js';
// Q04 (D242): the Lohnstammdaten rows, from a leaf module (type-only import of this file back).
import { Q04_SETTINGS } from '../payroll/profileSettings.js';
import { CASH_SETTINGS } from '../cash/settingDefs.js';
import { KREDITOREN_SETTINGS } from './kreditorenSettings.js';
// D257 item 1: the book's areas of the menu, one boolean per optional area.
import { BOOK_AREA_SETTINGS } from './bookAreaSettings.js';
// A04 (the opening-balance step, 02.12.2026): the account an opening difference is suggested to.
import { OPENING_SETTINGS } from '../ledger/openingSettings.js';
// The Einrichten hub (owner pick 02.12.2026): the business questions, the steps set aside, the MWST hint.
import { SETUP_SETTINGS } from '../onboarding/setupSettings.js';

/** The agent-dial families a setting's change may draft under (a subset of A26's `DIAL_CAPABILITIES`). */
export const SETTING_DIAL_CAPABILITIES = ['customize', 'post', 'pay', 'issue', 'send', 'dun', 'vat-file', 'close-period'] as const;
export type SettingDialCapability = (typeof SETTING_DIAL_CAPABILITIES)[number];

export type SettingValue = number | boolean | string;

export type SettingSchema =
  | { readonly type: 'integer'; readonly min: number; readonly max: number; readonly unit?: 'days' | 'items' | 'percent' }
  | { readonly type: 'number'; readonly min: number; readonly max: number }
  | { readonly type: 'boolean' }
  | { readonly type: 'string'; readonly maxLength: number }
  | { readonly type: 'enum'; readonly values: readonly string[] };

export interface LocalisedText {
  readonly en: string;
  readonly 'de-CH': string;
}

export interface SettingDef {
  readonly key: string;
  readonly schema: SettingSchema;
  readonly default: SettingValue;
  readonly owningCapability: Capability;
  readonly dialCapability: SettingDialCapability;
  readonly area: { readonly id: string; readonly label: LocalisedText };
  readonly label: LocalisedText;
  readonly description: LocalisedText;
  /**
   * N02/N04 (D183), D202: a setting only a PERSON may change. A governed seat (`isGovernedSeat`: the local
   * agent, a served agent member, a plugin call) never changes it: under every dial its `settings_set` and
   * `settings_reset` become a person-only Vorschlag (`planAgentSettingsCall`, route `propose`, reason
   * `person_only`) that only a person's click releases, never the grant or the owner's word. For the settings
   * that widen what TILL reads from this computer (`files.source_roots`, `files.belegeingang_folder`), the
   * autobook settings (N04), the `agent.*` rules and the `secrets.*` stores (D213). Absent means false.
   */
  readonly humanOnly?: boolean;
  /**
   * A41 (D184 point 6): ASK FIRST. Until a person in the workspace has set this value, the behaviour that
   * reads it stays in its conservative state (`answeredSetting` answers null) and the setting reads
   * `answered: false`; `default` is only the suggestion a question pre-selects. Always `humanOnly` too (an
   * agent reads the open question, never answers it). A reset makes it unanswered again. Absent means false.
   */
  readonly askFirst?: boolean;
  /**
   * G23 (D230): whether the setting may travel in a configuration package. `computer`: it describes THIS
   * computer (a local path, a credential store, the local mail app). `book`: it acts on this book's own state
   * (the Belegnummer keys number sealed vouchers from the book's journal; every key whose rule has an
   * `afterChange` is `book`, asserted in `./settings.ts`). Absent means portable.
   */
  readonly portable?: 'computer' | 'book';
  /**
   * G23 (D230): the change of this setting changes what the books do although its dial family is `customize`.
   * Money path is read through `isMoneyPathSetting` (`./moneyPath.ts`): a family other than `customize`, a
   * presentation that widens what the agent may do, or this flag. Absent means "not declared".
   */
  readonly moneyPath?: true;
}

/**
 * THE REGISTRY. Append a row next to its capability's siblings, never reorder (the Studio groups by
 * `area` and keeps this order inside a group).
 */
export const SETTINGS: readonly SettingDef[] = [
  // --- G22, the checklists ------------------------------------------------------------------------
  // The seed entry (D172): a genuine default that was hard-coded until now. The Pendenzen hub's
  // `checklist_items_due` queue showed every open checklist item due within 14 days
  // (`CHECKLIST_DUE_WINDOW_DAYS`, G22 spec §2 story 7). Harmless: it decides what the hub SHOWS, never
  // what a checklist requires or when it is due. 14 stays the default.
  {
    key: 'checklists.attention_window_days',
    schema: { type: 'integer', min: 1, max: 90, unit: 'days' },
    default: 14,
    owningCapability: 'manage_checklists',
    dialCapability: 'customize',
    area: { id: 'G22', label: { en: 'Checklists', 'de-CH': 'Checklisten' } },
    label: { en: 'Look-ahead for due checklist steps', 'de-CH': 'Vorschau für fällige Checklisten-Schritte' },
    description: {
      en: 'How many days ahead Pendenzen lists open checklist steps as due. Overdue steps are always listed.',
      'de-CH': 'Wie viele Tage im Voraus Pendenzen offene Checklisten-Schritte als fällig zeigt. Überfällige Schritte erscheinen immer.',
    },
  },
  // --- A05, the MWST configuration (D257 item 2) -----------------------------------------------
  // The beta audit (A1, 30.11.2026) found the Firmenprofil pre-selecting "MWST-pflichtig, effektiv" and
  // saving it with ANY first save, so a new company under the CHF 100'000 threshold was registered without
  // choosing it. The owner decided (D257 item 2): "Nicht MWST-pflichtig" is pre-selected and nothing
  // registers a book unless a person picks it. This row only decides what the profile PRE-SELECTS while the
  // book has no MWST answer; it writes nothing itself. `none` (default): the untouched choice saves nothing.
  // `effektiv`: the old pre-selection, saved with the first Speichern. Saldo is not a value: it needs the
  // approved rates, which only `/vat` asks for. A later start of the Steuerpflicht stays open either way
  // (MWSTG Art. 14 Abs. 1, `test/vat/a1-setup-not-liable-then-registers.test.mjs`).
  {
    key: 'vat.setup_preselect',
    schema: { type: 'enum', values: ['none', 'effektiv'] },
    default: 'none',
    owningCapability: 'manage_vat_config',
    // `effektiv` pre-arms a write that registers the book for MWST and seeds its codes, so the change is
    // the MWST family, not `customize`, and only a person makes it: an agent setting it would bring A1
    // back by another route (the next Speichern of an IBAN alone registers the book).
    dialCapability: 'vat-file',
    humanOnly: true,
    area: { id: 'A05', label: { en: 'VAT', 'de-CH': 'MWST' } },
    label: { en: 'VAT choice pre-selected in the company profile', 'de-CH': 'Vorausgewählte MWST-Wahl im Firmenprofil' },
    description: {
      en: 'none (default): "Not VAT-registered" is pre-selected and an untouched choice saves nothing. effektiv: "VAT-registered, effective method" is pre-selected and saved with the first save of the profile.',
      'de-CH': 'none (Standard): "Nicht MWST-pflichtig" ist vorausgewählt, und eine unberührte Wahl speichert nichts. effektiv: "MWST-pflichtig, effektive Methode" ist vorausgewählt und wird mit dem ersten Speichern des Profils gespeichert.',
    },
  },
  // --- A07, the MWST due date (critic of 12.12.2026, class 2) -----------------------------------
  // MWSTG Art. 71 / 86 say "innert 60 Tagen"; the ESTV's pages give month-end examples (31.05., 28.02.) but
  // count Verfall for default interest as period end + 60 days. The readings disagree for Q1 to Q3 (month end
  // later) and Q4 of a common year (60 days later). `earliest` (default) takes the earlier of the two, never
  // later than either; `estv_calendar` the month end of the second month; `days_60` the literal 60 days (the
  // engine before 12.12.2026). Weekends and holidays are not shifted. Read at ONE place (`vat/dueRule.ts`).
  {
    key: 'vat.due_rule',
    schema: { type: 'enum', values: ['earliest', 'estv_calendar', 'days_60'] },
    default: 'earliest',
    owningCapability: 'manage_vat_config',
    // It moves statutory dates (the checklist deadlines, the Übersicht, the liquidity debit): the MWST family.
    dialCapability: 'vat-file',
    humanOnly: true,
    area: { id: 'A05', label: { en: 'VAT', 'de-CH': 'MWST' } },
    label: { en: 'VAT due date rule', 'de-CH': 'Regel für die MWST-Fälligkeit' },
    description: {
      en: 'earliest (default): the earlier of period end + 60 days and the last day of the second month after the period. estv_calendar: the last day of the second month (31.05., 31.08., 30.11., 28.02.). days_60: period end + 60 days, as the law words it. A due date on a weekend is not moved. A change applies to every open period at once, open checklist runs included (their MWST dates are derived when read).',
      'de-CH': 'earliest (Standard): das frühere Datum aus Periodenende + 60 Tage und dem letzten Tag des zweiten Monats nach der Periode. estv_calendar: der letzte Tag des zweiten Monats (31.05., 31.08., 30.11., 28.02.). days_60: Periodenende + 60 Tage, wie das Gesetz es sagt. Ein Datum am Wochenende wird nicht verschoben. Eine Änderung gilt sofort für alle offenen Perioden, auch für offene Checklisten (ihre MWST-Daten werden beim Lesen berechnet).',
    },
  },
  // --- A03, the audit trail (D204) ---------------------------------------------------------------
  // D204 point 4 (owner, 15.11.2026): no typed reason is ever mandatory. This decides only whether the
  // Studio OFFERS a reason field: `never` (default) shows none, `optional` offers an optional note that
  // never disables a button. No value makes the engine refuse; a given reason is recorded (A03 §11).
  {
    key: 'audit.ask_reason',
    schema: { type: 'enum', values: ['never', 'optional'] },
    default: 'never',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'A03', label: { en: 'Audit trail', 'de-CH': 'Protokoll' } },
    label: { en: 'Offer a reason field', 'de-CH': 'Feld für einen Grund anbieten' },
    description: {
      en: 'never (default): no reason field; every change keeps who, what, when and with which permission. optional: an optional note you may leave empty.',
      'de-CH': 'never (Standard): kein Feld für einen Grund; jede Änderung hält fest, wer was wann mit welcher Berechtigung getan hat. optional: eine freiwillige Notiz, die du leer lassen kannst.',
    },
  },
  // --- A34, the payroll hand-off -------------------------------------------------------------------
  // D173 (owner Q7 + Q8, 15.10.2026): what `wage_journal_post` does when an earlier wage journal for
  // the same month still stands. `refuse` is the decided rule (Q7); `warn` posts and names the standing
  // posting(s); `off` does not check. It changes what money does, so it is owned by `post` and drafts
  // under the `post` family, the capability and family `wage_journal_post` itself uses (never cheaper).
  {
    key: 'payroll.month_guard',
    schema: { type: 'enum', values: ['refuse', 'warn', 'off'] },
    default: 'refuse',
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'A34', label: { en: 'Payroll', 'de-CH': 'Lohn' } },
    label: { en: 'Second wage journal for a month', 'de-CH': 'Zweite Lohnbuchung für einen Monat' },
    description: {
      en: 'What happens when a wage journal is posted for a month whose journal still stands: refuse (default), post with a warning, or do not check.',
      'de-CH': 'Was passiert, wenn für einen Monat gebucht wird, dessen Lohnbuchung noch steht: ablehnen (Standard), mit Warnung buchen oder nicht prüfen.',
    },
  },
  // --- Q01, Lohn im Hauptbuch (D242, 24.11.2026) ----------------------------------------------------
  // Every money key is owned by `post` and drafts under `post` (the N42 rule: human-only for the agent
  // through the dial); the read gate of the wage file is owned by `hr.manage`.
  {
    key: 'payroll.wage_file_gate',
    schema: { type: 'enum', values: ['hr.manage', 'hr.sensitive'] },
    default: 'hr.manage',
    owningCapability: 'hr.manage',
    dialCapability: 'customize',
    area: { id: 'A34', label: { en: 'Payroll', 'de-CH': 'Lohn' } },
    label: { en: 'Who reads the uploaded wage file', 'de-CH': 'Wer die hochgeladene Lohndatei lesen darf' },
    description: {
      en: 'The right a person needs to read the provider wage file back: hr.manage (default) or hr.sensitive.',
      'de-CH': 'Das Recht, das jemand braucht, um die Lohndatei des Anbieters zu lesen: hr.manage (Standard) oder hr.sensitive.',
    },
  },
  {
    key: 'payroll.line_text',
    schema: { type: 'enum', values: ['entry_description', 'drop'] },
    // Critic 25.11 (area 12, privacy): a wage line text can name a person beside an amount, and the entry
    // description is readable under read_books, so the default keeps none.
    default: 'drop',
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'A34', label: { en: 'Payroll', 'de-CH': 'Lohn' } },
    label: { en: 'Line texts of the wage file', 'de-CH': 'Zeilentexte der Lohndatei' },
    description: {
      en: 'drop (default): the preview shows no line texts, because none are kept; a line text can name a person beside an amount, and anyone with read_books reads the entry. entry_description: the line texts the preview shows are kept in the posted entry description.',
      'de-CH': 'drop (Standard): die Vorschau zeigt keine Zeilentexte, weil keine gebucht werden; ein Zeilentext kann eine Person neben einem Betrag nennen, und wer read_books hat, liest die Buchung. entry_description: die Zeilentexte der Vorschau stehen im Buchungstext.',
    },
  },
  {
    key: 'payroll.wage_month_from',
    schema: { type: 'enum', values: ['entry_date', 'own_field'] },
    default: 'entry_date',
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'A34', label: { en: 'Payroll', 'de-CH': 'Lohn' } },
    label: { en: 'Wage month', 'de-CH': 'Lohnmonat' },
    description: {
      en: 'entry_date (default): the wage month is the month of the posting date. own_field: you name the wage month beside the posting date, so a November wage can be posted in December.',
      'de-CH': 'entry_date (Standard): der Lohnmonat ist der Monat des Buchungsdatums. own_field: du nennst den Lohnmonat neben dem Buchungsdatum, ein Novemberlohn darf im Dezember gebucht werden.',
    },
  },
  {
    key: 'payroll.line_project',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'A34', label: { en: 'Payroll', 'de-CH': 'Lohn' } },
    label: { en: 'Project on a wage line', 'de-CH': 'Projekt auf einer Lohnzeile' },
    description: {
      en: 'off (default): a wage line names no project. on: a wage line may name a project code, and the project shows its wage cost.',
      'de-CH': 'off (Standard): eine Lohnzeile nennt kein Projekt. on: eine Lohnzeile darf einen Projektcode nennen, das Projekt zeigt seinen Lohnaufwand.',
    },
  },
  {
    key: 'payroll.social_liability_account',
    schema: { type: 'string', maxLength: 16 },
    default: '2270',
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'A34', label: { en: 'Payroll', 'de-CH': 'Lohn' } },
    label: { en: 'Social insurance liability account', 'de-CH': 'Konto Sozialversicherungen' },
    description: {
      en: 'The account number this payroll settlement leg books to (default 2270).',
      'de-CH': 'Die Kontonummer, auf die dieser Teil der Lohnabrechnung bucht (Standard 2270).',
    },
  },
  {
    key: 'payroll.admin_cost_account',
    schema: { type: 'string', maxLength: 16 },
    default: '5700',
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'A34', label: { en: 'Payroll', 'de-CH': 'Lohn' } },
    label: { en: 'Account for the compensation fund administrative costs', 'de-CH': 'Konto für die Verwaltungskosten der Ausgleichskasse' },
    description: {
      en: 'The account number this payroll settlement leg books to (default 5700).',
      'de-CH': 'Die Kontonummer, auf die dieser Teil der Lohnabrechnung bucht (Standard 5700).',
    },
  },
  {
    key: 'payroll.settlement_counter_account',
    schema: { type: 'string', maxLength: 16 },
    default: '1020',
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'A34', label: { en: 'Payroll', 'de-CH': 'Lohn' } },
    label: { en: 'Counter account of a payroll settlement', 'de-CH': 'Gegenkonto einer Lohnabrechnung' },
    description: {
      en: 'The account number this payroll settlement leg books to (default 1020).',
      'de-CH': 'Die Kontonummer, auf die dieser Teil der Lohnabrechnung bucht (Standard 1020).',
    },
  },
  {
    key: 'payroll.qst_liability_account',
    schema: { type: 'string', maxLength: 16 },
    default: '2279',
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'A34', label: { en: 'Payroll', 'de-CH': 'Lohn' } },
    label: { en: 'Withholding tax liability account', 'de-CH': 'Konto Quellensteuer' },
    description: {
      en: 'The account number this payroll settlement leg books to (default 2279).',
      'de-CH': 'Die Kontonummer, auf die dieser Teil der Lohnabrechnung bucht (Standard 2279).',
    },
  },
  {
    key: 'payroll.qst_commission_account',
    schema: { type: 'string', maxLength: 16 },
    default: '3600',
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'A34', label: { en: 'Payroll', 'de-CH': 'Lohn' } },
    label: { en: 'Account for the withholding tax commission', 'de-CH': 'Konto für die Bezugsprovision' },
    description: {
      en: 'The account number this payroll settlement leg books to (default 3600).',
      'de-CH': 'Die Kontonummer, auf die dieser Teil der Lohnabrechnung bucht (Standard 3600).',
    },
  },
  {
    key: 'payroll.refund_account',
    schema: { type: 'string', maxLength: 16 },
    default: '5000',
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'A34', label: { en: 'Payroll', 'de-CH': 'Lohn' } },
    label: { en: 'Account an EO, Taggeld or Kurzarbeit refund books against', 'de-CH': 'Konto für Rückerstattungen von EO, Taggeld und Kurzarbeit' },
    description: {
      en: 'The account number this payroll settlement leg books to (default 5000).',
      'de-CH': 'Die Kontonummer, auf die dieser Teil der Lohnabrechnung bucht (Standard 5000).',
    },
  },
  {
    key: 'payroll.qst_settlement',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'A34', label: { en: 'Payroll', 'de-CH': 'Lohn' } },
    label: { en: 'Withholding tax remittance and corrections', 'de-CH': 'Quellensteuer abliefern und korrigieren' },
    description: {
      en: 'off (default): no withholding tax settlement. on: you post the remittance (tax minus the commission, the commission as income) and later corrections against the withholding tax account.',
      'de-CH': 'off (Standard): keine Quellensteuer-Abrechnung. on: du buchst die Ablieferung (Steuer minus Bezugsprovision, die Provision als Ertrag) und spätere Korrekturen gegen das Quellensteuerkonto.',
    },
  },
  {
    key: 'payroll.qst_commission_bp',
    schema: { type: 'integer', min: 0, max: 1000 },
    default: 0,
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'A34', label: { en: 'Payroll', 'de-CH': 'Lohn' } },
    label: { en: 'Withholding tax commission in basis points', 'de-CH': 'Bezugsprovision in Basispunkten' },
    description: {
      en: "Your canton's commission rate in basis points (200 = 2 %), used to check or compute the commission. 0 (default): the dated canton table, else the figure on the statement.",
      'de-CH': 'Der Satz deines Kantons in Basispunkten (200 = 2 %), zum Prüfen oder Rechnen der Provision. 0 (Standard): die datierte Kantonstabelle, sonst der Betrag der Abrechnung.',
    },
  },
  {
    key: 'payroll.refunds',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'A34', label: { en: 'Payroll', 'de-CH': 'Lohn' } },
    label: { en: 'EO, Taggeld and Kurzarbeit refunds', 'de-CH': 'Rückerstattungen von EO, Taggeld und Kurzarbeit' },
    description: {
      en: 'off (default): no refund posting. on: an EO, Taggeld, Kurzarbeit or Schlechtwetter refund books against the wage cost account.',
      'de-CH': 'off (Standard): keine Rückerstattungsbuchung. on: eine Rückerstattung von EO, Taggeld, Kurzarbeit oder Schlechtwetter bucht gegen den Lohnaufwand.',
    },
  },
  // --- Q03, Spesen und Abgrenzungen (D242) -------------------------------------------------------------
  {
    key: 'payroll.accrue_13th',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'A34', label: { en: 'Payroll', 'de-CH': 'Lohn' } },
    label: { en: 'Accrue the 13th salary monthly', 'de-CH': '13. Monatslohn monatlich abgrenzen' },
    description: {
      en: 'off (default): no accrual. on: each month you accrue one twelfth of the declared basis, minus what the 13th salary paid so far; A38 reverses it the next day.',
      'de-CH': 'off (Standard): keine Abgrenzung. on: jeden Monat grenzt du einen Zwölftel der gemeldeten Basis ab, abzüglich des bereits bezahlten 13. Monatslohns; A38 bucht sie am Folgetag zurück.',
    },
  },
  {
    key: 'payroll.accrue_holidays',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'A34', label: { en: 'Payroll', 'de-CH': 'Lohn' } },
    label: { en: 'Accrue untaken holidays at year end', 'de-CH': 'Nicht bezogene Ferien am Jahresende abgrenzen' },
    description: {
      en: 'off (default): no accrual. on: at year end you accrue the untaken days times the daily rate.',
      'de-CH': 'off (Standard): keine Abgrenzung. on: am Jahresende grenzt du die nicht bezogenen Tage mal den Tagessatz ab.',
    },
  },
  {
    key: 'payroll.accrual_expense_account',
    schema: { type: 'string', maxLength: 16 },
    default: '5000',
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'A34', label: { en: 'Payroll', 'de-CH': 'Lohn' } },
    label: { en: 'Wage cost account of the payroll accruals', 'de-CH': 'Lohnaufwandkonto der Lohnabgrenzungen' },
    description: {
      en: 'The expense account a payroll accrual debits (default 5000).',
      'de-CH': 'Das Aufwandkonto, das eine Lohnabgrenzung belastet (Standard 5000).',
    },
  },
  // --- Q02, Nettolöhne auszahlen (D242) ---------------------------------------------------------------
  // Every behaviour of the net-pay slice is a setting whose default keeps today's behaviour (all off, D172 U3).
  // The money keys change what is paid or booked, so a person changes them (`humanOnly`) under `post`, and they
  // draft under the family the act itself is governed by (`pay` for paying, `post` for an account).
  {
    key: 'payroll.pay_net',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'post',
    dialCapability: 'pay',
    humanOnly: true,
    area: { id: 'Q02', label: { en: 'Net wages', 'de-CH': 'Nettolöhne' } },
    label: { en: 'Pay net wages from TILL', 'de-CH': 'Nettolöhne aus TILL zahlen' },
    description: {
      en: 'off (default): the net wages are paid in the payroll program or the eBanking. on: TILL reads the net-pay list and writes one payment file per run; it refuses while a paid person has no IBAN.',
      'de-CH': 'aus (Standard): die Nettolöhne zahlst du im Lohnprogramm oder im E-Banking. ein: TILL liest die Nettolohnliste und schreibt eine Zahlungsdatei pro Lauf; ohne IBAN einer Person lehnt TILL ab.',
    },
  },
  {
    key: 'payroll.net_pay_iban_check',
    schema: { type: 'enum', values: ['refuse', 'warn'] },
    default: 'refuse',
    owningCapability: 'post',
    dialCapability: 'pay',
    humanOnly: true,
    area: { id: 'Q02', label: { en: 'Net wages', 'de-CH': 'Nettolöhne' } },
    label: { en: 'IBAN in the net-pay list differs', 'de-CH': 'IBAN in der Nettolohnliste weicht ab' },
    description: {
      en: 'refuse (default): a line whose IBAN differs from the recorded one stops the run. warn: the run pays the recorded IBAN and names the line.',
      'de-CH': 'ablehnen (Standard): eine Zeile mit anderer IBAN als der erfassten stoppt den Lauf. warnen: der Lauf zahlt die erfasste IBAN und nennt die Zeile.',
    },
  },
  {
    key: 'payroll.net_pay_account',
    schema: { type: 'string', maxLength: 16 },
    default: '2260',
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'Q02', label: { en: 'Net wages', 'de-CH': 'Nettolöhne' } },
    label: { en: 'Clearing account for net wages', 'de-CH': 'Durchlaufkonto für Nettolöhne' },
    description: {
      en: 'The account the wage journal credits the net wages to and the net-pay run debits. Default 2260 Verbindlichkeiten gegenüber Personal.',
      'de-CH': 'Das Konto, dem das Lohnjournal die Nettolöhne gutschreibt und das der Auszahlungslauf belastet. Standard 2260 Verbindlichkeiten gegenüber Personal.',
    },
  },
  {
    key: 'payroll.pay_day',
    schema: { type: 'integer', min: 1, max: 31 },
    default: 25,
    owningCapability: 'post',
    dialCapability: 'pay',
    humanOnly: true,
    area: { id: 'Q02', label: { en: 'Net wages', 'de-CH': 'Nettolöhne' } },
    label: { en: 'Pay day', 'de-CH': 'Zahltag' },
    description: {
      en: 'The day of the month the payment file is dated (default 25, the month end when shorter); a Saturday or Sunday moves to the Monday.',
      'de-CH': 'Der Tag im Monat, auf den die Zahlungsdatei lautet (Standard 25, im kürzeren Monat das Monatsende); ein Samstag oder Sonntag rückt auf den Montag.',
    },
  },
  {
    key: 'payroll.bank_holidays',
    schema: { type: 'string', maxLength: 2000 },
    default: '',
    owningCapability: 'post',
    dialCapability: 'pay',
    humanOnly: true,
    area: { id: 'Q02', label: { en: 'Net wages', 'de-CH': 'Nettolöhne' } },
    label: { en: 'Bank holidays', 'de-CH': 'Bankfeiertage' },
    description: {
      en: 'Empty (default): no days of your own. A comma-separated list of MM-DD (every year) or YYYY-MM-DD days that the pay day also skips, to the next bank day, on top of the weekend and the pay day calendar.',
      'de-CH': 'Leer (Standard): keine eigenen Tage. Eine Liste von MM-TT (jedes Jahr) oder JJJJ-MM-TT, durch Komma getrennt, die der Zahltag ebenfalls überspringt, auf den nächsten Bankwerktag, zusätzlich zum Wochenende und zum Kalender des Zahltags.',
    },
  },
  {
    key: 'payroll.pay_day_calendar',
    schema: { type: 'enum', values: ['sic', 'own_list'] },
    default: 'sic',
    owningCapability: 'post',
    dialCapability: 'pay',
    humanOnly: true,
    area: { id: 'Q02', label: { en: 'Net wages', 'de-CH': 'Nettolöhne' } },
    label: { en: 'Pay day calendar', 'de-CH': 'Kalender des Zahltags' },
    description: {
      en: 'sic (default): the pay day also skips the days SIX SIC does not clear (1 and 2 January, Good Friday, Easter Monday, 1 May, Ascension, Whit Monday, 1 August, 25 and 26 December), to the next bank day. own_list: only the weekend and your bank holidays move it (a workspace that existed when its book was upgraded to this version keeps this).',
      'de-CH': 'sic (Standard): der Zahltag überspringt auch die Tage, an denen SIX SIC nicht abwickelt (1. und 2. Januar, Karfreitag, Ostermontag, 1. Mai, Auffahrt, Pfingstmontag, 1. August, 25. und 26. Dezember), auf den nächsten Bankwerktag. own_list: nur das Wochenende und deine Bankfeiertage verschieben ihn (ein Arbeitsbereich, der beim Update seines Buchs auf diese Version schon bestand, behält das).',
    },
  },
  {
    key: 'payroll.advances',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'post',
    dialCapability: 'pay',
    humanOnly: true,
    area: { id: 'Q02', label: { en: 'Net wages', 'de-CH': 'Nettolöhne' } },
    label: { en: 'Salary advances', 'de-CH': 'Lohnvorschüsse' },
    description: {
      en: 'off (default): no advance is paid from TILL and no net-pay line is reduced. on: an advance is booked as a receivable and the next net-pay run offsets it.',
      'de-CH': 'aus (Standard): TILL zahlt keinen Vorschuss und kürzt keine Nettolohnzeile. ein: ein Vorschuss wird als Forderung gebucht und mit dem nächsten Lohnlauf verrechnet.',
    },
  },
  {
    // Critic 25.11 (area 12): who deducts an open advance from the net. false (default) keeps today's offset and
    // the run warns of the double-dock risk; true trusts the payroll program's net and offsets nothing.
    key: 'payroll.advance_deducted_by_provider',
    schema: { type: 'boolean' },
    default: false,
    owningCapability: 'post',
    dialCapability: 'pay',
    humanOnly: true,
    area: { id: 'Q02', label: { en: 'Net wages', 'de-CH': 'Nettolöhne' } },
    label: { en: 'The payroll program deducts advances', 'de-CH': 'Das Lohnprogramm zieht Vorschüsse ab' },
    description: {
      en: 'false (default): the net-pay run deducts each open advance from the listed net and warns that a net the payroll program already reduced is docked twice. true: the listed net already carries the deduction, so the run offsets nothing.',
      'de-CH': 'aus (Standard): der Lohnlauf zieht jeden offenen Vorschuss vom gelisteten Nettolohn ab und warnt, dass ein Nettolohn, den das Lohnprogramm schon gekürzt hat, doppelt gekürzt wird. ein: der gelistete Nettolohn enthält den Abzug schon, der Lohnlauf verrechnet nichts.',
    },
  },
  {
    key: 'payroll.spesen_with_salary',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'post',
    dialCapability: 'pay',
    humanOnly: true,
    area: { id: 'Q02', label: { en: 'Net wages', 'de-CH': 'Nettolöhne' } },
    label: { en: 'Pay Spesen with the salary', 'de-CH': 'Spesen mit dem Lohn auszahlen' },
    description: {
      en: 'off (default): Spesen are paid on their own. on: the net-pay run pays each person\'s approved Spesen claims to the salary IBAN, one transfer per claim, and settles each through its own reimbursement on 2260.',
      'de-CH': 'aus (Standard): Spesen zahlst du separat aus. ein: der Lohnlauf zahlt die genehmigten Spesen jeder Person auf ihr Lohnkonto, eine Überweisung pro Abrechnung, und gleicht jede mit ihrer eigenen Rückerstattung auf 2260 aus.',
    },
  },
  {
    key: 'payroll.advance_account',
    schema: { type: 'string', maxLength: 16 },
    default: '1140',
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'Q02', label: { en: 'Net wages', 'de-CH': 'Nettolöhne' } },
    label: { en: 'Account for salary advances', 'de-CH': 'Konto für Lohnvorschüsse' },
    description: {
      en: 'The receivable an advance is booked to. Default 1140 Vorschüsse und Darlehen; create it in the chart before the first advance.',
      'de-CH': 'Die Forderung, auf die ein Vorschuss gebucht wird. Standard 1140 Vorschüsse und Darlehen; lege das Konto vor dem ersten Vorschuss im Kontenplan an.',
    },
  },
  {
    key: 'payroll.store_slips',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'hr.payroll',
    dialCapability: 'customize',
    area: { id: 'Q02', label: { en: 'Net wages', 'de-CH': 'Nettolöhne' } },
    label: { en: 'File payslips and Lohnausweise', 'de-CH': 'Lohnabrechnungen und Lohnausweise ablegen' },
    description: {
      en: 'off (default): the provider keeps them. on: TILL files them per person, readable only with the payroll right; a corrected Lohnausweis is a new version, both kept.',
      'de-CH': 'aus (Standard): der Anbieter bewahrt sie auf. ein: TILL legt sie pro Person ab, lesbar nur mit dem Lohnrecht; ein korrigierter Lohnausweis ist eine neue Version, beide bleiben.',
    },
  },
  {
    key: 'hr.retention_years',
    schema: { type: 'integer', min: 10, max: 30 },
    default: 10,
    owningCapability: 'hr.payroll',
    dialCapability: 'customize',
    area: { id: 'Q02', label: { en: 'Net wages', 'de-CH': 'Nettolöhne' } },
    label: { en: 'Keep payroll records for', 'de-CH': 'Lohnunterlagen aufbewahren' },
    description: {
      en: 'Years after the end of the year a payroll file is kept and cannot be deleted (OR 958f: at least 10).',
      'de-CH': 'Jahre nach Jahresende, während derer eine Lohnunterlage bleibt und nicht gelöscht werden kann (OR 958f: mindestens 10).',
    },
  },
  // D204 (16.11.2026): `payroll.nonregular_reason` (D173 Q14) is retired. No run is refused for a missing
  // reason (A03 §11), so the key gated nothing; a stored row of it is ignored (no reader, no listing).
  // --- Q05 (D242), the payroll reports and import --------------------------------------------------
  // lo-imp-columnmap: when the Lohn card shows the column mapping step. `auto` (default) keeps today's flow for a
  // file that already carries the canonical columns; `always` shows the step for every file. Presentation only:
  // the preview still shows every line before anything posts.
  {
    key: 'payroll.column_map_step',
    schema: { type: 'enum', values: ['auto', 'always'] },
    default: 'auto',
    owningCapability: 'post',
    dialCapability: 'customize',
    area: { id: 'Q05', label: { en: 'Payroll', 'de-CH': 'Lohn' } },
    label: { en: 'Column mapping step for a wage file', 'de-CH': 'Spalten der Lohndatei zuordnen' },
    description: {
      en: 'auto (default): the mapping step opens only when the file lacks a required column. always: it opens for every file.',
      'de-CH': 'auto (Standard): Die Zuordnung öffnet sich nur, wenn der Datei eine nötige Spalte fehlt. always: Sie öffnet sich bei jeder Datei.',
    },
  },
  // lo-rep-year (picker: off by default): the year view on the Lohn tab. The read `payroll_year` answers either way.
  {
    key: 'payroll.year_view',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'hr.manage',
    dialCapability: 'customize',
    area: { id: 'Q05', label: { en: 'Payroll', 'de-CH': 'Lohn' } },
    label: { en: 'Payroll year view', 'de-CH': 'Lohnjahr anzeigen' },
    description: {
      en: 'off (default): the Lohn tab shows the history only. on: it also shows the twelve months with run kinds, reversals, wage cost, headcount and full-time equivalents.',
      'de-CH': 'off (Standard): Der Lohn-Tab zeigt nur den Verlauf. on: Er zeigt auch die zwölf Monate mit Lauf-Arten, Stornos, Lohnaufwand, Personen und Vollzeitstellen.',
    },
  },
  // lo-rep-year: which accounts the year view sums as wage cost (net debit minus credit on the wage journals). A read.
  {
    key: 'payroll.cost_accounts',
    schema: { type: 'string', maxLength: 200 },
    default: '5000-5999',
    owningCapability: 'hr.manage',
    dialCapability: 'customize',
    area: { id: 'Q05', label: { en: 'Payroll', 'de-CH': 'Lohn' } },
    label: { en: 'Wage cost accounts', 'de-CH': 'Konten des Lohnaufwands' },
    description: {
      en: 'Account numbers or ranges, comma separated (5000-5999 by default). A value that does not parse reads as the default.',
      'de-CH': 'Kontonummern oder Bereiche, mit Komma getrennt (Standard 5000-5999). Ein Wert, der sich nicht lesen lässt, gilt als Standard.',
    },
  },
  // lo-rep-headcount: who counts in a month. `month_end` (default) is the usual statistics basis.
  {
    key: 'payroll.headcount_basis',
    schema: { type: 'enum', values: ['month_end', 'any_day'] },
    default: 'month_end',
    owningCapability: 'hr.manage',
    dialCapability: 'customize',
    area: { id: 'Q05', label: { en: 'Payroll', 'de-CH': 'Lohn' } },
    label: { en: 'Who counts in a month', 'de-CH': 'Wer in einem Monat zählt' },
    description: {
      en: 'month_end (default): employed on the last day of the month. any_day: employed on at least one day of the month.',
      'de-CH': 'month_end (Standard): am letzten Tag des Monats angestellt. any_day: an mindestens einem Tag des Monats angestellt.',
    },
  },
  // lo-ye-recon: which accounts hold the booked wage compared with the declared AHV wage sum. A check, never a posting.
  {
    key: 'payroll.recon_accounts',
    schema: { type: 'string', maxLength: 200 },
    default: '5000-5099',
    owningCapability: 'hr.manage',
    dialCapability: 'customize',
    area: { id: 'Q05', label: { en: 'Payroll', 'de-CH': 'Lohn' } },
    label: { en: 'Accounts of the booked wage for the AHV check', 'de-CH': 'Konten des gebuchten Lohns für den AHV-Abgleich' },
    description: {
      en: 'Account numbers or ranges, comma separated (5000-5099 by default), whose year balance is compared with the AHV wage sum the payroll declared.',
      'de-CH': 'Kontonummern oder Bereiche, mit Komma getrennt (Standard 5000-5099), deren Jahressaldo mit der gemeldeten AHV-Lohnsumme verglichen wird.',
    },
  },
  // lo-imp-bexio (picker: off by default): employees from a bexio Lohn export, through E02's own upsert.
  {
    key: 'migration.bexio_payroll',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'hr.manage',
    dialCapability: 'customize',
    area: { id: 'Q05', label: { en: 'Payroll', 'de-CH': 'Lohn' } },
    label: { en: 'Employees from bexio Lohn', 'de-CH': 'Mitarbeitende aus bexio Lohn' },
    description: {
      en: 'off (default): no bexio employee import. on: a bexio Lohn employee export can be previewed and taken over as employees.',
      'de-CH': 'off (Standard): kein Import aus bexio. on: Einen Mitarbeitenden-Export aus bexio Lohn kannst du prüfen und als Mitarbeitende übernehmen.',
    },
  },
  {
    key: 'migration.payroll_iban_scope',
    schema: { type: 'enum', values: ['ch_li', 'any'] },
    default: 'ch_li',
    owningCapability: 'hr.manage',
    dialCapability: 'customize',
    area: { id: 'Q05', label: { en: 'Payroll', 'de-CH': 'Lohn' } },
    label: { en: 'Salary accounts in a migration', 'de-CH': 'Lohnkonten in der Datenübernahme' },
    description: {
      en: 'ch_li (default): a salary IBAN taken over from a payroll master file must be Swiss or Liechtenstein; any other is refused iban_not_ch_li. any: any valid IBAN is taken over.',
      'de-CH': 'ch_li (Standard): eine Lohn-IBAN aus einer Lohnstammdaten-Datei muss aus der Schweiz oder Liechtenstein sein; jede andere wird mit iban_not_ch_li abgelehnt. any: jede gültige IBAN wird übernommen.',
    },
  },
  {
    key: 'migration.payroll_error_rows',
    schema: { type: 'enum', values: ['refuse', 'skip'] },
    default: 'refuse',
    owningCapability: 'hr.manage',
    dialCapability: 'customize',
    area: { id: 'Q05', label: { en: 'Payroll', 'de-CH': 'Lohn' } },
    label: { en: 'Payroll master rows in error', 'de-CH': 'Fehlerhafte Zeilen der Lohnstammdaten' },
    description: {
      en: 'refuse (default): one row in error refuses the whole payroll master file, every such row named. skip: the rows in error are left out and named, the others are taken over.',
      'de-CH': 'refuse (Standard): eine fehlerhafte Zeile lehnt die ganze Lohnstammdaten-Datei ab, jede solche Zeile benannt. skip: fehlerhafte Zeilen bleiben weg und werden benannt, die anderen werden übernommen.',
    },
  },
  // --- G09 tracked stock in the Datenübernahme (D268) -----------------------------------------------------
  // None of the three changes a figure: the stock value still ties to A04's opening entry at zero tolerance.
  // They decide what the takeover does with J01's master data, quantity and master data only, so each is owned by `manage_settings` like J01's own stock settings.
  {
    key: 'migration.stock_tracking_from_file',
    schema: { type: 'enum', values: ['enable', 'refuse'] },
    default: 'enable',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'G09', label: { en: 'Migration', 'de-CH': 'Datenübernahme' } },
    label: { en: 'Lot and serial tracking from the stock file', 'de-CH': 'Chargen und Seriennummern aus der Bestandesdatei' },
    description: {
      en: 'enable (default): a stock row that carries a lot or a serial number turns tracking on for an item that is not tracked yet and holds no stock. refuse: such a row is refused item_not_tracked until the item is set to lot or serial tracking.',
      'de-CH': 'enable (Standard): Eine Bestandeszeile mit Charge oder Seriennummer schaltet die Verfolgung für einen Artikel ein, der noch keine hat und keinen Bestand führt. refuse: Eine solche Zeile wird mit item_not_tracked abgelehnt, bis du den Artikel auf Chargen oder Seriennummern stellst.',
    },
  },
  {
    key: 'migration.stock_missing_masters',
    schema: { type: 'enum', values: ['create', 'refuse'] },
    default: 'create',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'G09', label: { en: 'Migration', 'de-CH': 'Datenübernahme' } },
    label: { en: 'Unknown lots and serial numbers in the stock file', 'de-CH': 'Unbekannte Chargen und Seriennummern in der Bestandesdatei' },
    description: {
      en: 'create (default): a lot or serial number the stock file names and TILL does not know is created with the opening stock. refuse: the row is refused lot_unmapped or serial_unmapped; create the lot or serial first.',
      'de-CH': 'create (Standard): Eine Charge oder Seriennummer, die in der Bestandesdatei steht und die TILL nicht kennt, wird mit dem Anfangsbestand angelegt. refuse: Die Zeile wird mit lot_unmapped oder serial_unmapped abgelehnt; lege die Charge oder Seriennummer zuerst an.',
    },
  },
  {
    key: 'migration.stock_lot_expiry',
    schema: { type: 'enum', values: ['refuse', 'keep_existing'] },
    default: 'refuse',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'G09', label: { en: 'Migration', 'de-CH': 'Datenübernahme' } },
    label: { en: 'Expiry date that differs from the lot', 'de-CH': 'Verfalldatum weicht von der Charge ab' },
    description: {
      en: 'refuse (default): a stock row whose expiry date differs from the date of a lot already in TILL is refused lot_expiry_differs. keep_existing: the date of the lot stands and the row is listed in the preview.',
      'de-CH': 'refuse (Standard): Eine Bestandeszeile, deren Verfalldatum vom Datum einer Charge in TILL abweicht, wird mit lot_expiry_differs abgelehnt. keep_existing: Das Datum der Charge gilt, und die Zeile steht in der Vorschau.',
    },
  },
  // --- Q04, Lohnstammdaten und Übergabe (D242) ----------------------------------------------------------
  // Every behaviour is a setting whose default keeps today's behaviour (D172, U3). None changes what money
  // does: Q04 posts nothing, so each is owned by `hr.manage` and drafts under `customize`.
  ...Q04_SETTINGS,
  // --- H06, the asset disposal ---------------------------------------------------------------------
  // D191 (owner Q4, 15.10.2026): what `asset_transaction_reverse` does with a disposal whose linked
  // proceeds document (an invoice or an incoming payment) still stands. `refuse` is the decided rule
  // (`proceeds_settled`, undo the money act first; one case may differ by the audited
  // `overrideProceedsCheck`); `warn` reverses and names the standing document in `warnings`; `off` does
  // not check. It changes what money does, so it is owned by `post` and drafts under the `post` family,
  // the capability and family `asset_transaction_reverse` itself uses (never cheaper).
  {
    key: 'assets.proceeds_check',
    schema: { type: 'enum', values: ['refuse', 'warn', 'off'] },
    default: 'refuse',
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'H06', label: { en: 'Fixed assets', 'de-CH': 'Anlagen' } },
    label: { en: 'Reversing a disposal whose proceeds document stands', 'de-CH': 'Abgang stornieren, solange sein Erlösbeleg gilt' },
    description: {
      en: 'When a disposal names its proceeds invoice or payment and that document still stands: refuse the reversal (default), reverse with a warning, or do not check.',
      'de-CH': 'Wenn ein Abgang seine Erlösrechnung oder Zahlung nennt und dieser Beleg noch gilt: das Stornieren ablehnen (Standard), mit Warnung stornieren oder nicht prüfen.',
    },
  },
  // D192 (owner 09.11.2026, D191 point 8): how a disposal linked to an invoice books its proceeds.
  // `clear_via_document` (default) derives the proceeds from the invoice's one sale line and debits that
  // line's account, so the sale and its VAT count once, on the invoice; `book_proceeds` is D191's
  // behaviour (the caller's account and amount, warned when that double counts). It changes what money
  // does, so it is owned by `post` and drafts under the `post` family, as `asset_dispose` does.
  {
    key: 'assets.proceeds_booking',
    schema: { type: 'enum', values: ['clear_via_document', 'book_proceeds'] },
    default: 'clear_via_document',
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'H06', label: { en: 'Fixed assets', 'de-CH': 'Anlagen' } },
    label: { en: 'Proceeds of a disposal linked to an invoice', 'de-CH': 'Erlös eines Abgangs mit Rechnung' },
    description: {
      en: 'Clear via the invoice: the disposal takes its proceeds from the invoice and counts the sale once (default). Book proceeds: the disposal books the proceeds you enter.',
      'de-CH': 'Über die Rechnung ausgleichen: Der Abgang übernimmt den Erlös aus der Rechnung und zählt den Verkauf einmal (Standard). Erlös buchen: Der Abgang bucht den Erlös, den du eingibst.',
    },
  },
  // D192 point 11 (owner option b, 10.11.2026): a disposal whose invoice falls in the other financial
  // year. `post_abgrenzung` (default) posts the A38 Abgrenzung in the same transaction, so both years are
  // right; `refuse` asks the person to date the disposal in the invoice's year. Both give correct books.
  {
    key: 'assets.cross_year_sale',
    schema: { type: 'enum', values: ['post_abgrenzung', 'refuse'] },
    default: 'post_abgrenzung',
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'H06', label: { en: 'Fixed assets', 'de-CH': 'Anlagen' } },
    label: { en: 'Disposal and invoice in different financial years', 'de-CH': 'Abgang und Rechnung in verschiedenen Geschäftsjahren' },
    description: {
      en: 'Post the Abgrenzung with the disposal, so both years are right (default), or refuse and ask for a date in the invoice\'s year.',
      'de-CH': 'Die Abgrenzung mit dem Abgang buchen, damit beide Jahre stimmen (Standard), oder ablehnen und ein Datum im Jahr der Rechnung verlangen.',
    },
  },
  // --- D241, area 11 Anlagen (the owner's picks of 24.11.2026): each picked behaviour is a setting.
  {
    key: 'assets.period_gap',
    schema: { type: 'enum', values: ['warn', 'reject'] },
    default: 'warn',
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'H06', label: { en: 'Fixed assets', 'de-CH': 'Anlagen' } },
    label: { en: 'A skipped depreciation month', 'de-CH': 'Ein ausgelassener Abschreibungsmonat' },
    description: {
      en: 'Warn and catch it up in the next run, naming the month before anything posts (default), or refuse the later run until the missing month is run.',
      'de-CH': 'Warnen und im nächsten Lauf nachholen, mit dem Monat genannt, bevor etwas bucht (Standard), oder den späteren Lauf ablehnen, bis der fehlende Monat gelaufen ist.',
    },
  },
  {
    key: 'assets.pro_rata',
    schema: { type: 'enum', values: ['full_period', 'actual_days', 'next_month'] },
    default: 'full_period',
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'H06', label: { en: 'Fixed assets', 'de-CH': 'Anlagen' } },
    label: { en: 'The first depreciation month', 'de-CH': 'Der erste Abschreibungsmonat' },
    description: {
      en: 'From the start month as a whole month (default), by the days in service, or from the following month.',
      'de-CH': 'Ab dem Startmonat als ganzer Monat (Standard), nach Tagen oder ab dem Folgemonat.',
    },
  },
  {
    key: 'assets.declining_base',
    schema: { type: 'enum', values: ['year_opening', 'book_value'] },
    default: 'year_opening',
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'H06', label: { en: 'Fixed assets', 'de-CH': 'Anlagen' } },
    label: { en: 'Base of the degressive rate', 'de-CH': 'Grundlage des degressiven Satzes' },
    description: {
      en: 'The book value at the start of the year, as the ESTV Merkblatt A 1995 rates are yearly (default), or the book value of each month.',
      'de-CH': 'Der Buchwert am Jahresanfang, weil die Sätze des ESTV-Merkblatts A 1995 Jahressätze sind (Standard), oder der Buchwert jedes Monats.',
    },
  },
  {
    key: 'assets.immediate_pct_bp',
    schema: { type: 'integer', min: 1, max: 10000 },
    default: 10000,
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'H06', label: { en: 'Fixed assets', 'de-CH': 'Anlagen' } },
    label: { en: 'Share of a Sofortabschreibung (basis points)', 'de-CH': 'Anteil der Sofortabschreibung (Basispunkte)' },
    description: {
      en: 'What the first year writes off, down to CHF 1. 10000 is 100 percent; the practice of your canton decides.',
      'de-CH': 'Was das erste Jahr abschreibt, bis auf CHF 1. 10000 sind 100 Prozent; die Praxis deines Kantons entscheidet.',
    },
  },
  {
    key: 'assets.immediate_years',
    schema: { type: 'integer', min: 1, max: 2 },
    default: 1,
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'H06', label: { en: 'Fixed assets', 'de-CH': 'Anlagen' } },
    label: { en: 'Years of a Sofortabschreibung', 'de-CH': 'Jahre der Sofortabschreibung' },
    description: {
      en: 'Over how many years the share is written off: 1 (default), or 2 for energy-saving plants at half each year. After them the asset continues at its rate.',
      'de-CH': 'Über wie viele Jahre der Anteil abgeschrieben wird: 1 (Standard) oder 2, etwa für energiesparende Anlagen je zur Hälfte. Danach läuft die Anlage zu ihrem Satz weiter.',
    },
  },
  {
    key: 'assets.input_tax_account',
    schema: { type: 'string', maxLength: 20 },
    default: '1171',
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'H06', label: { en: 'Fixed assets', 'de-CH': 'Anlagen' } },
    label: { en: 'Input tax account of a purchase', 'de-CH': 'Vorsteuerkonto eines Kaufs' },
    description: {
      en: 'The account number the input tax of an asset purchase goes to when you name none: 1171, investments (Ziffer 405), else 1170.',
      'de-CH': 'Die Kontonummer für die Vorsteuer eines Anlagekaufs, wenn du keine nennst: 1171, Investitionen (Ziffer 405), sonst 1170.',
    },
  },
  {
    key: 'assets.leased_capitalise',
    schema: { type: 'enum', values: ['refuse', 'allow'] },
    default: 'refuse',
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'H06', label: { en: 'Fixed assets', 'de-CH': 'Anlagen' } },
    label: { en: 'Capitalise a leased asset', 'de-CH': 'Eine geleaste Anlage aktivieren' },
    description: {
      en: 'A leased asset stays at cost 0 with its lease debt (default), or is capitalised like a purchase, as for a finance lease.',
      'de-CH': 'Eine geleaste Anlage bleibt bei Kosten 0 mit ihrer Leasingschuld (Standard) oder wird wie ein Kauf aktiviert, etwa bei einem Finanzierungsleasing.',
    },
  },
  {
    key: 'assets.run_granularity',
    schema: { type: 'enum', values: ['detailed', 'summarised'] },
    default: 'detailed',
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'H06', label: { en: 'Fixed assets', 'de-CH': 'Anlagen' } },
    label: { en: 'Lines of a depreciation run', 'de-CH': 'Zeilen eines Abschreibungslaufs' },
    description: {
      en: 'One line per asset (default) or one per account and cost centre.',
      'de-CH': 'Eine Zeile pro Anlage (Standard) oder eine pro Konto und Kostenstelle.',
    },
  },
  {
    key: 'assets.run_frequency',
    schema: { type: 'enum', values: ['monthly', 'quarterly', 'yearly'] },
    default: 'monthly',
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'H06', label: { en: 'Fixed assets', 'de-CH': 'Anlagen' } },
    label: { en: 'How often you book depreciation', 'de-CH': 'Wie oft du Abschreibungen buchst' },
    description: {
      en: 'Monthly (default for existing books), quarterly or yearly (new books start yearly). The run and the year-close checklist follow it.',
      'de-CH': 'Monatlich (Standard für bestehende Bücher), quartalsweise oder jährlich (neue Bücher starten jährlich). Der Lauf und die Jahresabschluss-Checkliste folgen dem.',
    },
  },
  {
    key: 'assets.auto_run',
    schema: { type: 'boolean' },
    default: false,
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'H06', label: { en: 'Fixed assets', 'de-CH': 'Anlagen' } },
    label: { en: 'Prepare the depreciation run for you', 'de-CH': 'Den Abschreibungslauf für dich vorbereiten' },
    description: {
      en: 'When on, the run of each period is prepared as a draft at its end; posting stays yours.',
      'de-CH': 'Wenn ein, wird der Lauf jeder Periode an ihrem Ende als Entwurf vorbereitet; buchen bleibt bei dir.',
    },
  },
  {
    key: 'assets.direct_sale_vat',
    schema: { type: 'enum', values: ['warn', 'refuse', 'off'] },
    default: 'warn',
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'H06', label: { en: 'Fixed assets', 'de-CH': 'Anlagen' } },
    label: { en: 'A sale booked without an invoice', 'de-CH': 'Ein Verkauf ohne Rechnung' },
    description: {
      en: 'Warn that the VAT is missing and offer an invoice (default), refuse, or do not check.',
      'de-CH': 'Warnen, dass die MWST fehlt, und eine Rechnung anbieten (Standard), ablehnen oder nicht prüfen.',
    },
  },
  {
    key: 'assets.disposal_after_depreciation',
    schema: { type: 'enum', values: ['warn', 'refuse'] },
    default: 'warn',
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'H06', label: { en: 'Fixed assets', 'de-CH': 'Anlagen' } },
    label: { en: 'A disposal dated before the last depreciated month', 'de-CH': 'Ein Abgang vor dem letzten abgeschriebenen Monat' },
    description: {
      en: 'Warn and name the run to reverse (default), or refuse.',
      'de-CH': 'Warnen und den Lauf nennen, der zu stornieren ist (Standard), oder ablehnen.',
    },
  },
  {
    key: 'assets.gain_account',
    schema: { type: 'string', maxLength: 20 },
    default: '8514',
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'H06', label: { en: 'Fixed assets', 'de-CH': 'Anlagen' } },
    label: { en: 'Account for the gain on a disposal', 'de-CH': 'Konto für den Gewinn aus einem Abgang' },
    description: {
      en: 'The account number a disposal books a gain on when you name none.',
      'de-CH': 'Die Kontonummer, auf die ein Abgang einen Gewinn bucht, wenn du keine nennst.',
    },
  },
  {
    key: 'assets.loss_account',
    schema: { type: 'string', maxLength: 20 },
    default: '6800',
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'H06', label: { en: 'Fixed assets', 'de-CH': 'Anlagen' } },
    label: { en: 'Account for the loss on a disposal', 'de-CH': 'Konto für den Verlust aus einem Abgang' },
    description: {
      en: 'The account number a disposal books a loss on when you name none.',
      'de-CH': 'Die Kontonummer, auf die ein Abgang einen Verlust bucht, wenn du keine nennst.',
    },
  },
  {
    key: 'assets.depreciate_to_disposal',
    schema: { type: 'boolean' },
    default: false,
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'H06', label: { en: 'Fixed assets', 'de-CH': 'Anlagen' } },
    label: { en: 'Depreciate up to the disposal date', 'de-CH': 'Bis zum Abgang abschreiben' },
    description: {
      en: 'When on, a disposal first charges the months up to its date; off, the gain or loss carries the rest.',
      'de-CH': 'Wenn ein, schreibt ein Abgang zuerst die Monate bis zu seinem Datum ab; aus, trägt der Gewinn oder Verlust den Rest.',
    },
  },
  {
    key: 'assets.related_party_check',
    schema: { type: 'boolean' },
    default: false,
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'H06', label: { en: 'Fixed assets', 'de-CH': 'Anlagen' } },
    label: { en: 'Sale to a related party below book value', 'de-CH': 'Verkauf an Nahestehende unter dem Buchwert' },
    description: {
      en: 'When on, a sale to a shareholder or relative below book value warns and names the value between independent parties.',
      'de-CH': 'Wenn ein, warnt ein Verkauf an Gesellschafter oder Verwandte unter dem Buchwert und nennt den Wert unter unabhängigen Dritten.',
    },
  },
  {
    key: 'assets.capitalise_min_rappen',
    schema: { type: 'integer', min: 0, max: 100000000 },
    default: 0,
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'H06', label: { en: 'Fixed assets', 'de-CH': 'Anlagen' } },
    label: { en: 'Capitalisation threshold (Rappen)', 'de-CH': 'Aktivierungsgrenze (Rappen)' },
    description: {
      en: 'Below this amount a purchase is not capitalised: it is booked as an expense, or refused (the next setting), and TILL tells you. 0 means no threshold.',
      'de-CH': 'Unter diesem Betrag wird ein Kauf nicht aktiviert: er wird als Aufwand gebucht oder abgelehnt (nächste Einstellung), und TILL sagt es dir. 0 heisst keine Grenze.',
    },
  },
  {
    key: 'assets.below_threshold_booking',
    schema: { type: 'enum', values: ['expense', 'refuse'] },
    default: 'expense',
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'H06', label: { en: 'Fixed assets', 'de-CH': 'Anlagen' } },
    label: { en: 'A purchase below the threshold', 'de-CH': 'Ein Kauf unter der Aktivierungsgrenze' },
    description: {
      en: 'Booked as an expense on the asset expense account (default), or refused so you book it yourself.',
      'de-CH': 'Wird als Aufwand auf das Aufwandkonto der Anlage gebucht (Standard) oder abgelehnt, damit du ihn selbst buchst.',
    },
  },
  {
    key: 'assets.extra_depreciation',
    schema: { type: 'boolean' },
    default: false,
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'H06', label: { en: 'Fixed assets', 'de-CH': 'Anlagen' } },
    label: { en: 'Extra depreciation and impairments', 'de-CH': 'Zusätzliche Abschreibungen und Wertberichtigungen' },
    description: {
      en: 'When on, you book an extra depreciation (stille Reserven) or an impairment on an asset, with a reason.',
      'de-CH': 'Wenn ein, buchst du auf einer Anlage eine zusätzliche Abschreibung (stille Reserven) oder eine Wertberichtigung, mit Grund.',
    },
  },
  {
    key: 'assets.method_change',
    schema: { type: 'boolean' },
    default: false,
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'H06', label: { en: 'Fixed assets', 'de-CH': 'Anlagen' } },
    label: { en: 'Change method or useful life later', 'de-CH': 'Methode oder Nutzungsdauer später ändern' },
    description: {
      en: 'When on, you change the method, useful life or rate of an asset from a period on, with a reason for the notes.',
      'de-CH': 'Wenn ein, änderst du Methode, Nutzungsdauer oder Satz einer Anlage ab einer Periode, mit Grund für den Anhang.',
    },
  },
  {
    key: 'assets.split',
    schema: { type: 'boolean' },
    default: false,
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'H06', label: { en: 'Fixed assets', 'de-CH': 'Anlagen' } },
    label: { en: 'Split an asset', 'de-CH': 'Eine Anlage teilen' },
    description: {
      en: 'When on, you split an asset in two, cost and depreciation divided in one step.',
      'de-CH': 'Wenn ein, teilst du eine Anlage in zwei, Kosten und Abschreibungen in einem Schritt aufgeteilt.',
    },
  },
  {
    key: 'assets.private_use',
    schema: { type: 'boolean' },
    default: false,
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'H06', label: { en: 'Fixed assets', 'de-CH': 'Anlagen' } },
    label: { en: 'Private share of a business car', 'de-CH': 'Privatanteil eines Geschäftsautos' },
    description: {
      en: 'When on, a vehicle with a private share books it per month (0.9 percent of the net purchase price, at least CHF 150, VAT included).',
      'de-CH': 'Wenn ein, bucht ein Fahrzeug mit Privatanteil diesen pro Monat (0,9 Prozent des Nettokaufpreises, mindestens CHF 150, inklusive MWST).',
    },
  },
  {
    key: 'assets.private_share_bp',
    schema: { type: 'integer', min: 1, max: 10000 },
    default: 90,
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'H06', label: { en: 'Fixed assets', 'de-CH': 'Anlagen' } },
    label: { en: 'Private share a month (basis points)', 'de-CH': 'Privatanteil pro Monat (Basispunkte)' },
    description: {
      en: 'The share a new vehicle with private use suggests: 90 is 0.9 percent of the net purchase price a month.',
      'de-CH': 'Der Anteil, den ein neues Fahrzeug mit Privatnutzung vorschlägt: 90 sind 0,9 Prozent des Nettokaufpreises im Monat.',
    },
  },
  {
    key: 'assets.private_share_min_rappen',
    schema: { type: 'integer', min: 0, max: 10000000 },
    default: 15000,
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'H06', label: { en: 'Fixed assets', 'de-CH': 'Anlagen' } },
    label: { en: 'Least private share a month (Rappen)', 'de-CH': 'Mindest-Privatanteil pro Monat (Rappen)' },
    description: {
      en: 'The private share is never below this a month: 15000 is CHF 150.',
      'de-CH': 'Der Privatanteil ist pro Monat nie tiefer: 15000 sind CHF 150.',
    },
  },
  {
    key: 'assets.private_share_debit_account',
    schema: { type: 'string', maxLength: 20 },
    default: '2850',
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'H06', label: { en: 'Fixed assets', 'de-CH': 'Anlagen' } },
    label: { en: 'Account the private share is charged to', 'de-CH': 'Konto, dem der Privatanteil belastet wird' },
    description: {
      en: 'The account number the share is charged to: 2850, the owner private account (a company points it at its own).',
      'de-CH': 'Die Kontonummer, der der Anteil belastet wird: 2850, das Privatkonto (eine Gesellschaft wählt ihr eigenes).',
    },
  },
  {
    key: 'assets.private_share_credit_account',
    schema: { type: 'string', maxLength: 20 },
    default: '6200',
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'H06', label: { en: 'Fixed assets', 'de-CH': 'Anlagen' } },
    label: { en: 'Account the private share relieves', 'de-CH': 'Konto, das der Privatanteil entlastet' },
    description: {
      en: 'The account number the share is credited to: 6200, the vehicle costs.',
      'de-CH': 'Die Kontonummer, der der Anteil gutgeschrieben wird: 6200, die Fahrzeugkosten.',
    },
  },
  {
    key: 'assets.private_share_tax_code',
    schema: { type: 'string', maxLength: 20 },
    default: 'UST81',
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'H06', label: { en: 'Fixed assets', 'de-CH': 'Anlagen' } },
    label: { en: 'VAT code of the private share', 'de-CH': 'MWST-Code des Privatanteils' },
    description: {
      en: 'In an effektiv book the VAT the share contains goes to 2200 under this code (Ziffer 200).',
      'de-CH': 'In einem effektiv abgerechneten Buch geht die MWST im Anteil unter diesem Code auf 2200 (Ziffer 200).',
    },
  },
  {
    key: 'assets.zeitwert_years',
    schema: { type: 'enum', values: ['tax_periods', 'full_years', 'started_years'] },
    default: 'tax_periods',
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'H06', label: { en: 'Fixed assets', 'de-CH': 'Anlagen' } },
    label: { en: 'Years of the input tax Zeitwert', 'de-CH': 'Jahre des Vorsteuer-Zeitwerts' },
    description: {
      en: 'How the years of use count for the Zeitwert: by tax period, the first one whole and the running one not at all (MWSTV Art. 70, default), completed years, or every calendar year begun.',
      'de-CH': 'Wie die Nutzungsjahre für den Zeitwert zählen: nach Steuerperioden, die erste ganz und die laufende nicht (MWSTV Art. 70, Standard), abgelaufene Jahre oder jedes angefangene Kalenderjahr.',
    },
  },
  {
    key: 'assets.input_tax_tracking',
    schema: { type: 'boolean' },
    default: false,
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'H06', label: { en: 'Fixed assets', 'de-CH': 'Anlagen' } },
    label: { en: 'Track the input tax Zeitwert', 'de-CH': 'Vorsteuer-Zeitwert verfolgen' },
    description: {
      en: 'When on, an asset shows the input tax still to correct on a change of use (MWSTG 31 and 32).',
      'de-CH': 'Wenn ein, zeigt eine Anlage die Vorsteuer, die bei einer Nutzungsänderung noch zu korrigieren ist (MWSTG 31 und 32).',
    },
  },
  {
    key: 'assets.draft_from_bill',
    schema: { type: 'boolean' },
    default: false,
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'H06', label: { en: 'Fixed assets', 'de-CH': 'Anlagen' } },
    label: { en: 'Draft an asset from a posted bill line', 'de-CH': 'Anlage aus einer gebuchten Rechnungszeile entwerfen' },
    description: {
      en: 'When on, a posted bill line on an asset account creates the asset as a draft for you.',
      'de-CH': 'Wenn ein, legt eine gebuchte Rechnungszeile auf einem Anlagekonto die Anlage für dich als Entwurf an.',
    },
  },
  {
    key: 'assets.warranty_reminder_days',
    schema: { type: 'integer', min: 0, max: 365, unit: 'days' },
    default: 0,
    owningCapability: 'manage_master_data',
    dialCapability: 'customize',
    area: { id: 'H06', label: { en: 'Fixed assets', 'de-CH': 'Anlagen' } },
    label: { en: 'Warranty reminder ahead (days)', 'de-CH': 'Garantie-Erinnerung im Voraus (Tage)' },
    description: {
      en: 'How many days before a warranty ends TILL reminds you. 0 is off.',
      'de-CH': 'Wie viele Tage vor dem Garantieende TILL dich erinnert. 0 ist aus.',
    },
  },
  {
    key: 'assets.setup_right',
    schema: { type: 'boolean' },
    default: false,
    owningCapability: 'manage_master_data',
    dialCapability: 'customize',
    area: { id: 'H06', label: { en: 'Fixed assets', 'de-CH': 'Anlagen' } },
    label: { en: 'Own right for categories and methods', 'de-CH': 'Eigenes Recht für Kategorien und Methoden' },
    description: {
      en: 'When on, changing asset categories and methods also needs the right assets.setup, beside master data.',
      'de-CH': 'Wenn ein, braucht das Ändern von Anlagekategorien und Methoden zusätzlich das Recht assets.setup, neben den Stammdaten.',
    },
  },
  {
    key: 'assets.category_seed',
    schema: { type: 'enum', values: ['estv_degressive', 'estv_linear', 'none'] },
    default: 'estv_degressive',
    owningCapability: 'manage_master_data',
    dialCapability: 'customize',
    moneyPath: true,
    area: { id: 'H06', label: { en: 'Fixed assets', 'de-CH': 'Anlagen' } },
    label: { en: 'Categories of a new book', 'de-CH': 'Kategorien eines neuen Buchs' },
    description: {
      en: 'The Swiss categories at the ESTV Merkblatt A 1995 rates, degressive (default) or linear at half the rate, or none.',
      'de-CH': 'Die Schweizer Kategorien zu den Sätzen des ESTV-Merkblatts A 1995, degressiv (Standard) oder linear zum halben Satz, oder keine.',
    },
  },
  // D241 (area 11 Anlagen, the owner's picks of 24.11.2026): four optional asset reports, each off by default
  // ("aus als Standard"). A pure read either way: off answers `report_disabled`, so the switch changes no money
  // and nothing that is filed. Owned by the settings right and drafted under `customize`, as every report switch.
  {
    key: 'assets.tax_schedule_report',
    schema: { type: 'boolean' },
    default: false,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'H09', label: { en: 'Fixed assets', 'de-CH': 'Anlagen' } },
    label: { en: 'Immediate write-offs list for the tax return', 'de-CH': 'Liste der Sofortabschreibungen für die Steuererklärung' },
    description: {
      en: 'On: the asset reports list every asset written off at once in its acquisition year. Off (default): the list is not offered.',
      'de-CH': 'Ein: Die Anlagenberichte listen jede Anlage, die im Anschaffungsjahr sofort abgeschrieben wurde. Aus (Standard): Die Liste wird nicht angeboten.',
    },
  },
  {
    key: 'assets.tax_allowable_report',
    schema: { type: 'boolean' },
    default: false,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'H09', label: { en: 'Fixed assets', 'de-CH': 'Anlagen' } },
    label: { en: 'Depreciation above the ESTV rates', 'de-CH': 'Abschreibungen über den ESTV-Sätzen' },
    description: {
      en: 'On: per asset and year the report shows the ESTV Merkblatt A 1995 maximum beside the booked depreciation and the excess as taxed hidden reserves. Off (default): not offered.',
      'de-CH': 'Ein: Pro Anlage und Jahr zeigt der Bericht das Maximum nach ESTV-Merkblatt A 1995 neben der gebuchten Abschreibung und den Überschuss als versteuerte stille Reserven. Aus (Standard): nicht angeboten.',
    },
  },
  {
    key: 'assets.anhang_report',
    schema: { type: 'boolean' },
    default: false,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'H09', label: { en: 'Fixed assets', 'de-CH': 'Anlagen' } },
    label: { en: 'Fixed assets for the notes (Anhang)', 'de-CH': 'Anlagen für den Anhang' },
    description: {
      en: 'On: the report lists pledged assets, assets under retention of title and the remaining leasing liabilities (OR 959c). Off (default): not offered.',
      'de-CH': 'Ein: Der Bericht listet verpfändete Anlagen, Anlagen unter Eigentumsvorbehalt und die offenen Leasingverbindlichkeiten (OR 959c). Aus (Standard): nicht angeboten.',
    },
  },
  {
    key: 'assets.insurance_list',
    schema: { type: 'boolean' },
    default: false,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'H09', label: { en: 'Fixed assets', 'de-CH': 'Anlagen' } },
    label: { en: 'Insurance list', 'de-CH': 'Versicherungsliste' },
    description: {
      en: 'On: the report lists every asset with its insured value and location. Off (default): not offered.',
      'de-CH': 'Ein: Der Bericht listet jede Anlage mit Versicherungswert und Standort. Aus (Standard): nicht angeboten.',
    },
  },
  // D241 an-io-import: what a takeover does with a file that has rows in error. `refuse` (default): nothing is
  // taken over until every row is right, so a register never arrives half. `skip`: the good rows are taken over
  // and the rows in error are listed, to be fixed and imported again (a re-import skips what is already there).
  // It decides what posts, so it is owned by `post` and drafts under `post`, as asset_import does.
  {
    key: 'assets.import_error_rows',
    schema: { type: 'enum', values: ['refuse', 'skip'] },
    default: 'refuse',
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'H09', label: { en: 'Fixed assets', 'de-CH': 'Anlagen' } },
    label: { en: 'Import file with rows in error', 'de-CH': 'Importdatei mit fehlerhaften Zeilen' },
    description: {
      en: 'Refuse (default): nothing is taken over until every row is right. Skip: the good rows are taken over and the rows in error are listed.',
      'de-CH': 'Ablehnen (Standard): Nichts wird übernommen, bis jede Zeile stimmt. Überspringen: Die guten Zeilen werden übernommen, die fehlerhaften aufgelistet.',
    },
  },
  // D241 (area 11, row an-list-bulk, the owner's "aus als Standard"): the register lets a person select several
  // assets and archive or dispose them one after another. Each act is still its own verb call (a dispose with its
  // own preview), so the setting changes what the Studio offers, never what one verb does. Moving several at once
  // (an-loc-bulk-studio) needs no setting: `asset_transfer` takes 1..N assets and never posts.
  {
    key: 'assets.bulk_actions',
    schema: { type: 'boolean' },
    default: false,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'H01', label: { en: 'Fixed assets', 'de-CH': 'Anlagen' } },
    label: { en: 'Archive or dispose several assets in a row', 'de-CH': 'Mehrere Anlagen nacheinander archivieren oder verkaufen' },
    description: {
      en: 'On: in the register you select assets and archive or dispose them one after another, each with its own preview. Off (default): one asset at a time.',
      'de-CH': 'Ein: Im Verzeichnis wählst du Anlagen aus und archivierst oder verkaufst sie nacheinander, jede mit ihrer eigenen Vorschau. Aus (Standard): eine Anlage nach der anderen.',
    },
  },
  // --- A15, the Mahnwesen --------------------------------------------------------------------------
  // D174 (owner Q1, 15.10.2026): what a fee reversal does to the run's UNSENT letters. `re-issue` is the
  // decided rule (the critic-passed behaviour: re-frozen without the fee, then sendable); `hold` is
  // D169's behaviour (the frozen demand stands and send holds the letter as `fee_reversed`). It changes
  // what a customer is sent, so it is owned by `dun` and drafts under the `dun` family, as
  // `dunning_fee_reverse` and `send_dunning_run` do.
  {
    key: 'dunning.refreeze',
    schema: { type: 'enum', values: ['re-issue', 'hold'] },
    default: 're-issue',
    owningCapability: 'dun',
    dialCapability: 'dun',
    area: { id: 'A15', label: { en: 'Dunning', 'de-CH': 'Mahnwesen' } },
    label: { en: 'Unsent letters when a fee is reversed', 'de-CH': 'Offene Briefe bei stornierter Mahngebühr' },
    description: {
      en: 'When a dunning run\'s fee is reversed: re-issue the letters not yet sent without the fee so they can be sent (default), or hold them unsent.',
      'de-CH': 'Wenn die Mahngebühr eines Mahnlaufs storniert wird: noch nicht versandte Briefe ohne die Gebühr neu ausstellen, damit sie versandt werden können (Standard), oder sie zurückhalten.',
    },
  },
  // D174 (owner Q9): the date a RE-ISSUED letter carries. `run_date` (default): the run's date, since
  // under OR 102 a Mahnung takes effect on receipt and this letter was never received. `today`: the day
  // of the re-issue, fixed at the re-freeze (a later change of this setting never re-dates a letter).
  {
    key: 'dunning.letter_date',
    schema: { type: 'enum', values: ['run_date', 'today'] },
    default: 'run_date',
    owningCapability: 'dun',
    dialCapability: 'dun',
    area: { id: 'A15', label: { en: 'Dunning', 'de-CH': 'Mahnwesen' } },
    label: { en: 'Date of a re-issued letter', 'de-CH': 'Datum eines neu ausgestellten Briefs' },
    description: {
      en: 'The date a letter re-issued without a reversed fee carries: the run date (default) or the day it was re-issued.',
      'de-CH': 'Das Datum eines Briefs, der ohne die stornierte Gebühr neu ausgestellt wird: das Datum des Mahnlaufs (Standard) oder der Tag der Neuausstellung.',
    },
  },
  // D233 decisions 1 and 10 (US-A15.9, slice P2): where the Verzugszins note on a reminder starts. Art. 102
  // Abs. 1 OR puts the debtor in default by the Mahnung, so the default counts from the day after the
  // deadline the first reminder names; `first_reminder` counts from its dispatch, `due_date` from the due
  // date for a book whose terms agree a Verfalltag (Abs. 2). It changes a figure on a letter a
  // Betreibungsamt may see, so it is a person's choice (`humanOnly`) under `dun`, like the two above.
  {
    key: 'dunning.interest_from',
    schema: { type: 'enum', values: ['first_reminder_deadline', 'first_reminder', 'due_date'] },
    default: 'first_reminder_deadline',
    owningCapability: 'dun',
    dialCapability: 'dun',
    humanOnly: true,
    area: { id: 'A15', label: { en: 'Dunning', 'de-CH': 'Mahnwesen' } },
    label: { en: 'Default interest starts', 'de-CH': 'Verzugszins ab' },
    description: {
      en: 'Where the default interest note on a reminder starts: the day after the first reminder\'s deadline (default), the day after the first reminder was sent, or the day after the due date (only with an agreed fixed due date).',
      'de-CH': 'Ab wann der Verzugszins auf einer Mahnung zählt: ab dem Tag nach der Frist der ersten Mahnung (Standard), ab dem Tag nach dem Versand der ersten Mahnung oder ab dem Tag nach der Fälligkeit (nur mit vereinbartem Verfalltag).',
    },
  },
  // Integration critic minor 4c (23.11.2026, D233): WHICH first reminder the Verzugszins counts from.
  // `issued` (default, coordinator decision 23.11.2026 for the owner): any issued first reminder, from its letter
  // date, because a letter mailed by post has left only once a person marks it posted (D254 item 5,
  // `mark_dunning_letter_posted`). `sent`: only a first reminder that has left, emailed through TILL or marked as sent
  // by post, its deadline from the later of its letter date and the day it went out (a posted letter's posting day;
  // Art. 102 Abs. 1 OR: the Mahnung takes effect on receipt), for a book that records how its reminders leave. A figure on a letter a
  // Betreibungsamt may see, so a person's choice (`humanOnly`) under `dun`, like the key above.
  {
    key: 'dunning.interest_first_reminder',
    schema: { type: 'enum', values: ['issued', 'sent'] },
    default: 'issued',
    owningCapability: 'dun',
    dialCapability: 'dun',
    humanOnly: true,
    area: { id: 'A15', label: { en: 'Dunning', 'de-CH': 'Mahnwesen' } },
    label: { en: 'Default interest needs a sent first reminder', 'de-CH': 'Verzugszins braucht versandte erste Mahnung' },
    description: {
      en: 'Which first reminder the default interest counts from: any issued one, from its letter date (default), or only one that has left, emailed or marked as sent by post, from the day it went out.',
      'de-CH': 'Ab welcher ersten Mahnung der Verzugszins zählt: ab jeder ausgestellten, ab ihrem Briefdatum (Standard), oder nur ab einer versandten, per E-Mail oder von dir als per Post versandt markiert, ab ihrem Versandtag.',
    },
  },
  // --- A10, the document lifecycle (US-A10.18, slice S5a, D232 decision 14) -----------------------
  // The prices a DUPLICATE takes: `as_copied` (default, decision 14: a repeat job keeps the prices it was
  // sold at) or `current`, which re-prices each item line through D00 (a free line keeps its price). A
  // duplicate is a draft and posts nothing, so the family is `customize`; the person sees every price
  // before issuing. Existing workspaces read the default, which is the only behaviour there was (U3).
  {
    key: 'documents.duplicate.prices',
    schema: { type: 'enum', values: ['as_copied', 'current'] },
    default: 'as_copied',
    owningCapability: 'issue',
    dialCapability: 'customize',
    area: { id: 'A10', label: { en: 'Documents', 'de-CH': 'Belege' } },
    label: { en: 'Prices of a duplicate', 'de-CH': 'Preise eines Duplikats' },
    description: {
      en: 'When a document is duplicated: keep the prices as copied (default) or take the current price of each item.',
      'de-CH': 'Beim Duplizieren eines Belegs: die Preise wie kopiert behalten (Standard) oder den aktuellen Preis jedes Artikels nehmen.',
    },
  },
  // --- A10 US-A10.15 (owner, 02.12.2026): continuing number ranges ("Nummernkreise fortsetzen") ----------------
  // One start per series, a FLOOR for its next number (`core/sales/documentNumbering.ts`): 1 is the D32 default, a
  // book that already issued R-2026-0346 elsewhere sets 347. Forward only (`number_start_below_issued`), an audited
  // reason after a migration or past a gap (`reason_required`). The floor of every year's series: a new year starts
  // at the start in force. MONEY PATH (the number is the statutory identifier and the QRR reference's digits):
  // human-only, drafted under `issue`, never in a package (it acts on this book's own series).
  {
    key: 'documents.number_start.invoice',
    portable: 'book',
    humanOnly: true,
    schema: { type: 'integer', min: 1, max: 999999 },
    default: 1,
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    area: { id: 'A10', label: { en: 'Documents', 'de-CH': 'Belege' } },
    label: { en: 'Start number of invoices', 'de-CH': 'Startnummer der Rechnungen' },
    description: {
      en: 'The next invoice takes at least this number, for example 347 gives R-2026-0347 and then counts on. Only forward, past the highest number used this year. It holds for the year you set it in: a new year starts at 0001 again.',
      'de-CH': 'Die nächste Nummer der Rechnungen ist mindestens diese, zum Beispiel ergibt 347 die Nummer R-2026-0347, danach geht es weiter. Nur vorwärts, über die höchste Nummer dieses Jahres hinaus. Sie gilt für das Jahr, in dem du sie setzt: ein neues Jahr beginnt wieder bei 0001.',
    },
  },
  {
    key: 'documents.number_start.quote',
    portable: 'book',
    humanOnly: true,
    schema: { type: 'integer', min: 1, max: 999999 },
    default: 1,
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    area: { id: 'A10', label: { en: 'Documents', 'de-CH': 'Belege' } },
    label: { en: 'Start number of quotes', 'de-CH': 'Startnummer der Offerten' },
    description: {
      en: 'The next quote takes at least this number, for example 347 gives O-2026-0347 and then counts on. Only forward, past the highest number used this year. It holds for the year you set it in: a new year starts at 0001 again.',
      'de-CH': 'Die nächste Nummer der Offerten ist mindestens diese, zum Beispiel ergibt 347 die Nummer O-2026-0347, danach geht es weiter. Nur vorwärts, über die höchste Nummer dieses Jahres hinaus. Sie gilt für das Jahr, in dem du sie setzt: ein neues Jahr beginnt wieder bei 0001.',
    },
  },
  {
    key: 'documents.number_start.order',
    portable: 'book',
    humanOnly: true,
    schema: { type: 'integer', min: 1, max: 999999 },
    default: 1,
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    area: { id: 'A10', label: { en: 'Documents', 'de-CH': 'Belege' } },
    label: { en: 'Start number of orders', 'de-CH': 'Startnummer der Aufträge' },
    description: {
      en: 'The next order takes at least this number, for example 347 gives A-2026-0347 and then counts on. Only forward, past the highest number used this year. It holds for the year you set it in: a new year starts at 0001 again.',
      'de-CH': 'Die nächste Nummer der Aufträge ist mindestens diese, zum Beispiel ergibt 347 die Nummer A-2026-0347, danach geht es weiter. Nur vorwärts, über die höchste Nummer dieses Jahres hinaus. Sie gilt für das Jahr, in dem du sie setzt: ein neues Jahr beginnt wieder bei 0001.',
    },
  },
  {
    key: 'documents.number_start.credit_note',
    portable: 'book',
    humanOnly: true,
    schema: { type: 'integer', min: 1, max: 999999 },
    default: 1,
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    area: { id: 'A10', label: { en: 'Documents', 'de-CH': 'Belege' } },
    label: { en: 'Start number of credit notes', 'de-CH': 'Startnummer der Gutschriften' },
    description: {
      en: 'The next credit note takes at least this number, for example 347 gives G-2026-0347 and then counts on. Only forward, past the highest number used this year. It holds for the year you set it in: a new year starts at 0001 again.',
      'de-CH': 'Die nächste Nummer der Gutschriften ist mindestens diese, zum Beispiel ergibt 347 die Nummer G-2026-0347, danach geht es weiter. Nur vorwärts, über die höchste Nummer dieses Jahres hinaus. Sie gilt für das Jahr, in dem du sie setzt: ein neues Jahr beginnt wieder bei 0001.',
    },
  },
  // --- A39, the bank inbox ------------------------------------------------------------------------
  // D175 point 5 (A39 §14.4): a complete Buchungsregel (nothing to ask) proposes its booking `sure`, so the
  // one bulk button "Alle vorgeschlagenen buchen" books it (`bulk`, the owner's pick and the default); with
  // `suggest` a rule's proposal is never `sure` and every line waits for its own click. Nothing ever posts
  // by itself either way. Owned by `post` (the right `set_bank_standard` asserts) and drafted under `post`
  // on the agent dial: the setting decides what the bulk button books.
  {
    key: 'bank.buchungsregel_mode',
    schema: { type: 'enum', values: ['bulk', 'suggest'] },
    default: 'bulk',
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'A39', label: { en: 'Bank', 'de-CH': 'Bank' } },
    label: {
      en: "Booking rules and 'Book all proposed'",
      'de-CH': "Buchungsregeln und 'Alle vorgeschlagenen buchen'",
    },
    description: {
      en: 'bulk: a complete booking rule counts for the bulk button. suggest: every line is checked one by one.',
      'de-CH': 'bulk: Eine vollständige Buchungsregel zählt für den Sammelknopf. suggest: Jede Zeile wird einzeln geprüft.',
    },
  },
  // A41.6 (D184 point 5): a "Gelernt" line (the history rung) whose count of equal earlier bookings reaches
  // this number is booked by the pick bar's bulk Buchen beside the sure lines. ASK FIRST (point 6): until a
  // person answered, learned lines never bulk; the pick bar asks the moment one is ticked. 0 = only sure lines.
  {
    key: 'bank.bulk_learned_min',
    schema: { type: 'integer', min: 0, max: 50, unit: 'items' },
    default: 5,
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    askFirst: true,
    area: { id: 'A39', label: { en: 'Bank', 'de-CH': 'Bank' } },
    label: { en: 'Learned lines in the bulk booking', 'de-CH': 'Gelernte Zeilen im Sammelbuchen' },
    description: {
      en: 'From how many equal earlier bookings a learned line is booked together with the sure lines. 0: only sure lines. Until you answer, learned lines are never booked in bulk.',
      'de-CH': 'Ab wie vielen gleichen früheren Buchungen eine gelernte Zeile mit den sicheren Zeilen gebucht wird. 0: Nur sichere Zeilen. Bis du antwortest, werden gelernte Zeilen nie gesammelt gebucht.',
    },
  },
  // D198 point 5: how a saved settlement source is pulled. `manual` (the default): a person (or an agent under
  // the `post` dial) runs pull_settlement. `daily`: the scheduler pulls each source once per Swiss day as the
  // person who saved it, and books through the saved template. Human-only: it decides that books are posted
  // with nobody at the keyboard, which an agent may not switch on.
  {
    key: 'settlement.pull_mode',
    schema: { type: 'enum', values: ['manual', 'daily'] },
    default: 'manual',
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'A39', label: { en: 'Bank', 'de-CH': 'Bank' } },
    label: { en: 'Pull the settlement feed', 'de-CH': 'Abrechnungs-Feed abholen' },
    description: {
      en: 'manual: a settlement feed is pulled when someone asks. daily: TILL pulls every saved source once a day and books it through its template.',
      'de-CH': 'manual: Der Abrechnungs-Feed wird abgeholt, wenn jemand es auslöst. daily: TILL holt jede gespeicherte Quelle einmal am Tag ab und bucht sie nach ihrer Vorlage.',
    },
  },
  // D198 re-cut R1 (owner, 12.11.2026: "be sure we don't record or book test transactions as actual
  // transactions"): what `import_settlement` (both doors, the pull and a file) does with an event of a TEST
  // transaction (`refs.test`, sticky per transaction key, `settlement_feed_flag`). `skip` (the default, and
  // the fallback when unreadable): never booked, kept as seen, listed by the pre-filing check. `book`: booked
  // like any event. Human-only: it decides what reaches the books.
  {
    key: 'settlement.test_events',
    schema: { type: 'enum', values: ['skip', 'book'] },
    default: 'skip',
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'A39', label: { en: 'Bank', 'de-CH': 'Bank' } },
    label: { en: 'Test payments in the settlement feed', 'de-CH': 'Testzahlungen im Abrechnungs-Feed' },
    description: {
      en: 'skip: events of a test payment are kept but never booked (a test sale, its refund, a test transfer and its reversal). book: they are booked like every other event. Switching to book books a skipped event the next time a feed or file carries it.',
      'de-CH': 'skip: Ereignisse einer Testzahlung werden festgehalten, aber nie gebucht (Testverkauf, Rückerstattung, Testüberweisung und ihre Rückbuchung). book: Sie werden wie jedes andere Ereignis gebucht. Stellst du auf book um, wird ein übersprungenes Ereignis gebucht, sobald ein Feed oder eine Datei es wieder bringt.',
    },
  },
  // D198 re-cut, the test fee residue (owner, 12.11.2026: "Book as real fees"). Under `settlement.test_events`
  // skip, the processor fee charged on a TEST payment (`processing_fee`, `service_fee`) is real money the
  // processor kept. `book` (the default, and the fallback when unreadable): booked like a non-test fee,
  // through the template's account and tax code, so the clearing account follows the processor balance.
  // `skip`: left off the books with the rest of the test payment (the residue stays on the clearing account).
  // Human-only: it decides what reaches the books.
  {
    key: 'settlement.test_fees',
    schema: { type: 'enum', values: ['book', 'skip'] },
    default: 'book',
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'A39', label: { en: 'Bank', 'de-CH': 'Bank' } },
    label: { en: 'Processor fees on test payments', 'de-CH': 'Gebühren auf Testzahlungen' },
    description: {
      en: 'book: the fee a processor charged on a test payment is booked like any fee (its template account and tax code), so the clearing account matches the processor balance. skip: it stays off the books with the test payment, and the clearing account keeps the difference.',
      'de-CH': 'book: Die Gebühr, die der Zahlungsanbieter auf einer Testzahlung belastet hat, wird wie jede Gebühr gebucht (Konto und Steuercode der Vorlage), so stimmt das Durchlaufkonto mit dem Saldo beim Anbieter überein. skip: Sie bleibt mit der Testzahlung ungebucht, und das Durchlaufkonto behält die Differenz.',
    },
  },
  // D212 phase B (D216 W3): how a processor payout's bank line books. `breakdown` (the default, the owner's answer
  // of 19.11.2026): ONE entry with the payout's whole content (sales with their output VAT, fees with their input
  // VAT, transfers, the reserve on the clearing account; an earlier MWST period's members in an entry of their own),
  // the members marked handled outside the import. `members_via_clearing`: each member its own entry on its own
  // day against the clearing account, the line bank against clearing. `transfer_only`: the line moves the clearing
  // account only and the import books the members. Human-only: it decides what reaches the books.
  {
    key: 'settlement.book_with_bank_line',
    schema: { type: 'enum', values: ['breakdown', 'transfer_only', 'members_via_clearing'] },
    default: 'breakdown',
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'A39', label: { en: 'Bank', 'de-CH': 'Bank' } },
    label: { en: 'Booking a processor payout', 'de-CH': 'Auszahlung eines Zahlungsanbieters buchen' },
    description: {
      en: 'breakdown: the payout\'s bank line is booked as one entry with everything behind it: the sales with their VAT, the fees with their input VAT, the transfers, and what the processor holds back stays on the clearing account. members_via_clearing: each part is its own entry on its own day against the clearing account, and the bank line moves the clearing account. transfer_only: the bank line moves the clearing account only; the turnover import books the parts.',
      'de-CH': 'breakdown: Die Bankzeile der Auszahlung wird als eine Buchung mit allem dahinter gebucht: die Verkäufe mit ihrer MWST, die Gebühren mit ihrer Vorsteuer, die Überweisungen, und was der Anbieter zurückhält, bleibt auf dem Durchlaufkonto. members_via_clearing: Jeder Teil ist eine eigene Buchung an seinem Tag gegen das Durchlaufkonto, und die Bankzeile bewegt das Durchlaufkonto. transfer_only: Die Bankzeile bewegt nur das Durchlaufkonto; der Umsatz-Import bucht die Teile.',
    },
  },
  // D216 W3 (the orchestrator's answer of 20.11.2026: open events with no bank line surface as a Pendenz): how many
  // days an open settlement event may wait for its payout's bank line before it is offered as an open event to book
  // (`book_settlement_payout { throughDay }`). Human-only: it decides when an event reaches the books.
  {
    key: 'settlement.open_event_grace_days',
    schema: { type: 'integer', min: 0, max: 90, unit: 'days' },
    default: 7,
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'A39', label: { en: 'Bank', 'de-CH': 'Bank' } },
    label: { en: 'Waiting time for open settlement events', 'de-CH': 'Wartezeit für offene Abrechnungsereignisse' },
    description: {
      en: 'How many days a sale, fee or transfer of a payment provider may wait for its payout to reach the bank. After that it waits in Pendenzen, to be booked with all its parts without a bank line.',
      'de-CH': 'Wie viele Tage ein Verkauf, eine Gebühr oder eine Überweisung eines Zahlungsanbieters auf die Auszahlung auf der Bank warten darf. Danach wartet sie in den Pendenzen und wird ohne Bankzeile mit allen Teilen gebucht.',
    },
  },
  // D212 phase B (D216 W3): what a payout's booking does with an amount its members do not explain. `leave_on_clearing`
  // (the default): it stays on the clearing account, and the proposal says how much. `block`: no booking is proposed
  // while a residual is unexplained. Human-only: it decides what reaches the books.
  {
    key: 'settlement.payout_residual',
    schema: { type: 'enum', values: ['leave_on_clearing', 'block'] },
    default: 'leave_on_clearing',
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'A39', label: { en: 'Bank', 'de-CH': 'Bank' } },
    label: { en: 'Unexplained rest of a payout', 'de-CH': 'Unerklärter Rest einer Auszahlung' },
    description: {
      en: 'leave_on_clearing: an amount of the payout that its parts do not explain stays on the clearing account, and the proposal shows it. block: such a payout is not booked with its parts until the feed explains it.',
      'de-CH': 'leave_on_clearing: Ein Betrag der Auszahlung, den ihre Teile nicht erklären, bleibt auf dem Durchlaufkonto, und der Vorschlag zeigt ihn. block: Eine solche Auszahlung wird erst mit ihren Teilen gebucht, wenn der Feed sie erklärt.',
    },
  },
  // D221 (critic r1, D172): how sure a payout saved as a rule is. `like_rules` (the default): it counts for the bulk
  // button as a Buchungsregel does (`bank.buchungsregel_mode`), while its parts explain it to the Rappen; `check`:
  // every such payout is looked at one by one, whatever the Buchungsregeln do. It decides what the bulk button books.
  {
    key: 'settlement.payout_rule_mode',
    schema: { type: 'enum', values: ['like_rules', 'check'] },
    default: 'like_rules',
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'A39', label: { en: 'Bank', 'de-CH': 'Bank' } },
    label: { en: 'Payouts saved as a rule', 'de-CH': 'Als Regel gespeicherte Auszahlungen' },
    description: {
      en: "like_rules: a payout saved as a rule counts for 'Book all proposed' as a booking rule does (bank.buchungsregel_mode), when its parts explain it to the Rappen. check: every such payout is looked at one by one.",
      'de-CH': "like_rules: Eine als Regel gespeicherte Auszahlung zählt für 'Alle vorgeschlagenen buchen' wie eine Buchungsregel (bank.buchungsregel_mode), wenn ihre Teile sie auf den Rappen erklären. check: Jede solche Auszahlung wird einzeln geprüft.",
    },
  },
  // D212 point 4 (D216 W3): a bank line with a Buchungsregel's proposal AND an agent's Vorschlag that disagree.
  // `show_both` (the default): both side by side; `rule_first` / `agent_first`: one leads, the other a click away.
  // A view choice: it books nothing.
  {
    key: 'bank.proposal_precedence',
    schema: { type: 'enum', values: ['show_both', 'rule_first', 'agent_first'] },
    default: 'show_both',
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'A39', label: { en: 'Bank', 'de-CH': 'Bank' } },
    label: { en: 'Rule and agent disagree', 'de-CH': 'Regel und Agent sind sich uneinig' },
    description: {
      en: 'show_both: when a booking rule and the agent propose different bookings for a bank line, both are shown side by side. rule_first: the rule\'s proposal leads. agent_first: the agent\'s leads.',
      'de-CH': 'show_both: Schlagen eine Buchungsregel und der Agent für eine Bankzeile verschiedene Buchungen vor, stehen beide nebeneinander. rule_first: Der Vorschlag der Regel steht vorne. agent_first: Der des Agenten steht vorne.',
    },
  },
  // A42, the Umsatz review (owner, 13.11.2026): the period the review opens on. `quarter` (the default: the
  // MWST period of the owner's effective method) | `month` | `year`. A view choice, so not human-only; it books
  // nothing.
  {
    key: 'settlement.review_period',
    schema: { type: 'enum', values: ['quarter', 'month', 'year'] },
    default: 'quarter',
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'A39', label: { en: 'Bank', 'de-CH': 'Bank' } },
    label: { en: 'Umsatz review period', 'de-CH': 'Zeitraum der Umsatz-Prüfung' },
    description: {
      en: 'quarter: the Umsatz review opens on the current quarter. month: on the current month. year: on the current year.',
      'de-CH': 'quarter: Die Umsatz-Prüfung öffnet das laufende Quartal. month: den laufenden Monat. year: das laufende Jahr.',
    },
  },
  // A42 (paper critic r1 M8): whether an agent seat sees a payer's email in the Umsatz review. `masked` (the
  // default: an agent's context reaches its model provider) | `shown`. Human-only: it decides what personal
  // data an agent reads.
  {
    key: 'settlement.agent_sees_email',
    schema: { type: 'enum', values: ['masked', 'shown'] },
    default: 'masked',
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'A39', label: { en: 'Bank', 'de-CH': 'Bank' } },
    label: { en: 'Payer email for the agent', 'de-CH': 'E-Mail der Zahlenden für den Agenten' },
    description: {
      en: 'masked: the agent sees that a settlement event has a payer email, never the address. shown: the agent sees the address like a person does.',
      'de-CH': 'masked: Der Agent sieht, dass ein Abrechnungsereignis eine E-Mail der zahlenden Person trägt, nie die Adresse. shown: Der Agent sieht die Adresse wie eine Person.',
    },
  },
  // D198 re-cut R2: how far a default pull reaches back before the watermark (late events, payouts whose
  // arrival day lay ahead). The import's idempotency makes the overlap free. Human-only like the pull mode.
  {
    key: 'settlement.pull_overlap_days',
    schema: { type: 'integer', min: 1, max: 60, unit: 'days' },
    default: 7,
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'A39', label: { en: 'Bank', 'de-CH': 'Bank' } },
    label: { en: 'Settlement pull overlap', 'de-CH': 'Überlappung beim Abholen' },
    description: {
      en: "How many days before the last pulled day a pull starts again. Events before a source's from-date are never booked, from a pull or a file: save another from-date to book them.",
      'de-CH': 'Wie viele Tage vor dem zuletzt abgeholten Tag ein Abholen wieder beginnt. Ereignisse vor dem Startdatum einer Quelle werden nie gebucht, weder aus dem Feed noch aus einer Datei: Speichere ein anderes Startdatum, um sie zu buchen.',
    },
  },
  // D213 R2 (owner, 20.11.2026: "keychain, op, env and dotenv references plus the paste page, each a setting"):
  // WHERE TILL MAY READ A CREDENTIAL FROM when a settlement source names it by reference (`core/secrets`). Owned
  // by manage_agent_dial (owner-only by default) and human-only, not by `post`: switching a kind on decides what
  // this process may read from the owner's machine and send to a feed, a host-security decision above a
  // bookkeeper's right to save a source. The owner's vaults (Keychain, 1Password) are on; the process environment
  // and dotenv files are off, because they expose every secret the process or a file holds, not only this one.
  {
    key: 'secrets.allow_keychain',
    portable: 'computer',
    schema: { type: 'enum', values: ['on', 'off'] },
    default: 'on',
    owningCapability: 'manage_agent_dial',
    dialCapability: 'customize',
    humanOnly: true,
    area: { id: 'A39', label: { en: 'Bank', 'de-CH': 'Bank' } },
    label: { en: 'Credentials from the Keychain', 'de-CH': 'Zugangsdaten aus dem Schlüsselbund' },
    description: {
      en: "on (default): a settlement source may name a token TILL keeps in its own Keychain entry (keychain:till-settlement-feed/..., the one-time paste page writes there), read when the feed is pulled, and only for the feed address it was pasted for. Another Keychain entry needs the setting for other Keychain entries too, and only you as the owner may name one. off: no Keychain reference is saved or read. Only a person can change this.",
      'de-CH': 'on (Standard): Eine Abrechnungsquelle darf einen Token aus dem eigenen Schlüsselbund-Eintrag von TILL angeben (keychain:till-settlement-feed/..., dort legt ihn die Einmal-Seite ab), gelesen beim Abholen und nur für die Feed-Adresse, für die er eingefügt wurde. Ein anderer Schlüsselbund-Eintrag braucht zusätzlich die Einstellung für andere Einträge, und nur du als Inhaber darfst einen angeben. off: Kein Schlüsselbund-Verweis wird gespeichert oder gelesen. Nur eine Person kann das ändern.',
    },
  },
  // Security review (20.11.2026): a Keychain entry other than TILL's own names whatever the owner keeps there
  // (a mail password, another service's key), and TILL would send it to the feed address. Off by default, and
  // even when on only the owner may save such a reference.
  {
    key: 'secrets.allow_keychain_other',
    portable: 'computer',
    schema: { type: 'enum', values: ['on', 'off'] },
    default: 'off',
    owningCapability: 'manage_agent_dial',
    dialCapability: 'customize',
    humanOnly: true,
    area: { id: 'A39', label: { en: 'Bank', 'de-CH': 'Bank' } },
    label: { en: 'Credentials from other Keychain entries', 'de-CH': 'Zugangsdaten aus anderen Schlüsselbund-Einträgen' },
    description: {
      en: "off (default): a Keychain reference names only TILL's own entry. on: you as the owner may also name any other entry as keychain:<service>/<account>; macOS asks before TILL reads it. Nobody else may name one, and an agent only proposes it. Only a person can change this.",
      'de-CH': 'off (Standard): Ein Schlüsselbund-Verweis nennt nur den eigenen Eintrag von TILL. on: Du als Inhaber darfst auch jeden anderen Eintrag als keychain:<Dienst>/<Konto> angeben; macOS fragt, bevor TILL ihn liest. Sonst darf niemand einen angeben, und ein Agent schlägt ihn nur vor. Nur eine Person kann das ändern.',
    },
  },
  {
    key: 'secrets.allow_op',
    portable: 'computer',
    schema: { type: 'enum', values: ['on', 'off'] },
    default: 'on',
    owningCapability: 'manage_agent_dial',
    dialCapability: 'customize',
    humanOnly: true,
    area: { id: 'A39', label: { en: 'Bank', 'de-CH': 'Bank' } },
    label: { en: 'Credentials from 1Password', 'de-CH': 'Zugangsdaten aus 1Password' },
    description: {
      en: 'on (default): you as the owner may name a settlement token as op://<vault>/<item>/<field>, read with the 1Password CLI (op read) when the feed is pulled and sent only to the feed address it was saved for; 1Password may ask you to unlock. Nobody else may name one, and an agent only proposes it. off: no 1Password reference is saved or read. Only a person can change this.',
      'de-CH': 'on (Standard): Du als Inhaber darfst einen Abrechnungs-Token als op://<Tresor>/<Eintrag>/<Feld> angeben; TILL liest ihn beim Abholen mit dem 1Password-CLI (op read) und schickt ihn nur an die Feed-Adresse, für die er gespeichert wurde, und 1Password fragt dich allenfalls nach dem Entsperren. Sonst darf niemand einen angeben, und ein Agent schlägt ihn nur vor. off: Kein 1Password-Verweis wird gespeichert oder gelesen. Nur eine Person kann das ändern.',
    },
  },
  {
    key: 'secrets.allow_env',
    portable: 'computer',
    schema: { type: 'enum', values: ['on', 'off'] },
    default: 'off',
    owningCapability: 'manage_agent_dial',
    dialCapability: 'customize',
    humanOnly: true,
    area: { id: 'A39', label: { en: 'Bank', 'de-CH': 'Bank' } },
    label: { en: 'Credentials from the environment', 'de-CH': 'Zugangsdaten aus der Umgebung' },
    description: {
      en: 'off (default): no environment reference is saved or read. on: you as the owner may name a settlement token as env:<NAME>, a variable of the TILL process environment read when the feed is pulled. Any variable of that process can then be named, so switch it on only for a TILL you start yourself. Nobody else may name one, and an agent only proposes it. Only a person can change this.',
      'de-CH': 'off (Standard): Kein Umgebungs-Verweis wird gespeichert oder gelesen. on: Du als Inhaber darfst einen Abrechnungs-Token als env:<NAME> angeben, eine Variable der TILL-Prozessumgebung, gelesen beim Abholen. Dann lässt sich jede Variable dieses Prozesses angeben; schalte es nur für ein TILL ein, das du selbst startest. Sonst darf niemand einen angeben, und ein Agent schlägt ihn nur vor. Nur eine Person kann das ändern.',
    },
  },
  {
    key: 'secrets.allow_dotenv',
    portable: 'computer',
    schema: { type: 'enum', values: ['on', 'off'] },
    default: 'off',
    owningCapability: 'manage_agent_dial',
    dialCapability: 'customize',
    humanOnly: true,
    area: { id: 'A39', label: { en: 'Bank', 'de-CH': 'Bank' } },
    label: { en: 'Credentials from a dotenv file', 'de-CH': 'Zugangsdaten aus einer dotenv-Datei' },
    description: {
      en: 'off (default): no dotenv reference is saved or read. on: you as the owner may name a settlement token as dotenv:<absolute path>#<KEY>, one key of a dotenv file read when the feed is pulled (a regular file, no link). Any such file this computer user can read can then be named. Nobody else may name one, and an agent only proposes it. Only a person can change this.',
      'de-CH': 'off (Standard): Kein dotenv-Verweis wird gespeichert oder gelesen. on: Du als Inhaber darfst einen Abrechnungs-Token als dotenv:<absoluter Pfad>#<KEY> angeben, ein Schlüssel einer dotenv-Datei, gelesen beim Abholen (eine gewöhnliche Datei, kein Link). Dann lässt sich jede solche Datei angeben, die dein Benutzer lesen kann. Sonst darf niemand einen angeben, und ein Agent schlägt ihn nur vor. Nur eine Person kann das ändern.',
    },
  },
  // D213 R2: the one-time paste page (`api/paste-face.ts`): the token goes from the owner straight into the
  // Keychain, never through a chat or an argument. On by default: it is the path that keeps a token out of the
  // conversation when no vault entry exists yet.
  {
    key: 'secrets.paste_page',
    portable: 'computer',
    schema: { type: 'enum', values: ['on', 'off'] },
    default: 'on',
    owningCapability: 'manage_agent_dial',
    dialCapability: 'customize',
    humanOnly: true,
    area: { id: 'A39', label: { en: 'Bank', 'de-CH': 'Bank' } },
    label: { en: 'One-time paste page for a token', 'de-CH': 'Einmal-Seite zum Einfügen eines Tokens' },
    description: {
      en: 'on (default): when a token is missing, TILL answers a one-time link to a page on this computer where you paste it; TILL keeps it in the Keychain, and whoever asked (an agent too) sees only the link and the reference. off: no paste link is made. Only a person can change this.',
      'de-CH': 'on (Standard): Fehlt ein Token, antwortet TILL mit einem Einmal-Link auf eine Seite auf diesem Computer, wo du ihn einfügst; TILL legt ihn im Schlüsselbund ab, und wer fragte (auch ein Agent), sieht nur den Link und den Verweis. off: Es wird kein Link erstellt. Nur eine Person kann das ändern.',
    },
  },
  // D213 R2: how long a paste link stays open. Short, because whoever holds the link may store one token, once.
  {
    key: 'secrets.paste_page_minutes',
    portable: 'computer',
    schema: { type: 'integer', min: 2, max: 60 },
    default: 10,
    owningCapability: 'manage_agent_dial',
    dialCapability: 'customize',
    humanOnly: true,
    area: { id: 'A39', label: { en: 'Bank', 'de-CH': 'Bank' } },
    label: { en: 'Paste link validity (minutes)', 'de-CH': 'Gültigkeit eines Einfüge-Links (Minuten)' },
    description: {
      en: 'How many minutes a one-time paste link stays open (default 10). A link works once. Only a person can change this.',
      'de-CH': 'Wie viele Minuten ein Einmal-Link zum Einfügen offen bleibt (Standard 10). Ein Link funktioniert einmal. Nur eine Person kann das ändern.',
    },
  },
  // D198 re-cut R4: which CANCELLING GROUPS the pre-filing check hides (the unbooked sale and refund events of
  // one transaction, all in the period, whose amounts, nets and VAT each sum to zero; recomputed on every
  // read, never a booking). `hide_test` (the default): groups of test events. `hide_all`: real groups too.
  // `show`: none. Human-only: it decides what a person is warned about before filing.
  {
    key: 'settlement.check_cancelling_groups',
    schema: { type: 'enum', values: ['hide_test', 'hide_all', 'show'] },
    default: 'hide_test',
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'A39', label: { en: 'Bank', 'de-CH': 'Bank' } },
    label: { en: 'Sales cancelled by a refund, before filing', 'de-CH': 'Durch Rückerstattung aufgehobene Verkäufe vor dem Einreichen' },
    description: {
      en: 'hide_test: an unbooked test sale and its full refund are not listed. hide_all: real ones are hidden too; their VAT nets to zero, but Ziffer 200 and 235 stay short by the amount. show: every one is listed.',
      'de-CH': 'hide_test: Ein ungebuchter Testverkauf und seine volle Rückerstattung werden nicht aufgeführt. hide_all: Auch echte werden ausgeblendet; ihre MWST hebt sich auf, aber Ziffer 200 und 235 fehlen um den Betrag. show: Jeder wird aufgeführt.',
    },
  },
  // D206 (A43 §2, the whole-day mode): how a settlement event read from a turnover TABLE gets its external id, the
  // key the import's idempotency rests on. `column` (the default): only an id the export carries (one column or
  // composed), so an id-less table refuses id_column_missing. `column_else_day`: an id-less table whose mapping a
  // person confirmed lists WHOLE DAYS is read day by day, each row `day:<day>#<n>`, and a day already in the books
  // is never booked again. Re-added (it was removed while it had one value). Human-only: it decides what counts as
  // the same event, so what is booked once.
  {
    key: 'settlement.table_event_id',
    schema: { type: 'enum', values: ['column', 'column_else_day'] },
    default: 'column',
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'A39', label: { en: 'Bank', 'de-CH': 'Bank' } },
    label: { en: 'Event id from a turnover table', 'de-CH': 'Ereignis-ID aus einer Umsatztabelle' },
    description: {
      en: 'column: a turnover table is booked only by an id it carries (one column, or several composed); a table without one is refused. column_else_day: a table without an id whose mapping you confirmed lists whole days is booked day by day, and a day already in the books is never booked again; a day that differs from the books is shown and booked by hand.',
      'de-CH': 'column: Eine Umsatztabelle wird nur über eine ID gebucht, die sie trägt (eine Spalte oder mehrere zusammengesetzt); eine Tabelle ohne ID wird abgelehnt. column_else_day: Eine Tabelle ohne ID, deren Zuordnung du als ganze Tage bestätigt hast, wird Tag für Tag gebucht, und ein Tag, der schon im Buch ist, wird nie ein zweites Mal gebucht; ein Tag, der vom Buch abweicht, wird gezeigt und von Hand gebucht.',
    },
  },
  // D206: in the whole-day mode, what happens to the FIRST and the LAST day of a turnover table, which an export cut
  // at a time of day lists only in part. `ask` (the default): the Studio asks per file whether they are complete and
  // passes the answer to the import, which records it. `include`: they are booked like every other day. `exclude`:
  // they are left out (a later file that covers them whole books them). A day of today or later is never booked.
  // Human-only: it decides what reaches the books.
  {
    key: 'settlement.table_edge_days',
    schema: { type: 'enum', values: ['ask', 'include', 'exclude'] },
    default: 'ask',
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'A39', label: { en: 'Bank', 'de-CH': 'Bank' } },
    label: { en: 'First and last day of a turnover table', 'de-CH': 'Erster und letzter Tag einer Umsatztabelle' },
    description: {
      en: 'Only for tables read by whole days. ask: you are asked per file whether its first and last day are complete. include: they are booked like every other day. exclude: they are left out until a later file covers them whole. A day of today or later is never booked. Whatever you pick, a new day that shares an amount with a booked day beside it is always asked about (a re-export may have moved that row across midnight).',
      'de-CH': 'Nur für Tabellen, die nach ganzen Tagen gelesen werden. ask: Du wirst pro Datei gefragt, ob ihr erster und ihr letzter Tag vollständig sind. include: Sie werden wie jeder andere Tag gebucht. exclude: Sie bleiben weg, bis eine spätere Datei sie ganz enthält. Ein Tag von heute oder später wird nie gebucht. Unabhängig davon wirst du immer gefragt, wenn ein neuer Tag einen Betrag mit einem gebuchten Nachbartag teilt (ein neuer Export kann diese Zeile über Mitternacht verschoben haben).',
    },
  },
  // D195: what the pick bar's bulk Buchen books of the lines a person ticked. `bookable` (the default, the
  // owner's ask of 12.11.2026): every ticked line whose booking is complete as its row shows it, and it says
  // which it skipped and why. `sure`: the D184 rule, only sure lines and the learned lines the engine backs
  // under `bank.bulk_learned_min`. A pending agent Vorschlag is never booked over either way. Read by the
  // Studio only (the engine books one line per call). Human-only: an agent may not widen a person's bulk act.
  {
    key: 'bank.bulk_book_scope',
    schema: { type: 'enum', values: ['bookable', 'sure'] },
    default: 'bookable',
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'A39', label: { en: 'Bank', 'de-CH': 'Bank' } },
    label: { en: 'What the bulk booking books', 'de-CH': 'Was das Sammelbuchen bucht' },
    description: {
      en: 'bookable: every ticked line that is complete as its row shows it; the rest is skipped with its reason. sure: only sure lines and the learned lines allowed by the threshold.',
      'de-CH': 'bookable: Jede angehakte Zeile, die so, wie sie steht, vollständig ist; die übrigen bleiben mit ihrem Grund stehen. sure: Nur sichere Zeilen und die gelernten Zeilen, die die Schwelle erlaubt.',
    },
  },
  // A41.5 (D184 point 7): the ✓ on a bank inbox row. `direct` (the default, the owner's ruling of 07.11.2026):
  // the ✓ books the line as the row shows it (or approves the agent's pending Vorschlag), a "Bitte prüfen" line
  // included. `review`: the ✓ opens the line's review view (the Beleg beside the booking) and the booking is
  // made there. Either way a person's click books; no line books unattended. Human-only: it sets how much
  // review a person's own click gets, which an agent may not loosen.
  {
    key: 'bank.row_approve',
    schema: { type: 'enum', values: ['direct', 'review'] },
    default: 'direct',
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'A39', label: { en: 'Bank', 'de-CH': 'Bank' } },
    label: { en: 'The check mark on a bank line', 'de-CH': 'Das Häkchen auf einer Bankzeile' },
    description: {
      en: 'direct: the check mark books the line as shown (or approves the agent proposal). review: it opens the review view with the receipt first.',
      'de-CH': 'direct: Das Häkchen bucht die Zeile so, wie sie steht (oder gibt den Vorschlag des Agenten frei). review: Es öffnet zuerst die Prüfansicht mit dem Beleg.',
    },
  },
  // D176 point 3 (A39 §15.3): a "Nicht buchen" Buchungsregel proposes ignoring its lines. `suggest` (the
  // default, the decision's ruling): each such line waits for its own click, because an ignored line never
  // reaches the ledger and a mistaken bulk ignore hides money. `bulk`: the proposal is `sure` and the bulk
  // button ignores the line with the rule's reason and note. A36's review signal stays on either way.
  {
    key: 'bank.buchungsregel_ignore_mode',
    schema: { type: 'enum', values: ['suggest', 'bulk'] },
    default: 'suggest',
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'A39', label: { en: 'Bank', 'de-CH': 'Bank' } },
    label: {
      en: "'Do not book' rules and 'Book all proposed'",
      'de-CH': "'Nicht buchen'-Regeln und 'Alle vorgeschlagenen buchen'",
    },
    description: {
      en: "suggest: a line a 'Do not book' rule matches waits for its own click. bulk: the bulk button sets such lines aside with the rule's reason.",
      'de-CH': "suggest: Eine Zeile, auf die eine 'Nicht buchen'-Regel passt, wartet auf deinen Klick. bulk: Der Sammelknopf legt solche Zeilen mit dem Grund der Regel beiseite.",
    },
  },
  // D196 point 2 (founder, 12.11.2026): ONE-CLICK IGNORE. `ignore_bank_line` no longer requires a reason: a
  // call without one records this default, so "Ignorieren" is one click with an optional note. The closed
  // reasons stay available per call (a caller that sends one keeps it) and as this default.
  {
    key: 'bank.ignore_default_reason',
    schema: { type: 'enum', values: ['other', 'booked_elsewhere', 'clearing_account', 'before_start', 'duplicate'] },
    default: 'other',
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'A39', label: { en: 'Bank', 'de-CH': 'Bank' } },
    label: { en: 'Reason of a one-click ignore', 'de-CH': 'Grund beim Ignorieren mit einem Klick' },
    description: {
      en: 'The reason recorded when a bank line is ignored without one: other (default), booked_elsewhere, clearing_account, before_start or duplicate. A note is always optional.',
      'de-CH': 'Der Grund, der gespeichert wird, wenn eine Bankzeile ohne Grund ignoriert wird: other (Standard), booked_elsewhere, clearing_account, before_start oder duplicate. Eine Notiz ist immer freiwillig.',
    },
  },
  // D177 point 2 (A39 §16.1): a Buchungsregel whose amounts are COMPUTED from the line (`factor` legs, an
  // estimate such as a platform payout's gross) proposes the booking. `suggest` (the default, the
  // decision's ruling: an estimate deserves a look): each such line books with its own click. `bulk`: the
  // proposal is `sure` and the bulk button books it with the computed amounts.
  {
    key: 'bank.buchungsregel_computed_mode',
    schema: { type: 'enum', values: ['suggest', 'bulk'] },
    default: 'suggest',
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'A39', label: { en: 'Bank', 'de-CH': 'Bank' } },
    label: {
      en: "Computed amounts and 'Book all proposed'",
      'de-CH': "Berechnete Beträge und 'Alle vorgeschlagenen buchen'",
    },
    description: {
      en: 'suggest: a line whose rule computes an amount waits for its own click. bulk: the bulk button books such lines with the computed amounts.',
      'de-CH': 'suggest: Eine Zeile, deren Regel einen Betrag berechnet, wartet auf deinen Klick. bulk: Der Sammelknopf bucht solche Zeilen mit den berechneten Beträgen.',
    },
  },
  // D178 point 3 (A20 §11.5, A39 §19): a bank line in the account currency whose statement says it paid a
  // foreign amount with a fee inside it (a card payment abroad). `propose_split` (the owner's pick, the
  // default): book in the account currency and OFFER splitting the fee onto the bank-charges account;
  // `prefill_split`: the split is the proposal; `facts_only`: show amount, rate and fee, propose nothing;
  // `transaction_currency`: book the counter-leg in the transaction currency at the effective rate, behind
  // a consequence warning, MWST on it refused at the control. The last is DEFINED here and implemented in
  // posting by a later D178 node; until it lands the proposal reads it as `facts_only`. Nothing posts by
  // itself in any mode. Owned by `post` and drafted under `post`: it decides what a booking proposes.
  {
    key: 'bank.fx_mode',
    schema: { type: 'enum', values: ['propose_split', 'prefill_split', 'facts_only', 'transaction_currency'] },
    default: 'propose_split',
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'A39', label: { en: 'Bank', 'de-CH': 'Bank' } },
    label: {
      en: 'Card payments in a foreign currency',
      'de-CH': 'Kartenzahlungen in Fremdwährung',
    },
    description: {
      en: 'propose_split: book in the account currency and offer splitting the fee onto bank charges. prefill_split: the split is filled in. facts_only: show amount, rate and fee only. transaction_currency: book the expense in the foreign currency at the effective rate; it is then revalued at the period end and MWST on it is refused (in preparation: until then it acts like facts_only).',
      'de-CH': 'propose_split: In Kontowährung buchen und anbieten, die Gebühr auf Bankspesen abzuspalten. prefill_split: Die Aufteilung ist schon ausgefüllt. facts_only: Nur Betrag, Kurs und Gebühr zeigen. transaction_currency: Den Aufwand in der Fremdwährung zum effektiven Kurs buchen; er wird dann am Periodenende neu bewertet, und MWST darauf lehnt TILL ab (in Vorbereitung: bis dahin wie facts_only).',
    },
  },
  // D178 point 19 (owner, 21.10.2026; A20 §11.4): what happens to a line another statement format may
  // already have brought in. `ask` (the owner's default): nothing is dropped across formats, every possible
  // duplicate waits for the person's decision. `auto_strong`: the bank's own reference on the same booking
  // date with the same money drops the new line; everything weaker is still asked.
  {
    key: 'bank.cross_format_duplicates',
    schema: { type: 'enum', values: ['ask', 'auto_strong'] },
    default: 'ask',
    owningCapability: 'pay',
    dialCapability: 'pay',
    area: { id: 'A39', label: { en: 'Bank', 'de-CH': 'Bank' } },
    label: {
      en: 'Possible duplicates across statement formats',
      'de-CH': 'Mögliche Duplikate über Auszugsformate',
    },
    description: {
      en: 'ask: every line another format may already have brought in is imported and waits for your decision (Duplikat or Kein Duplikat). auto_strong: a line with the bank\'s own reference, the same money and the same booking date is left out; everything else still waits for you.',
      'de-CH': 'ask: Jede Zeile, die ein anderes Format vielleicht schon gebracht hat, wird importiert und wartet auf deinen Entscheid (Duplikat oder Kein Duplikat). auto_strong: Eine Zeile mit der Referenz der Bank, gleichem Betrag und gleichem Buchungsdatum wird weggelassen; alles andere wartet weiter auf dich.',
    },
  },
  // A20 §12 (09.11.2026): filling a statement gap from the bank's CSV export. Each stretch is proven by the
  // CSV's running balance and tied to the statements on both sides; these three settings carry the choices.
  {
    key: 'bank.csv_fill_balance_tie',
    schema: { type: 'enum', values: ['required', 'warn'] },
    default: 'required',
    owningCapability: 'pay',
    dialCapability: 'pay',
    area: { id: 'A39', label: { en: 'Bank', 'de-CH': 'Bank' } },
    label: {
      en: 'Gap fill from a CSV: balances must tie',
      'de-CH': 'Lücke aus CSV füllen: Salden müssen anschliessen',
    },
    description: {
      en: 'required: days from a CSV export are imported only when its running balance adds up and meets the statements before and after; otherwise nothing of those days is imported. warn: they are imported anyway, with a warning, and the gap stays open.',
      'de-CH': 'required: Tage aus einem CSV-Export kommen nur ins Buch, wenn der laufende Saldo aufgeht und an die Auszüge davor und danach anschliesst; sonst kommt von diesen Tagen nichts ins Buch. warn: Sie kommen trotzdem ins Buch, mit einer Warnung, und die Lücke bleibt offen.',
    },
  },
  {
    key: 'bank.csv_fill_duplicates',
    schema: { type: 'enum', values: ['skip_proven', 'ask'] },
    default: 'skip_proven',
    owningCapability: 'pay',
    dialCapability: 'pay',
    area: { id: 'A39', label: { en: 'Bank', 'de-CH': 'Bank' } },
    label: {
      en: 'Gap fill from a CSV: rows already in the books',
      'de-CH': 'Lücke aus CSV füllen: Zeilen, die schon im Buch sind',
    },
    description: {
      en: 'skip_proven: a CSV row the books already hold is left out (the bank reference with the same amount, or the same date, amount and text). ask: every row is imported, and possible duplicates wait for your decision.',
      'de-CH': 'skip_proven: Eine CSV-Zeile, die schon im Buch ist, bleibt weg (gleiche Bankreferenz und gleicher Betrag, oder gleiches Datum, gleicher Betrag und gleicher Text). ask: Jede Zeile kommt ins Buch, und mögliche Duplikate warten auf deinen Entscheid.',
    },
  },
  {
    key: 'bank.csv_fill_fed_accounts',
    schema: { type: 'enum', values: ['allow', 'refuse'] },
    default: 'allow',
    owningCapability: 'pay',
    dialCapability: 'pay',
    area: { id: 'A39', label: { en: 'Bank', 'de-CH': 'Bank' } },
    label: {
      en: 'Gap fill from a CSV on an EBICS account',
      'de-CH': 'Lücke aus CSV füllen bei einem EBICS-Konto',
    },
    description: {
      en: 'allow: a bank account fed over EBICS still takes a CSV export for the days the feed never delivered. refuse: such an account takes camt.053 from the feed only.',
      'de-CH': 'allow: Ein Bankkonto mit EBICS nimmt einen CSV-Export trotzdem für die Tage, die der Bankkanal nie geliefert hat. refuse: Ein solches Konto nimmt nur camt.053 aus dem Bankkanal.',
    },
  },
  // A20 §13.3 (D205): a gap between two stored statements proven without a balance column, by the sum.
  {
    key: 'bank.csv_fill_proof',
    schema: { type: 'enum', values: ['auto', 'running_balance_only'] },
    default: 'auto',
    owningCapability: 'pay',
    dialCapability: 'pay',
    area: { id: 'A39', label: { en: 'Bank', 'de-CH': 'Bank' } },
    label: {
      en: 'Gap fill from an export: how the days are proven',
      'de-CH': 'Lücke aus einem Export füllen: womit die Tage geprüft werden',
    },
    description: {
      en: "auto: by the export's running balance when one is mapped, else, for a gap between two statements in the books, by the sum: the export's rows on the missing days must add up exactly to what the two statements leave open, the export must reach past both ends, hold no unreadable row, and agree with the books on both boundary days. running_balance_only: only the running balance proves a fill.",
      'de-CH': 'auto: am laufenden Saldo des Exports, wenn einer zugeordnet ist, sonst bei einer Lücke zwischen zwei Auszügen im Buch an der Summe: die Zeilen des Exports an den fehlenden Tagen ergeben genau, was die zwei Auszüge offen lassen, der Export reicht über beide Enden hinaus, hat keine unlesbare Zeile und stimmt an beiden Grenztagen mit dem Buch überein. running_balance_only: nur der laufende Saldo prüft eine Füllung.',
    },
  },
  // D188 (A39 §21): a line that names no counterparty (a debit-card purchase, a bank fee) gets the one its
  // text names: the merchant after the masked card number, or the account's own bank for a fee. `on` (the
  // default) reads it wherever the counterparty is read (rules, history, the miner, the inbox); `off` reads
  // only what the bank stated, as before, and a rule saved under a derived counterparty then stays silent.
  // It decides what a booking proposes, so `post` owns it and drafts it, like `bank.buchungsregel_mode`.
  {
    key: 'bank.derive_counterparty',
    schema: { type: 'enum', values: ['on', 'off'] },
    default: 'on',
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'A39', label: { en: 'Bank', 'de-CH': 'Bank' } },
    label: {
      en: 'Counterparty from the booking text',
      'de-CH': 'Gegenpartei aus dem Buchungstext',
    },
    description: {
      en: 'on (default): a bank line without a counterparty name or IBAN gets the one its text names: the merchant of a card purchase, or your bank for a fee line. Rules, history and rule suggestions then work on these lines. off: only what the bank stated counts.',
      'de-CH': 'on (Standard): Eine Bankzeile ohne Namen oder IBAN der Gegenpartei bekommt die Gegenpartei aus ihrem Text: den Händler einer Kartenzahlung oder deine Bank bei einer Gebühr. Buchungsregeln, Verlauf und Regelvorschläge funktionieren dann auch für diese Zeilen. off: Es zählt nur, was die Bank angibt.',
    },
  },
  // D208 point 8: the text of an entry a bank booking posts. `leg` (the default) takes the description of the
  // booking's rest leg, which is where a Buchungsregel keeps the booking text the person typed with the star;
  // `bank` keeps the bank's default text ("Bank: counterparty, remittance"), as before. A text the booking
  // names wins either way. It decides what a booking posts, so `post` owns it and drafts it.
  {
    key: 'bank.entry_text_from_leg',
    schema: { type: 'enum', values: ['leg', 'bank'] },
    default: 'leg',
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'A39', label: { en: 'Bank', 'de-CH': 'Bank' } },
    label: {
      en: 'Entry text of a bank booking',
      'de-CH': 'Buchungstext einer Bankbuchung',
    },
    description: {
      en: 'leg (default): an entry booked by a Buchungsregel carries the rule\'s booking text. bank: every bank entry carries the bank\'s text with counterparty and remittance. A text you type for one booking always wins.',
      'de-CH': 'leg (Standard): Eine Buchung über eine Buchungsregel trägt deren Buchungstext. bank: Jede Bankbuchung trägt den Text der Bank mit Gegenpartei und Mitteilung. Ein Text, den du für eine Buchung eingibst, gilt immer.',
    },
  },
  // D216 W8: ONE booking text on Bank and Pendenzen. `bank_style` (the default): approving a bank-line Vorschlag
  // posts the text Bank books, "<Gegenpartei>, <Text der Bank>" (`bookingText.ts`); `agent`: the agent's drafted
  // text, as before. A text the person edits always wins. It decides what a booking posts: `post` owns it.
  {
    key: 'bank.booking_text',
    schema: { type: 'enum', values: ['bank_style', 'agent'] },
    default: 'bank_style',
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'A39', label: { en: 'Bank', 'de-CH': 'Bank' } },
    label: {
      en: 'Booking text of an agent proposal',
      'de-CH': 'Buchungstext eines Agenten-Vorschlags',
    },
    description: {
      en: 'bank_style (default): an agent\'s proposal on a bank line books with the text Bank uses, counterparty and the bank\'s text; the agent\'s text stays visible as its proposal. agent: the agent\'s own text is booked. A text you edit always wins.',
      'de-CH': 'bank_style (Standard): Ein Vorschlag des Agenten zu einer Bankzeile wird mit dem Text gebucht, den auch Bank verwendet: Gegenpartei und Text der Bank; der Text des Agenten bleibt als sein Vorschlag sichtbar. agent: Der Text des Agenten wird gebucht. Ein Text, den du änderst, gilt immer.',
    },
  },
  // D188 (A39 §21.1): the CLOSED list of a bank's own fee texts, `;`-separated whole-text patterns (`<bank>`,
  // `<card>`), matched anchored at both ends. A line that matches one and names no counterparty is the
  // account's own bank. Extend it for another bank's exact wording; empty leaves only the bank code (CHRG).
  {
    key: 'bank.fee_texts',
    schema: { type: 'string', maxLength: 2000 },
    default: BANK_FEE_TEXTS_DEFAULT,
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'A39', label: { en: 'Bank', 'de-CH': 'Bank' } },
    label: {
      en: 'Texts of bank fee lines',
      'de-CH': 'Texte von Bankgebühren',
    },
    description: {
      en: 'The exact texts of your bank\'s own fee lines, separated by semicolons. A line without a counterparty whose WHOLE text is one of them is booked as coming from your bank, so one rule books all of them. <bank> stands for the bank\'s name and <card> for a masked card number (for example: Fee for <bank> Visa Debit Card no. <card>). Any other text is no fee line.',
      'de-CH': 'Die genauen Texte der Gebührenzeilen deiner Bank, durch Strichpunkte getrennt. Eine Zeile ohne Gegenpartei, deren GANZER Text einer davon ist, gilt als Zeile deiner Bank, sodass eine Regel alle davon bucht. <bank> steht für den Namen der Bank und <card> für eine maskierte Kartennummer (zum Beispiel: Gebühr für <bank> Debitkarte Nr. <card>). Jeder andere Text ist keine Gebührenzeile.',
    },
  },
  // D178 point 3 (A20 §11.5): the account a card payment's fee is proposed on. Empty (the default):
  // resolved in the chart, never by an id: 6940 Bankspesen when the chart has it, else the core seed's
  // 6900 Finanzaufwand. A number that names no live account falls back the same way.
  {
    key: 'bank.fee_account',
    schema: { type: 'string', maxLength: 16 },
    default: '',
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'A39', label: { en: 'Bank', 'de-CH': 'Bank' } },
    label: {
      en: 'Account for bank charges',
      'de-CH': 'Konto für Bankspesen',
    },
    description: {
      en: 'The account number bank charges are booked to: the fee of a card payment, and a fee the payer\'s bank deducted from an incoming payment (US-A14.13). Empty: 6940 Bankspesen if the chart has it, else 6900 Finanzaufwand. A number a bank line cannot be booked to (the bank account itself, for one) is passed over the same way.',
      'de-CH': 'Die Kontonummer für Bankspesen: die Gebühr einer Kartenzahlung und eine Gebühr, die die Bank des Zahlers von einer eingehenden Zahlung abgezogen hat (US-A14.13). Leer: 6940 Bankspesen, falls dein Kontenplan es hat, sonst 6900 Finanzaufwand. Eine Nummer, auf die keine Bankzeile gebucht werden kann (etwa das Bankkonto selbst), übergeht TILL ebenso.',
    },
  },
  // US-A14.13 (D233, row pay-fee-camt): whether a camt credit whose statement names the charges its payer's bank
  // deducted (`Chrgs`) proposes that fee on its bank line. `ignore` (the default) leaves the line as it is.
  {
    key: 'payments.camt_charges',
    schema: { type: 'enum', values: ['ignore', 'propose'] },
    default: 'ignore',
    owningCapability: 'pay',
    dialCapability: 'pay',
    humanOnly: true,
    area: { id: 'A14', label: { en: 'Payments', 'de-CH': 'Zahlungen' } },
    label: { en: 'Charges named in a bank statement', 'de-CH': 'Spesen aus dem Kontoauszug' },
    description: {
      en: 'ignore (default): an incoming payment short by the charges its bank statement names is shown as it is. propose: such a payment proposes the charges as Bankspesen on the invoice it pays, so the invoice is settled in full.',
      'de-CH': 'ignore (Standard): Eine eingehende Zahlung, der die im Kontoauszug genannten Spesen fehlen, wird gezeigt, wie sie ist. propose: Eine solche Zahlung schlägt die Spesen als Bankspesen auf der bezahlten Rechnung vor, sodass die Rechnung ganz beglichen ist.',
    },
  },
  // US-A14.14 (D233 decision 7, row pay-order): the order in which "Rest verteilen" fills a payment that names no
  // invoice. `off` (the default): each invoice's principal before its booked Mahngebühr, because the reminder's QR
  // asks for both and the debtor sees the invoice first. `on`: the fee before the principal (OR 85 Abs. 1).
  {
    key: 'payments.fees_first',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'pay',
    dialCapability: 'pay',
    humanOnly: true,
    area: { id: 'A14', label: { en: 'Payments', 'de-CH': 'Zahlungen' } },
    label: { en: 'Fees before the principal', 'de-CH': 'Gebühren vor dem Rechnungsbetrag' },
    description: {
      en: 'off (default): a payment that names no invoice settles each invoice before its booked dunning fee, oldest due first. on: the fee first, then the invoice (OR 85 Abs. 1).',
      'de-CH': 'off (Standard): Eine Zahlung ohne Rechnungsangabe begleicht jede Rechnung vor ihrer gebuchten Mahngebühr, die älteste fällige zuerst. on: zuerst die Gebühr, dann die Rechnung (OR 85 Abs. 1).',
    },
  },
  // D249 (D233 P0): where the net of a write-off's VAT correction books. `auto` (the default): 3805 Verluste aus
  // Forderungen, except under Saldo where the Tätigkeiten are attributed by account (the sale's own revenue account,
  // so the reduction lands on the Tätigkeit it was declared on). It changes where money is booked: `post`, human-only.
  {
    key: 'payments.write_off_account',
    schema: { type: 'enum', values: ['auto', 'loss_account', 'revenue_account'] },
    default: 'auto',
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'A14', label: { en: 'Payments', 'de-CH': 'Zahlungen' } },
    label: { en: 'Account for a write-off', 'de-CH': 'Konto für eine Ausbuchung' },
    description: {
      en: 'auto (default): 3805 Verluste aus Forderungen, or the sale\'s revenue account where the Saldo Tätigkeiten are attributed by account. loss_account: always 3805. revenue_account: always the sale\'s revenue account. The VAT of the write-off is corrected either way.',
      'de-CH': 'auto (Standard): 3805 Verluste aus Forderungen, oder das Ertragskonto des Verkaufs, wo die Saldo-Tätigkeiten über die Konten zugeordnet sind. loss_account: immer 3805. revenue_account: immer das Ertragskonto des Verkaufs. Die MWST der Ausbuchung wird in jedem Fall korrigiert.',
    },
  },
  // D249 (owner, 26.11.2026: "should be a customization that the user can choose"): a credit note on an invoice
  // with a live write-off. `cap` (the default): credit only what is neither credited nor written off, per line.
  // `refuse`: undo the write-off first. Either way no VAT is released twice.
  {
    key: 'payments.credit_after_write_off',
    schema: { type: 'enum', values: ['cap', 'refuse'] },
    default: 'cap',
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'A14', label: { en: 'Payments', 'de-CH': 'Zahlungen' } },
    label: { en: 'Credit note after a write-off', 'de-CH': 'Gutschrift nach einer Ausbuchung' },
    description: {
      en: 'cap (default): a credit note credits at most what is neither credited nor written off on each line. refuse: a credit note waits until the write-off is undone.',
      'de-CH': 'cap (Standard): Eine Gutschrift schreibt pro Position höchstens gut, was weder gutgeschrieben noch ausgebucht ist. refuse: Eine Gutschrift wartet, bis die Ausbuchung rückgängig gemacht ist.',
    },
  },
  // D178 point 1 (A39 §17.1): a bank line booked against a CONTACT with no document (bexio's
  // "Kundenbuchung"). `guthaben` (the owner's pick and the default): the amount becomes the contact's
  // Guthaben through A14's unallocated rest, applied later to an invoice or bill by `allocate_payment`.
  // `anzahlung`: the amount is booked to an Anzahlungen account instead (the two accounts below). It
  // changes what money does and where, so it is owned by `pay`, the right the contact target needs, and
  // drafted under the `pay` family on the agent dial. A single booking may differ with an audited reason.
  {
    key: 'bank.contact_booking_mode',
    schema: { type: 'enum', values: ['guthaben', 'anzahlung'] },
    default: 'guthaben',
    owningCapability: 'pay',
    dialCapability: 'pay',
    area: { id: 'A39', label: { en: 'Bank', 'de-CH': 'Bank' } },
    label: { en: 'Booking a bank line to a contact', 'de-CH': 'Bankzeile auf einen Kontakt buchen' },
    description: {
      en: 'guthaben: the amount becomes the contact\'s credit and is applied to a later invoice or bill. anzahlung: the amount is booked to the prepayment accounts below.',
      'de-CH': 'guthaben: Der Betrag wird zum Guthaben des Kontakts und später mit einer Rechnung verrechnet. anzahlung: Der Betrag wird auf die Anzahlungskonten unten gebucht.',
    },
  },
  // D178 point 1 (A39 §17.1): the account a customer's prepayment (or its refund) is booked to in the
  // `anzahlung` mode. 2030 "Erhaltene Anzahlungen" in the Schweizer Kontenrahmen KMU (school version and
  // veb.ch edition, group 200), a liability. TILL's core seed does not carry it: the booking refuses
  // `needs_anzahlung_account` until the account exists or this setting names another one.
  {
    key: 'bank.anzahlung_customer_account',
    schema: { type: 'string', maxLength: 10 },
    default: '2030',
    owningCapability: 'pay',
    dialCapability: 'pay',
    area: { id: 'A39', label: { en: 'Bank', 'de-CH': 'Bank' } },
    label: { en: 'Account for customer prepayments', 'de-CH': 'Konto für erhaltene Anzahlungen' },
    description: {
      en: 'The account number a prepayment received from a customer is booked to when a bank line is booked to a contact as a prepayment.',
      'de-CH': 'Die Kontonummer, auf die eine Anzahlung eines Kunden gebucht wird, wenn eine Bankzeile als Anzahlung auf einen Kontakt gebucht wird.',
    },
  },
  // D178 point 1 (A39 §17.1): the account a prepayment MADE to a supplier (or its refund) is booked to in
  // the `anzahlung` mode. The KMU chart has no dedicated account for it: 1190 "Sonstige kurzfristige
  // Forderungen" (group 114) holds a claim to a delivery; 1170/1171 are Vorsteuer and never a default.
  {
    key: 'bank.anzahlung_supplier_account',
    schema: { type: 'string', maxLength: 10 },
    default: '1190',
    owningCapability: 'pay',
    dialCapability: 'pay',
    area: { id: 'A39', label: { en: 'Bank', 'de-CH': 'Bank' } },
    label: { en: 'Account for prepayments to suppliers', 'de-CH': 'Konto für geleistete Anzahlungen' },
    description: {
      en: 'The account number a prepayment made to a supplier is booked to when a bank line is booked to a contact as a prepayment.',
      'de-CH': 'Die Kontonummer, auf die eine Anzahlung an einen Lieferanten gebucht wird, wenn eine Bankzeile als Anzahlung auf einen Kontakt gebucht wird.',
    },
  },
  // Owner, 21.10.2026 (A39 §17.1): an Anzahlung received or made on a Bankkonto in ANOTHER currency.
  // `fixed` (the owner's pick, the default): fixed in the base currency at the receipt rate, a
  // non-monetary item never revalued (a conversion entry carries the bank leg, the Anzahlungen account
  // holds francs). `foreign`: held in the account's currency and revalued at the period end like any
  // foreign position. It decides where money sits, so `pay` owns it, as the mode above.
  {
    key: 'bank.anzahlung_fx_mode',
    schema: { type: 'enum', values: ['fixed', 'foreign'] },
    default: 'fixed',
    owningCapability: 'pay',
    dialCapability: 'pay',
    area: { id: 'A39', label: { en: 'Bank', 'de-CH': 'Bank' } },
    label: { en: 'Prepayments on a foreign-currency account', 'de-CH': 'Anzahlungen auf einem Fremdwährungskonto' },
    description: {
      en: 'fixed: the prepayment is fixed in the book currency at the receipt rate and never revalued. foreign: it is held in the account currency and revalued at the period end.',
      'de-CH': 'fixed: Die Anzahlung wird zum Kurs bei Eingang in der Buchungswährung festgehalten und nie neu bewertet. foreign: Sie bleibt in der Kontowährung und wird am Periodenende neu bewertet.',
    },
  },
  // Owner, 21.10.2026: VAT on a RECEIVED customer Anzahlung. Off (the default): the VAT arises with the
  // invoice. On: the Umsatzsteuer is booked when the Anzahlung arrives (MWSTG Art. 40) and cleared when the
  // Guthaben is applied to the invoice (anzahlungVat.ts). It changes a filed figure, so it is owned by the
  // VAT configuration right and drafted under `vat-file`, as `set_fx_method` is.
  {
    key: 'bank.anzahlung_vat',
    schema: { type: 'boolean' },
    default: false,
    owningCapability: 'manage_vat_config',
    dialCapability: 'vat-file',
    area: { id: 'A39', label: { en: 'Bank', 'de-CH': 'Bank' } },
    label: { en: 'VAT on received prepayments', 'de-CH': 'MWST auf erhaltenen Anzahlungen' },
    description: {
      en: 'On: the VAT on a customer prepayment is booked when it arrives and cleared when the prepayment is applied to the invoice. Off: the VAT arises with the invoice.',
      'de-CH': 'Ein: Die MWST auf einer Anzahlung eines Kunden wird bei Eingang gebucht und beim Anrechnen an die Rechnung zurückgebucht. Aus: Die MWST entsteht mit der Rechnung.',
    },
  },
  // The code the VAT on a received Anzahlung is booked with: the normal rate, `UST81`, by default.
  {
    key: 'bank.anzahlung_vat_code',
    schema: { type: 'string', maxLength: 20 },
    default: 'UST81',
    owningCapability: 'manage_vat_config',
    dialCapability: 'vat-file',
    area: { id: 'A39', label: { en: 'Bank', 'de-CH': 'Bank' } },
    label: { en: 'VAT code for received prepayments', 'de-CH': 'MWST-Code für erhaltene Anzahlungen' },
    description: {
      en: 'The output VAT code a received prepayment is taxed with when VAT on received prepayments is on.',
      'de-CH': 'Der Umsatzsteuer-Code, mit dem eine erhaltene Anzahlung besteuert wird, wenn die MWST auf erhaltenen Anzahlungen eingeschaltet ist.',
    },
  },
  // Owner, 21.10.2026 (critic E3-R2-2): a refund of a customer prepayment whose VAT was booked on receipt is
  // an Entgeltsminderung. `reverse` (the default): the matching share of the receipt VAT is corrected
  // automatically. `refuse`: the refund books only once the call states the correction. `warn`: the refund
  // books with a warning and the VAT stays. A filed figure, so owned and drafted like the two above.
  {
    key: 'bank.anzahlung_vat_refund',
    schema: { type: 'enum', values: ['reverse', 'refuse', 'warn'] },
    default: 'reverse',
    owningCapability: 'manage_vat_config',
    dialCapability: 'vat-file',
    area: { id: 'A39', label: { en: 'Bank', 'de-CH': 'Bank' } },
    label: { en: 'VAT when a prepayment is refunded', 'de-CH': 'MWST bei Rückzahlung einer Anzahlung' },
    description: {
      en: 'reverse: the VAT booked on the refunded prepayment is corrected automatically. refuse: the refund needs the correction stated. warn: the refund books with a warning.',
      'de-CH': 'reverse: Die MWST auf der zurückbezahlten Anzahlung wird automatisch korrigiert. refuse: Die Rückzahlung braucht die Angabe zur Korrektur. warn: Die Rückzahlung wird mit einem Hinweis gebucht.',
    },
  },
  // --- N03, Buchungsregeln that learn ---------------------------------------------------------------
  // D183 (N03 §6b): the rule miner and the rule health flag. Each only decides what TILL OFFERS (a
  // Vorschlag a person approves, a "Regel anpassen?" hint); the miner never writes a rule and stats are
  // derived evidence, never edited (Fixed). Owned by `post` and drafted under `post`: they shape what a
  // booking proposes, the capability `set_bank_standard` itself asks.
  {
    key: 'rules.miner',
    schema: { type: 'enum', values: ['on', 'off'] },
    default: 'on',
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'N03', label: { en: 'Buchungsregeln', 'de-CH': 'Buchungsregeln' } },
    label: { en: 'Propose new rules from the bookings', 'de-CH': 'Neue Regeln aus den Buchungen vorschlagen' },
    description: {
      en: 'on (default): once a day TILL looks for counterparties you booked the same way several times and proposes a rule in Pendenzen. off: no proposals.',
      'de-CH': 'on (Standard): Einmal am Tag sucht TILL Gegenparteien, die du mehrmals gleich gebucht hast, und schlägt in den Pendenzen eine Regel vor. off: keine Vorschläge.',
    },
  },
  {
    key: 'rules.miner_min_repeats',
    schema: { type: 'integer', min: 2, max: 50, unit: 'items' },
    default: 3,
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'N03', label: { en: 'Buchungsregeln', 'de-CH': 'Buchungsregeln' } },
    label: { en: 'Same bookings before a rule is proposed', 'de-CH': 'Gleiche Buchungen bis zum Regelvorschlag' },
    description: {
      en: 'How many lines of one counterparty must be booked to the same accounts, VAT codes and split before TILL proposes a rule.',
      'de-CH': 'Wie viele Zeilen einer Gegenpartei gleich gebucht sein müssen (Konten, MWST-Codes, Aufteilung), bis TILL eine Regel vorschlägt.',
    },
  },
  {
    key: 'rules.miner_lookback_days',
    schema: { type: 'integer', min: 30, max: 1095, unit: 'days' },
    default: 365,
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'N03', label: { en: 'Buchungsregeln', 'de-CH': 'Buchungsregeln' } },
    label: { en: 'How far back proposals look', 'de-CH': 'Wie weit Regelvorschläge zurückschauen' },
    description: {
      en: 'Only bank lines booked within this many days count towards a proposed rule, and its test looks this far back by default.',
      'de-CH': 'Nur Bankzeilen aus so vielen Tagen zählen für einen Regelvorschlag, und sein Test schaut standardmässig so weit zurück.',
    },
  },
  {
    key: 'rules.miner_max_open',
    schema: { type: 'integer', min: 1, max: 100, unit: 'items' },
    default: 10,
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'N03', label: { en: 'Buchungsregeln', 'de-CH': 'Buchungsregeln' } },
    label: { en: 'Open rule proposals at most', 'de-CH': 'Höchstens offene Regelvorschläge' },
    description: {
      en: 'At most this many rule proposals wait in Pendenzen at once; the ones with the newest bookings come first.',
      'de-CH': 'Höchstens so viele Regelvorschläge warten gleichzeitig in den Pendenzen; die mit den neusten Buchungen kommen zuerst.',
    },
  },
  {
    key: 'rules.health_changed_of_last5',
    schema: { type: 'integer', min: 1, max: 5, unit: 'items' },
    default: 2,
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'N03', label: { en: 'Buchungsregeln', 'de-CH': 'Buchungsregeln' } },
    label: { en: "When a rule asks 'Adjust rule?'", 'de-CH': "Wann eine Regel 'Regel anpassen?' fragt" },
    description: {
      en: 'A rule is flagged when at least this many of its last 5 proposals were changed before booking.',
      'de-CH': 'Eine Regel wird markiert, wenn mindestens so viele ihrer letzten 5 Vorschläge vor dem Buchen geändert wurden.',
    },
  },
  // --- N04, Autopilot: rules that earn the right to book, and Dauerbuchungen ------------------------------
  // D183 (N04 §6b): earned autonomy per Buchungsregel. Every autobook setting is HUMAN-ONLY (a governed seat
  // can neither change nor propose a change): together with the grant they decide what books with no person
  // looking, so an agent never widens its own reach. Owned by `post` (the right `book_bank_line` asserts for
  // a booking to accounts, the right the grant itself needs) and drafted under `post`.
  {
    key: 'rules.autobook',
    schema: { type: 'enum', values: ['offer', 'off'] },
    default: 'offer',
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'N04', label: { en: 'Autopilot', 'de-CH': 'Autopilot' } },
    label: { en: 'Rules that book on their own', 'de-CH': 'Regeln, die selbst buchen' },
    description: {
      en: 'offer (default): a rule you accepted unchanged often enough is offered for automatic booking, and a rule you switched on books its lines by itself. off: nothing is booked automatically and nothing is offered; the switches are kept and work again when you choose offer.',
      'de-CH': 'offer (Standard): Eine Regel, die du oft genug unverändert übernommen hast, wird dir zum automatischen Buchen angeboten, und eine eingeschaltete Regel bucht ihre Zeilen selbst. off: Nichts wird automatisch gebucht und nichts angeboten; die Schalter bleiben gespeichert und gelten wieder, sobald du offer wählst.',
    },
  },
  // Critic N04 F5: a schedule an AGENT set proposes as `system`; how many of its Vorschläge may wait at once
  // (catch-up of a far start included), so an agent's schedule cannot flood Pendenzen. A person's schedule
  // is bounded only by the engine's per-tick catch-up cap. Human-only.
  {
    key: 'rules.vorlage_agent_open_max',
    schema: { type: 'integer', min: 1, max: 24, unit: 'items' },
    default: 3,
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'N04', label: { en: 'Autopilot', 'de-CH': 'Autopilot' } },
    label: { en: 'Open proposals of an agent schedule', 'de-CH': 'Offene Vorschläge einer Agenten-Wiederholung' },
    description: {
      en: 'How many proposals a recurring entry set up by the agent may have waiting at once. Further periods are proposed once you decided the waiting ones; none is skipped.',
      'de-CH': 'Wie viele Vorschläge eine vom Agenten eingerichtete Dauerbuchung gleichzeitig offen haben darf. Weitere Perioden folgen, sobald du die offenen entschieden hast; keine fällt weg.',
    },
  },
  // A41 (D184 point 6): ASK FIRST. Until a person answered it, no rule is offered and none can be granted; the
  // rule card asks 3 / 5 / 10 with the suggestion (5, was 10 before D184) pre-selected.
  {
    key: 'rules.autobook_offer_after',
    schema: { type: 'integer', min: 3, max: 100, unit: 'items' },
    default: 5,
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    askFirst: true,
    area: { id: 'N04', label: { en: 'Autopilot', 'de-CH': 'Autopilot' } },
    label: { en: 'Unchanged bookings before the offer', 'de-CH': 'Unveränderte Buchungen bis zum Angebot' },
    description: {
      en: "How many times you must have booked a rule's proposal unchanged (since the rule was last edited or paused) before TILL offers to book it automatically.",
      'de-CH': 'Wie oft du den Vorschlag einer Regel unverändert gebucht haben musst (seit sie zuletzt bearbeitet oder pausiert wurde), bis TILL dir das automatische Buchen anbietet.',
    },
  },
  {
    key: 'rules.autobook_amount_headroom',
    schema: { type: 'integer', min: 100, max: 1000, unit: 'percent' },
    default: 150,
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'N04', label: { en: 'Autopilot', 'de-CH': 'Autopilot' } },
    label: { en: 'Amount ceiling (percent of the largest booking)', 'de-CH': 'Betragsgrenze (Prozent der grössten Buchung)' },
    description: {
      en: "When you switch a rule on, its ceiling is fixed at this percentage of the largest booking you confirmed yourself, in that booking's currency. A larger line or one in another currency is never booked automatically.",
      'de-CH': 'Beim Einschalten wird die Grenze einer Regel auf diesen Prozentsatz der grössten Buchung festgelegt, die du selbst bestätigt hast, in deren Währung. Eine grössere Zeile oder eine in anderer Währung wird nie automatisch gebucht.',
    },
  },
  {
    key: 'rules.autobook_suspend_on_change',
    schema: { type: 'enum', values: ['on', 'off'] },
    default: 'on',
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'N04', label: { en: 'Autopilot', 'de-CH': 'Autopilot' } },
    label: { en: 'Pause a rule when you change its proposal', 'de-CH': 'Regel pausieren, wenn du ihren Vorschlag änderst' },
    description: {
      en: "on (default): booking a line differently from what an automatic rule proposes pauses that rule's automatic booking. off: it keeps booking. Undoing an automatic booking always pauses the rule.",
      'de-CH': 'on (Standard): Buchst du eine Zeile anders, als eine automatische Regel vorschlägt, pausiert das automatische Buchen dieser Regel. off: Sie bucht weiter. Das Rückgängigmachen einer automatischen Buchung pausiert die Regel immer.',
    },
  },
  {
    key: 'rules.autobook_scope',
    schema: { type: 'enum', values: ['new_lines', 'open_lines'] },
    default: 'new_lines',
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'N04', label: { en: 'Autopilot', 'de-CH': 'Autopilot' } },
    label: { en: 'Which lines a switched-on rule books', 'de-CH': 'Welche Zeilen eine eingeschaltete Regel bucht' },
    description: {
      en: 'new_lines (default): only bank lines imported after you switched the rule on. open_lines: also the lines that were already waiting.',
      'de-CH': 'new_lines (Standard): Nur Bankzeilen, die nach dem Einschalten der Regel eingelesen werden. open_lines: Auch die Zeilen, die schon offen waren.',
    },
  },
  // D188 (A39 §21): may a rule keyed by a DERIVED counterparty (read from the booking text, not stated by
  // the bank) book its own lines? N04 keeps a NAME key out of the autopilot because a name could be another
  // business. `all` (the default, the owner's pick of 09.11.2026): a card merchant's rule and a fee rule of the
  // account's own bank may book unattended, still only after the person's grant and with N04's receipt and
  // amount checks. `bank_fees`: only the own bank's fee lines (the text starts with the bank's fee phrase and
  // the line names nobody else). `off`: no derived key ever books unattended. Human-only like every autobook
  // setting.
  {
    key: 'rules.autobook_derived_keys',
    schema: { type: 'enum', values: ['all', 'bank_fees', 'off'] },
    default: 'all',
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'N04', label: { en: 'Autopilot', 'de-CH': 'Autopilot' } },
    label: { en: 'Automatic booking of lines without a stated counterparty', 'de-CH': 'Automatisches Buchen von Zeilen ohne angegebene Gegenpartei' },
    description: {
      en: 'all (default): a rule whose counterparty TILL read from the booking text (a card merchant, the fee lines of your own bank) may book automatically once you switch it on, with the same receipt and amount checks as every rule. bank_fees: only the fee lines of your own bank. off: such a rule never books by itself.',
      'de-CH': 'all (Standard): Eine Regel, deren Gegenpartei TILL aus dem Buchungstext gelesen hat (ein Kartenhändler, die Gebührenzeilen deiner eigenen Bank), darf automatisch buchen, sobald du sie einschaltest, mit denselben Beleg- und Betragsprüfungen wie jede Regel. bank_fees: Nur die Gebührenzeilen deiner eigenen Bank. off: Eine solche Regel bucht nie von selbst.',
    },
  },
  // A41.3 re-cut v2 (D184 point 2): a switched-on rule books a line that expects a receipt only with the line's
  // ASSIGNED receipt (`belegVerdict.ts`: the engine's unique pairing, or a person's "Anhängen"), attached in the
  // booking's own transaction; otherwise the line waits ("wartet auf Beleg"). Human-only like every autobook
  // setting.
  {
    key: 'rules.autobook_requires_beleg',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'N04', label: { en: 'Autopilot', 'de-CH': 'Autopilot' } },
    label: { en: 'Automatic booking needs its receipt', 'de-CH': 'Automatisches Buchen braucht den Beleg' },
    description: {
      en: 'off (default): a switched-on rule books its lines as before. on: it books a line that needs a receipt only when that receipt is assigned to the line (TILL found exactly one fitting receipt, or you attached it), and attaches it in the same booking; otherwise the line waits for its receipt and shows in the daily digest.',
      'de-CH': 'off (Standard): Eine eingeschaltete Regel bucht ihre Zeilen wie bisher. on: Sie bucht eine Zeile, die einen Beleg braucht, nur wenn der Zeile ihr Beleg zugeordnet ist (TILL hat genau einen passenden Beleg gefunden, oder du hast ihn angehängt), und hängt ihn in derselben Buchung an; sonst wartet die Zeile auf ihren Beleg und steht in der Tagesübersicht.',
    },
  },
  // C00 US-C00.10 (K2, D231 decision 1): the currency a new document takes when none is named. `contact`
  // (default): the contact's own `defaultCurrency` (`documentCurrencyFor`, `src/core/sales/contact.ts`), so a EUR
  // supplier's documents start in EUR. `base`: the workspace base currency, the behaviour before K2. An explicit
  // currency on the call always wins; FX at issue is A06's, unchanged. Owned by `issue`, the right that drafts.
  {
    key: 'contacts.document_currency',
    schema: { type: 'enum', values: ['contact', 'base'] },
    default: 'contact',
    owningCapability: 'issue',
    dialCapability: 'issue',
    area: { id: 'C00', label: { en: 'Contacts', 'de-CH': 'Kontakte' } },
    label: { en: 'Currency of a new document', 'de-CH': 'Währung eines neuen Dokuments' },
    description: {
      en: 'contact (default): a new document without a currency takes the contact\'s currency. base: it takes the base currency of the books. A currency named on the document always wins.',
      'de-CH': 'contact (Standard): Ein neues Dokument ohne Währung übernimmt die Währung des Kontakts. base: Es übernimmt die Grundwährung der Buchhaltung. Eine am Dokument genannte Währung gilt immer.',
    },
  },
  // D253 item 8 (owner, 27.11.2026): what erasing a contact keeps of a point-of-sale buyer (the name, the address and
  // the GwG identification record of `pos_sale`, and the buyer line of its frozen receipt, item 9). The GwG keeps a
  // dealer's identification only for a cash deal of more than CHF 100'000 (Art. 8a Abs. 1; CHF 15'000 for precious
  // metals and gemstones, Abs. 2bis, in force since 01.10.2026, AS 2026 323; the tranches of one deal added up,
  // Abs. 3), with the documentation duty of Art. 7. Human-only: what personal data an erasure keeps is a person's
  // decision. Owned by `contacts.merge`, the right the erasure asks.
  {
    key: 'contacts.erasure_pos_buyer_retention',
    schema: { type: 'enum', values: ['legal_threshold', 'configured_limit', 'all_buyer_sales'] },
    default: 'legal_threshold',
    owningCapability: 'contacts.merge',
    dialCapability: 'customize',
    humanOnly: true,
    area: { id: 'C00', label: { en: 'Contacts', 'de-CH': 'Kontakte' } },
    label: { en: 'Counter-sale buyer on erasure', 'de-CH': 'Käufer eines Barverkaufs beim Löschen' },
    description: {
      en: 'legal_threshold (default): erasing a contact keeps the buyer\'s name, address and GwG record only on a cash sale of more than CHF 100\'000, the parts of one deal added up (CHF 15\'000 for a dealer in precious metals or gemstones, GwG Art. 8a Abs. 2bis), as GwG Art. 8a and Art. 7 require; every smaller sale loses them, and its receipt shows "Kunde (anonymisiert)". configured_limit: the same, measured against your own GwG limit (cash.gwg_limit_minor or cash.gwg_limit_precious_minor). all_buyer_sales: every sale keeps its buyer, as before. Only a person can change this.',
      'de-CH': 'legal_threshold (Standard): Beim Löschen eines Kontakts bleiben Name, Adresse und GwG-Angaben des Käufers nur bei einem Barverkauf über CHF 100\'000 erhalten, die Teile eines Geschäfts zusammengezählt (CHF 15\'000 beim Handel mit Edelmetallen oder Edelsteinen, GwG Art. 8a Abs. 2bis), wie es GwG Art. 8a und Art. 7 verlangen; jeder kleinere Verkauf verliert sie, und seine Quittung zeigt «Kunde (anonymisiert)». configured_limit: gleich, gemessen an deiner eigenen GwG-Grenze (cash.gwg_limit_minor oder cash.gwg_limit_precious_minor). all_buyer_sales: Jeder Verkauf behält seinen Käufer, wie bisher. Nur eine Person kann das ändern.',
    },
  },
  // D183 (N04 US-N04.5): due Serienrechnungen generated by the scheduler as the owner seat. `draft` (the
  // default): due invoices become drafts and are never issued unattended, whatever a schedule's autoIssue
  // says. `honour_auto_issue`: each schedule's own autoIssue decides. `off`: the scheduler leaves A12 alone.
  // Human-only (an agent never arms unattended issuing); owned by `issue`, the right `run_due_recurring` asks.
  {
    key: 'recurring.auto_generate',
    schema: { type: 'enum', values: ['draft', 'honour_auto_issue', 'off'] },
    default: 'draft',
    owningCapability: 'issue',
    dialCapability: 'issue',
    humanOnly: true,
    area: { id: 'N04', label: { en: 'Autopilot', 'de-CH': 'Autopilot' } },
    label: { en: 'Due recurring invoices', 'de-CH': 'Fällige Serienrechnungen' },
    description: {
      en: 'draft (default): TILL creates due recurring invoices as drafts by itself and never issues them. honour_auto_issue: a schedule set to issue automatically is issued. off: nothing is created until you run it.',
      'de-CH': 'draft (Standard): TILL erstellt fällige Serienrechnungen selbst als Entwürfe und stellt sie nie aus. honour_auto_issue: Eine Serie, die automatisch ausstellen soll, wird ausgestellt. off: Nichts wird erstellt, bis du es auslöst.',
    },
  },
  // D234 W2 (A12 §2b, §6b): how a Serie bills its periods. Every money default keeps today's behaviour (Phase B
  // choice 7): advance timing, the template price, missed periods billed on resume, unpaid invoices ignored.
  {
    key: 'recurring.line_period_text',
    schema: { type: 'enum', values: ['month', 'range', 'off'] },
    default: 'month',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'A12', label: { en: 'Recurring invoices', 'de-CH': 'Serienrechnungen' } },
    label: { en: 'Service period on a recurring line', 'de-CH': 'Leistungsperiode auf der Serienposition' },
    description: {
      en: 'month (default): a line names its period in words, "November 2026", "1. Quartal 2027" or "2027" when the period is exactly that month, quarter or year, else the dates. range: always the dates. off: the line keeps its own text.',
      'de-CH': 'month (Standard): Die Position nennt ihre Periode in Worten, "November 2026", "1. Quartal 2027" oder "2027", wenn die Periode genau dieser Monat, dieses Quartal oder Jahr ist, sonst die Daten. range: immer die Daten. off: Die Position behält ihren Text.',
    },
  },
  {
    key: 'recurring.billing_timing',
    schema: { type: 'enum', values: ['advance', 'arrears'] },
    default: 'advance',
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'A12', label: { en: 'Recurring invoices', 'de-CH': 'Serienrechnungen' } },
    label: { en: 'When a new recurring invoice bills its period', 'de-CH': 'Wann eine neue Serie ihre Periode verrechnet' },
    description: {
      en: 'advance (default): a new Serie bills each period on its first day. arrears: it bills the period that just ended, on the first day of the next one. Each Serie can differ.',
      'de-CH': 'advance (Standard): Eine neue Serie verrechnet jede Periode an ihrem ersten Tag. arrears: Sie verrechnet die eben abgelaufene Periode am ersten Tag der nächsten. Jede Serie kann abweichen.',
    },
  },
  {
    key: 'recurring.item_price',
    schema: { type: 'enum', values: ['template', 'item_current'] },
    default: 'template',
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'A12', label: { en: 'Recurring invoices', 'de-CH': 'Serienrechnungen' } },
    label: { en: 'Price of a recurring line with an item', 'de-CH': 'Preis einer Serienposition mit Artikel' },
    description: {
      en: 'template (default): the line bills the price stored in the Serie. item_current: it bills the item price of the run day, also when it catches up several periods; a price set by a change from a date wins.',
      'de-CH': 'template (Standard): Die Position verrechnet den Preis in der Serie. item_current: Sie verrechnet den Artikelpreis des Lauftags, auch beim Nachholen mehrerer Perioden; ein Preis aus einer Änderung ab Datum geht vor.',
    },
  },
  {
    key: 'recurring.resume_missed',
    schema: { type: 'enum', values: ['bill', 'ask', 'skip'] },
    default: 'bill',
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'A12', label: { en: 'Recurring invoices', 'de-CH': 'Serienrechnungen' } },
    label: { en: 'Periods missed while a recurring invoice was paused', 'de-CH': 'Perioden, die während einer Pause fällig wurden' },
    description: {
      en: 'bill (default): resuming bills every period that fell due while paused. ask: the Studio asks on resume; an unattended resume bills. skip: they are skipped and never billed.',
      'de-CH': 'bill (Standard): Beim Fortsetzen werden alle Perioden verrechnet, die während der Pause fällig wurden. ask: Das Studio fragt beim Fortsetzen; ein Fortsetzen ohne Person verrechnet. skip: Sie werden übersprungen und nie verrechnet.',
    },
  },
  {
    key: 'recurring.batch_warn_count',
    schema: { type: 'integer', min: 1, max: 10000 },
    default: 20,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'A12', label: { en: 'Recurring invoices', 'de-CH': 'Serienrechnungen' } },
    label: { en: 'Ask before making this many recurring invoices', 'de-CH': 'Nachfragen ab so vielen Serienrechnungen' },
    description: {
      en: 'When making everything due up to a date, TILL asks before it makes more invoices than this. 20 (default).',
      'de-CH': 'Beim Erstellen aller fälligen Rechnungen bis zu einem Datum fragt TILL nach, bevor mehr Rechnungen als diese Zahl entstehen. 20 (Standard).',
    },
  },
  {
    key: 'recurring.unpaid_policy',
    schema: { type: 'enum', values: ['continue', 'flag', 'pause'] },
    default: 'continue',
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'A12', label: { en: 'Recurring invoices', 'de-CH': 'Serienrechnungen' } },
    label: { en: 'Recurring invoice whose invoices stay unpaid', 'de-CH': 'Serie mit unbezahlten Rechnungen' },
    description: {
      en: 'continue (default): the Serie keeps billing. flag: a Serie with an own invoice overdue by more than the days below shows under Pendenzen and keeps billing. pause: it is paused before it bills again.',
      'de-CH': 'continue (Standard): Die Serie verrechnet weiter. flag: Eine Serie mit einer eigenen Rechnung, die länger als die Tage unten überfällig ist, erscheint unter Pendenzen und verrechnet weiter. pause: Sie wird pausiert, bevor sie wieder verrechnet.',
    },
  },
  {
    key: 'recurring.unpaid_days',
    schema: { type: 'integer', min: 1, max: 3650 },
    default: 60,
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'A12', label: { en: 'Recurring invoices', 'de-CH': 'Serienrechnungen' } },
    label: { en: 'Days overdue before a recurring invoice counts as unpaid', 'de-CH': 'Tage überfällig, ab denen eine Serie als unbezahlt gilt' },
    description: {
      en: 'How many days past its due date an invoice of the Serie may be open before the rule above applies. 60 (default).',
      'de-CH': 'Wie viele Tage nach Fälligkeit eine Rechnung der Serie offen sein darf, bevor die Regel oben greift. 60 (Standard).',
    },
  },
  // D234 W3 (US-A12.25, row life-ending-soon): how far ahead a Serie's end shows under Pendenzen.
  {
    key: 'recurring.ending_soon_days',
    schema: { type: 'integer', min: 1, max: 365 },
    default: 30,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'A12', label: { en: 'Recurring invoices', 'de-CH': 'Serienrechnungen' } },
    label: { en: 'Days ahead a Serie ending shows', 'de-CH': 'Tage, ab denen eine endende Serie erscheint' },
    description: {
      en: 'A Serie whose end date or last invoice falls within these days shows under Pendenzen. 30 (default).',
      'de-CH': 'Eine Serie, deren Enddatum oder letzte Rechnung in diese Tage fällt, erscheint unter Pendenzen. 30 (Standard).',
    },
  },
  // D234 W4 (US-A12.24, row life-end-reason; Add now, off): whether ending a Serie needs a reason.
  {
    key: 'recurring.end_reason_required',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'A12', label: { en: 'Recurring invoices', 'de-CH': 'Serienrechnungen' } },
    label: { en: 'Ending a Serie needs a reason', 'de-CH': 'Beenden einer Serie braucht einen Grund' },
    description: {
      en: 'off (default): a reason is optional. on: ending a Serie without a reason is refused.',
      'de-CH': 'off (Standard): Ein Grund ist freiwillig. on: Ohne Grund lässt sich eine Serie nicht beenden.',
    },
  },
  // D234 W5 (US-A12.38, row cyc-prebill; owner tick 23.11.2026, off by default): one invoice bills a Serie's
  // `prebillPeriods` ahead, one line per period with its own Leistungsdatum.
  {
    key: 'recurring.prebill',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'A12', label: { en: 'Recurring invoices', 'de-CH': 'Serienrechnungen' } },
    label: { en: 'Bill several periods ahead in one invoice', 'de-CH': 'Mehrere Perioden im Voraus in einer Rechnung' },
    description: {
      en: 'off (default): every period is its own invoice. on: a Serie billed in advance with "Perioden im Voraus" above 1 drafts one invoice for that many periods, one line per period with its own Leistungsdatum and VAT; a later run bills nothing for a covered period.',
      'de-CH': 'off (Standard): Jede Periode ist eine eigene Rechnung. on: Eine Serie, die im Voraus verrechnet und «Perioden im Voraus» über 1 hat, erstellt eine Rechnung für so viele Perioden, je Periode eine Position mit eigenem Leistungsdatum und eigener MWST; ein späterer Lauf verrechnet eine abgedeckte Periode nicht noch einmal.',
    },
  },
  // D234 W3 (US-A12.37, row acct-accrual, Add now, off): the year-end Abgrenzung of Serien and Mandate. OR Art. 958b
  // Abs. 2 lets a small book skip it, so the default proposes nothing (today's behaviour).
  {
    key: 'recurring.year_end_accrual',
    schema: { type: 'enum', values: ['off', 'propose'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'A12', label: { en: 'Recurring invoices', 'de-CH': 'Serienrechnungen' } },
    label: { en: 'Year-end accruals for recurring invoices and retainers', 'de-CH': 'Abgrenzung von Serien und Mandaten am Jahresende' },
    description: {
      en: 'off (default): nothing is proposed. propose: the year-end read proposes one Abgrenzung per Serie invoice billed ahead across the closing date (2300) and per ended Mandat period not yet invoiced (1300); a person creates and posts them.',
      'de-CH': 'off (Standard): Es wird nichts vorgeschlagen. propose: Am Jahresende wird je Serienrechnung, die über den Abschlusstag hinaus im Voraus verrechnet ist, eine Abgrenzung auf 2300 vorgeschlagen, und je abgelaufene, noch nicht verrechnete Mandatsperiode eine auf 1300; du legst sie an und buchst sie.',
    },
  },
  // --- A11, the invoice (D232, slice S3a) ---------------------------------------------------------
  // US-A11.15: the account a line without an item books, the last fallback of the line-account chain.
  // It replaces the constant `3200` in `invoice.ts`, `timeBilling.ts` and `draws.ts`. The default IS that
  // constant, so nothing moves under a running book and no U3 row is written (U1). Money path: owned by
  // `manage_settings`, drafted under `post`, human only. The value must name an active class-3 account
  // (`invalid_account`, checked in `settings.ts`).
  {
    key: 'invoices.default_revenue_account',
    schema: { type: 'string', maxLength: 10 },
    default: '3200',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'A11', label: { en: 'Invoices', 'de-CH': 'Rechnungen' } },
    label: { en: 'Revenue account for lines without an item', 'de-CH': 'Ertragskonto für Positionen ohne Artikel' },
    description: {
      en: 'The account number an invoice line without an item books its revenue to, and whose default VAT code time billing and retainer invoices use. 3200 by default.',
      'de-CH': 'Die Kontonummer, auf die eine Rechnungsposition ohne Artikel ihren Ertrag bucht und deren Standard-MWST-Code Zeit- und Pauschalrechnungen verwenden. Standard: 3200.',
    },
  },
  // US-A10.14: a service period across a change of the line's own VAT rate. `refuse` (default): the person
  // splits the line pro rata temporis (MWST-Info 19 Ziff. 2.4). `new_rate` (the whole line at the new rate,
  // Ziff. 2.1) is listed for S3b and refused by `settings_set` with `needs_s3b` until the credit note pins
  // the priced date; a stored `new_rate` reads as `refuse` (`lineGuards.ts`). Money path, human only.
  {
    key: 'invoices.period_across_rate_change',
    schema: { type: 'enum', values: ['refuse', 'new_rate'] },
    default: 'refuse',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    // Not in a configuration package while its only other value waits for S3b (`needs_s3b`): a package
    // could carry nothing but the default. S3b removes this line when it lifts the refusal.
    portable: 'book',
    area: { id: 'A11', label: { en: 'Invoices', 'de-CH': 'Rechnungen' } },
    label: { en: 'Service period across a VAT rate change', 'de-CH': 'Leistungszeitraum über eine Satzänderung' },
    description: {
      en: 'refuse (default): a line whose period crosses a change of its VAT rate is refused, so you split it at the change date. new_rate: the whole line at the new rate (not available yet).',
      'de-CH': 'refuse (Standard): Eine Position, deren Zeitraum eine Änderung ihres MWST-Satzes überschreitet, wird abgelehnt, damit du sie am Stichtag teilst. new_rate: die ganze Position zum neuen Satz (noch nicht verfügbar).',
    },
  },
  // --- A02, the journal: the Belegnummer ----------------------------------------------------------
  // D178 point 2 (owner, 21.10.2026): a Belegnummer on every posted entry, gap-free per series, assigned in
  // the posting transaction (`core/ledger/entryNumber.ts`, A02 §4b). `continue_migrated` is the decided
  // default (bexio's numbers carry on); the other options the decision named are values here. Every change
  // applies FORWARD only: a number already assigned never moves. Owned by `manage_settings` (book
  // configuration, the `set_fiscal_config` capability) and drafted under `post` on the dial, so a governed
  // seat never changes the numbering more cheaply than it could post.
  {
    key: 'ledger.belegnummer_mode',
    portable: 'book',
    schema: { type: 'enum', values: ['continue_migrated', 'from_start', 'per_fiscal_year', 'off'] },
    default: 'continue_migrated',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    area: { id: 'A02', label: { en: 'Journal', 'de-CH': 'Journal' } },
    label: { en: 'Voucher numbering', 'de-CH': 'Belegnummern' },
    description: {
      en: 'continue_migrated (default): a migrated entry keeps its old number when its reference carries one, either a plain integer or a bexio reference such as "Manuelle Buchung 4711 (8801)", which keeps 8801. Imports, and reversals that correct an import, stay without a number for now. The first booking that does not come from an import numbers them all in one run: old numbers stay, new entries follow after the highest. A later import keeps its old number only if that number is free, below the next number and claimed by no other voucher. Otherwise it gets the next number and keeps the old one as reference. from_start: one run from the start number. per_fiscal_year: one run per fiscal year, shown as 2026-0001. off: no numbers. When you switch numbering back on, entries without a number get one at once. Imports and their reversals under continue_migrated still wait for the first booking that does not come from an import. A change never renumbers an entry.',
      'de-CH': 'continue_migrated (Standard): Eine übernommene Buchung behält ihre alte Nummer, wenn ihre Referenz eine trägt, also eine reine Zahl oder eine bexio-Referenz wie "Manuelle Buchung 4711 (8801)", die 8801 behält. Importe und Stornos, die einen Import korrigieren, bleiben vorerst ohne Nummer. Erst die erste Buchung, die nicht aus einem Import stammt, nummeriert alle in einem Lauf: Alte Nummern bleiben, neue Buchungen folgen nach der höchsten. Ein späterer Import behält seine alte Nummer nur, wenn sie frei ist, unter der nächsten Nummer liegt und kein anderer Beleg sie beansprucht. Sonst erhält er die nächste Nummer und behält die alte als Referenz. from_start: ein Lauf ab der Startnummer. per_fiscal_year: ein Lauf pro Geschäftsjahr, angezeigt als 2026-0001. off: keine Nummern. Schaltest du die Nummerierung wieder ein, erhalten Buchungen ohne Nummer sofort eine. Importe und ihre Stornos unter continue_migrated warten aber weiter auf die erste Buchung, die nicht aus einem Import stammt. Eine Änderung nummeriert nie eine Buchung um.',
    },
  },
  // The first number of a series that has not started yet (a fresh book, a new fiscal year under
  // `per_fiscal_year`). A running series keeps its next number: no jump, no gap.
  {
    key: 'ledger.belegnummer_start',
    portable: 'book',
    schema: { type: 'integer', min: 1, max: 999999999 },
    default: 1,
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    area: { id: 'A02', label: { en: 'Journal', 'de-CH': 'Journal' } },
    label: { en: 'First voucher number', 'de-CH': 'Erste Belegnummer' },
    description: {
      en: 'The first number of a run that has not started yet: a new book, or a new fiscal year when numbering per fiscal year. A running series keeps its next number.',
      'de-CH': 'Die erste Nummer eines Laufs, der noch nicht begonnen hat: ein neues Buch oder ein neues Geschäftsjahr bei Nummern pro Geschäftsjahr. Ein laufender Lauf behält seine nächste Nummer.',
    },
  },
  // Text before every number assigned from now on (`B17`, `B2026-0001`). Stored in the number's display at
  // assignment, so changing it never rewrites a number already shown.
  {
    key: 'ledger.belegnummer_prefix',
    portable: 'book',
    schema: { type: 'string', maxLength: 12 },
    default: '',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    area: { id: 'A02', label: { en: 'Journal', 'de-CH': 'Journal' } },
    label: { en: 'Voucher number prefix', 'de-CH': 'Präfix der Belegnummer' },
    description: {
      en: 'Text placed before every number assigned from now on, for example B gives B17 or B2026-0001. Empty by default, or up to 12 characters from A-Z a-z 0-9 . _ / -, starting with a letter or digit and not ending in a digit. A prefix that could repeat an existing number is refused. Numbers already assigned keep their form.',
      'de-CH': 'Text vor jeder ab jetzt vergebenen Nummer, zum Beispiel ergibt B die Nummer B17 oder B2026-0001. Standardmässig leer, sonst bis zu 12 Zeichen aus A-Z a-z 0-9 . _ / -, beginnend mit einem Buchstaben oder einer Ziffer und nicht auf eine Ziffer endend. Ein Präfix, das eine bestehende Nummer wiederholen könnte, wird abgelehnt. Bereits vergebene Nummern behalten ihre Form.',
    },
  },
  // D178 point 2 follow-up (owner, 21.10.2026): one bexio voucher migrated as several TILL entries (all with
  // the same `(<Belegnummer>)` in their ref). `share` is the owner's default: every entry of the voucher reads
  // the voucher's number. The other options shown ship as values (D172): `suffix` (8802, 8802.2, 8802.3 in entry
  // order) and `first_keeps` (the first entry keeps 8802, the others take TILL's next numbers). Applies to the
  // backfill and to later imports; an assigned number stays unique per entry in every mode.
  {
    key: 'ledger.belegnummer_split_voucher',
    portable: 'book',
    schema: { type: 'enum', values: ['share', 'suffix', 'first_keeps'] },
    default: 'share',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    area: { id: 'A02', label: { en: 'Journal', 'de-CH': 'Journal' } },
    label: { en: 'One old voucher in several entries', 'de-CH': 'Ein alter Beleg in mehreren Buchungen' },
    description: {
      en: 'When one migrated voucher (bexio, e.g. "Bank Buchung 912 (8802)") became several entries: share (default) gives every entry the number 8802; suffix gives 8802, 8802.2, 8802.3 in entry order; first_keeps gives 8802 to the first entry and the next numbers to the others. Entries with identical content count as pieces too. The numbering plan flags them as a possible double import for you to check.',
      'de-CH': 'Wenn ein übernommener Beleg (bexio, z. B. "Bank Buchung 912 (8802)") zu mehreren Buchungen wurde: share (Standard) gibt jeder Buchung die Nummer 8802; suffix gibt 8802, 8802.2, 8802.3 in der Reihenfolge der Buchungen; first_keeps gibt 8802 der ersten Buchung und den übrigen die nächsten Nummern. Buchungen mit identischem Inhalt zählen ebenfalls als Teile. Der Nummerierungsplan markiert sie als möglichen Doppelimport, damit du sie prüfen kannst.',
    },
  },
  // --- G15, Pendenzen ---------------------------------------------------------------------------
  // D178 point 5 (owner, 21.10.2026): how Pendenzen approves several bank Vorschläge. `tick` (the default):
  // the person ticks rows (never pre-ticked, D152 rule 5) and approves the selection; `single`: one by
  // one, no boxes; `all_with_confirm`: one button for all, behind a confirmation naming the count and
  // the total. Every mode runs the existing `approve_drafted_action` once per row, so the human-only
  // (D161) and stale (D162) guards hold per item whatever this says, and only a decision on a bank line is
  // ever batched (critic N4 M1). Owned by `manage_agent_dial`, the right that approves: the agent seat is
  // denied it at step 0, so it can neither change nor even propose this setting. `post` is the dial family
  // a governed seat that held the right would draft under (it decides how bookings are approved).
  {
    key: 'attention.approval_batch_mode',
    schema: { type: 'enum', values: ['tick', 'single', 'all_with_confirm'] },
    default: 'tick',
    owningCapability: 'manage_agent_dial',
    dialCapability: 'post',
    area: { id: 'G15', label: { en: 'Pendenzen', 'de-CH': 'Pendenzen' } },
    label: { en: 'Approving several bank proposals', 'de-CH': 'Mehrere Bank-Vorschläge genehmigen' },
    description: {
      en: 'tick (default): you tick the proposals and approve the selection. single: one by one. all_with_confirm: one button for all, after a confirmation with the count and the total.',
      'de-CH': 'tick (Standard): Du wählst Vorschläge aus und genehmigst die Auswahl. single: einzeln. all_with_confirm: ein Knopf für alle, nach einer Bestätigung mit Anzahl und Summe.',
    },
  },
  // D208 (owner, 18.11.2026): the calm Vorschlag rows of Pendenzen and the Übersicht card. Presentation only:
  // none of the three changes what a click books. `row_hints`: `missing` (default) shows the one hint a row can
  // need, a missing Beleg on a line that claims Vorsteuer (the paperclip in the warn ink, which attaches);
  // `none` shows no hint. `undo_seconds`: how long the confirmation of an approval keeps Rückgängig (0: no
  // Rückgängig in the confirmation; the booking still follows the normal reversal rules). `keys`: the list's
  // keys (↑ ↓ move, Enter opens, F freigeben, R ablehnen) on or off.
  {
    key: 'attention.row_hints',
    schema: { type: 'enum', values: ['missing', 'none'] },
    default: 'missing',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'G15', label: { en: 'Pendenzen', 'de-CH': 'Pendenzen' } },
    label: { en: 'Hints on proposal rows', 'de-CH': 'Hinweise auf Vorschlagszeilen' },
    description: {
      en: 'missing (default): a row shows a glyph only when something is missing (a receipt for a line that claims input tax). none: no hints.',
      'de-CH': 'missing (Standard): Eine Zeile zeigt ein Zeichen nur, wenn etwas fehlt (der Beleg zu einer Zeile mit Vorsteuer). none: keine Hinweise.',
    },
  },
  {
    key: 'attention.undo_seconds',
    schema: { type: 'integer', min: 0, max: 60 },
    default: 10,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'G15', label: { en: 'Pendenzen', 'de-CH': 'Pendenzen' } },
    label: { en: 'Seconds to undo an approval', 'de-CH': 'Sekunden zum Rückgängigmachen einer Freigabe' },
    description: {
      en: 'How long the confirmation of an approval offers Undo (default 10). 0: no Undo in the confirmation.',
      'de-CH': 'Wie lange die Bestätigung einer Freigabe Rückgängig anbietet (Standard 10). 0: kein Rückgängig in der Bestätigung.',
    },
  },
  {
    key: 'attention.keys',
    schema: { type: 'boolean' },
    default: true,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'G15', label: { en: 'Pendenzen', 'de-CH': 'Pendenzen' } },
    label: { en: 'Keys in the list of proposals', 'de-CH': 'Tasten in der Vorschlagsliste' },
    description: {
      en: 'On (default): arrow up and down move, Enter opens, F approves, R rejects. Off: only the arrows move.',
      'de-CH': 'Ein (Standard): Pfeil hoch und runter wechseln die Zeile, Enter öffnet, F gibt frei, R lehnt ab. Aus: nur die Pfeile wechseln.',
    },
  },
  // D207 point 3 (owner, 16.11.2026, pick A): "Freigeben und künftig automatisch" on a bank booking Vorschlag
  // books the line and saves a Buchungsregel from that booking in ONE click (`never`, the default). `always`
  // keeps the confirm step the owner did not pick: the rule shows in the opened row first and a second click
  // saves it. Human-only: it sets how much a person's own click is checked, which an agent may not loosen.
  {
    key: 'attention.auto_rule_confirm',
    schema: { type: 'enum', values: ['never', 'always'] },
    default: 'never',
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'G15', label: { en: 'Pendenzen', 'de-CH': 'Pendenzen' } },
    label: { en: 'Confirm the rule of "approve and automate"', 'de-CH': 'Regel bei "Freigeben und künftig automatisch" bestätigen' },
    description: {
      en: 'never (default): one click books the bank line and saves the Buchungsregel. always: the rule shows first and a second click saves it.',
      'de-CH': 'never (Standard): Ein Klick bucht die Bankzeile und speichert die Buchungsregel. always: Die Regel erscheint zuerst, ein zweiter Klick speichert sie.',
    },
  },
  // D210 (owner, 18.11.2026): Aufgaben left the menu; the ones due soon arrive in Pendenzen' Erledigen
  // section. The window is a setting; 0 keeps them on the Aufgaben page only.
  {
    key: 'attention.tasks_due_days',
    schema: { type: 'integer', min: 0, max: 90, unit: 'days' },
    default: 14,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'G15', label: { en: 'Pendenzen', 'de-CH': 'Pendenzen' } },
    label: { en: 'Due tasks in Pendenzen', 'de-CH': 'Fällige Aufgaben in Pendenzen' },
    description: {
      en: 'How many days ahead Pendenzen lists open tasks as due, overdue ones included. 0 lists no task in Pendenzen.',
      'de-CH': 'Wie viele Tage im Voraus Pendenzen offene Aufgaben als fällig zeigt, überfällige eingeschlossen. 0 zeigt keine Aufgabe in Pendenzen.',
    },
  },
  // --- A26, the agent's decisions on Vorschläge (D196) ---------------------------------------------
  // D196 (founder, 12.11.2026): an EXPLICIT, owner-only, revocable grant that lets the governed agent seat
  // decide Vorschläge itself. `off` (the default): only a person approves or rejects, exactly as before.
  // `reject`: the agent may reject (`reject_drafted_action`, `reject_drafted_actions`). `decide`: the agent may reject AND approve
  // (`approve_drafted_action`, `approve_drafted_actions`). Owned by `manage_agent_dial` (the right that
  // decides) and HUMAN-ONLY, so the agent can neither switch it nor propose switching it. The grant is in
  // force only while the person who set it still holds `manage_agent_dial` (`core/agent/decisionGrant.ts`):
  // a demoted grantor's grant fails closed. Every decision taken under it names the grant on the row's
  // history and in the trace. `customize` is the dial family a change of this setting would draft under.
  {
    key: 'agent.decide_proposals',
    schema: { type: 'enum', values: ['off', 'reject', 'decide'] },
    default: 'off',
    owningCapability: 'manage_agent_dial',
    dialCapability: 'customize',
    humanOnly: true,
    area: { id: 'A26', label: { en: 'Agent', 'de-CH': 'Agent' } },
    label: { en: 'Agent decides proposals', 'de-CH': 'Agent entscheidet Vorschläge' },
    description: {
      en: 'off (default): only a person approves or rejects proposals. reject: the agent may reject proposals itself. decide: the agent may also approve the kinds chosen under "What the agent approves" (by default bank-line decisions and booking rules); everything else waits for you. TILL\'s own offers always wait for you. Every decision the agent takes shows your grant. Only a person can change this; switch it back to off at any time.',
      'de-CH': 'off (Standard): Nur eine Person genehmigt oder verwirft Vorschläge. reject: Der Agent darf Vorschläge selbst verwerfen. decide: Der Agent darf zusätzlich die Arten genehmigen, die unter "Was der Agent genehmigt" gewählt sind (Standard: Entscheide zu Bankzeilen und Buchungsregeln); alles andere wartet auf dich. Die Angebote von TILL warten immer auf dich. Jede Entscheidung des Agenten zeigt deine Freigabe. Nur eine Person kann das ändern; stell es jederzeit auf off zurück.',
    },
  },
  // D213 R3 (owner, 20.11.2026: settlement in the D196 grant): WHICH KINDS of Vorschlag the grant above approves
  // under `decide`. A comma-separated list of grant families (`core/agent/grantFamilies.ts`), default `bank`
  // (exactly D196's reach: bank-line decisions and booking rules). `settlement` adds the settlement decisions: a
  // pull or an import of a period the agent reviewed (only with the review's digest), and the
  // include-or-ignore answer of the Umsatz review. `none`: the grant approves nothing (rejecting is unaffected).
  // Owned by `manage_agent_dial` and HUMAN-ONLY like the grant; read fail closed (`grantFamiliesInForce` in
  // `core/agent/decisionGrant.ts`): a family beyond the default counts only while its setter still holds the right.
  {
    key: 'agent.decide_proposals_families',
    schema: { type: 'string', maxLength: GRANT_FAMILIES_MAX_LENGTH },
    default: GRANT_FAMILIES_DEFAULT_VALUE,
    owningCapability: 'manage_agent_dial',
    dialCapability: 'customize',
    humanOnly: true,
    area: { id: 'A26', label: { en: 'Agent', 'de-CH': 'Agent' } },
    label: { en: 'What the agent approves', 'de-CH': 'Was der Agent genehmigt' },
    description: {
      en: 'Which proposals the agent approves itself when it may decide them (decide above). bank (default): bank-line decisions and booking rules. settlement: also booking a settlement period it reviewed (exactly what the review showed), and including or ignoring one settlement event. A booking template always waits for your click. A comma-separated list, or none. Everything else waits for you. Only a person can change this.',
      'de-CH': 'Welche Vorschläge der Agent selbst genehmigt, wenn er sie entscheiden darf (decide oben). bank (Standard): Entscheide zu Bankzeilen und Buchungsregeln. settlement: zusätzlich das Buchen einer Abrechnungsperiode, die er geprüft hat (genau so, wie die Prüfung sie zeigte), und das Einbeziehen oder Ignorieren eines Abrechnungsereignisses. Eine Buchungsvorlage wartet immer auf deinen Klick. Eine Liste mit Komma, oder none. Alles andere wartet auf dich. Nur eine Person kann das ändern.',
    },
  },
  // D213 P4a (the owner, 21.11.2026: "On: agent books its files", chosen with the risk in front of them): whether
  // the grant above may approve an agent's `import_settlement`, whose document the AGENT supplied. `on` (the
  // default): the import rides the grant like the pull, with its review digest; the drafted row keeps who supplied
  // the file and its digest, and its history `decided_under_grant`, so a fake file is traced and reversed. `off`:
  // such an import waits for a person's click (`agent_supplied_file`). A feed pull (TILL fetches the document itself)
  // rides the grant either way. Human-only and owned by `manage_agent_dial`; read fail closed (`grantImportsAgentFiles`).
  {
    key: 'agent.grant_imports_agent_files',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'on',
    owningCapability: 'manage_agent_dial',
    dialCapability: 'customize',
    humanOnly: true,
    area: { id: 'A26', label: { en: 'Agent', 'de-CH': 'Agent' } },
    label: { en: 'Agent books settlement files it brings', 'de-CH': 'Agent bucht Abrechnungsdateien, die er bringt' },
    description: {
      en: 'on (default): a settlement file the agent brings books on its own approval, exactly as its review showed. Risk: a fake or tampered file books with no person looking. off: it waits for your click. Only a person can change this.',
      'de-CH': 'on (Standard): Eine Abrechnungsdatei, die der Agent bringt, bucht auf seine eigene Genehmigung, genau so, wie ihre Prüfung sie zeigte. Risiko: Eine gefälschte oder veränderte Datei bucht, ohne dass eine Person hinschaut. off: Sie wartet auf deinen Klick. Nur eine Person kann das ändern.',
    },
  },
  // D213 R3: whether the agent may run the Umsatz review against a saved settlement FEED (`settlement_review`
  // without a file). TILL fetches the feed with the stored token or reference itself, exactly as the pull does (the
  // address binding and the reference rules included); the agent sees the review and its `reviewSha256`, never the
  // token, a reference's value or the feed's answer beyond the review. `on` (the default): it may, so it can hand the
  // digest to the pull it drafts. `off`: only a person reviews the feed; the agent reviews a file it is given.
  // Owned by `manage_agent_dial` and human-only, like every setting that widens what the agent may do.
  {
    key: 'agent.review_settlement_feed',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'on',
    owningCapability: 'manage_agent_dial',
    dialCapability: 'customize',
    humanOnly: true,
    area: { id: 'A26', label: { en: 'Agent', 'de-CH': 'Agent' } },
    label: { en: 'Agent reviews the settlement feed', 'de-CH': 'Agent prüft den Abrechnungs-Feed' },
    description: {
      en: 'on (default): the agent may review a period of a saved settlement feed. TILL fetches it with the stored token; the agent sees the review, never the token. off: only you review the feed; the agent reviews a file it is given. Only a person can change this.',
      'de-CH': 'on (Standard): Der Agent darf eine Periode eines gespeicherten Abrechnungs-Feeds prüfen. TILL holt sie mit dem gespeicherten Token ab; der Agent sieht die Prüfung, nie den Token. off: Nur du prüfst den Feed; der Agent prüft eine Datei, die er bekommt. Nur eine Person kann das ändern.',
    },
  },
  // D209 (owner, 18.11.2026: "If I tell you it's approved, then you must have the ability to actually do this"):
  // APPROVAL ON THE OWNER'S WORD. `off` (the default): the agent's approval needs the standing grant above or a
  // person's click. `on`: when the owner approves named Vorschläge in their own message to the agent, the agent
  // may approve exactly those, every kind (owner's pick "every one"), passing the owner's words verbatim and
  // when they were said (`ownerWord`); each runs as drafted, as the agent, and the words land on the row's
  // history and the A03 chain. A protected setting and the dial stay a person's click. TILL cannot read the
  // chat, so THIS setting is the trust root: owned by `manage_agent_dial`, HUMAN-ONLY (the agent can neither
  // switch it nor propose switching it to effect), in force only while its grantor still holds
  // `manage_agent_dial` (`core/agent/decisionGrant.ts`).
  // D264: personal API tokens. How long a token minted in this workspace may live at most; a mint asks
  // for 1 to this many days (90 when it names none). Human-only: a longer-lived credential is a
  // person's call, never an agent's.
  {
    key: 'access.api_token_max_days',
    schema: { type: 'integer', min: 1, max: 3650, unit: 'days' },
    default: 365,
    owningCapability: 'manage_members',
    dialCapability: 'customize',
    humanOnly: true,
    area: { id: 'A24', label: { en: 'Access', 'de-CH': 'Zugriff' } },
    label: { en: 'Longest API token lifetime', 'de-CH': 'Längste Laufzeit eines API-Tokens' },
    description: {
      en: 'How many days a personal API token may live at most. Each token is minted for 1 to this many days (90 by default) and stops working when it expires. Only a person can change this.',
      'de-CH': 'Wie viele Tage ein persönliches API-Token höchstens gilt. Jedes Token gilt 1 bis so viele Tage (Standard 90) und funktioniert danach nicht mehr. Nur eine Person kann das ändern.',
    },
  },
  // D264 (critic m3): minting at all, and the lifetime a mint gets when it names none.
  {
    key: 'access.api_tokens',
    schema: { type: 'boolean' },
    default: true,
    owningCapability: 'manage_members',
    dialCapability: 'customize',
    humanOnly: true,
    area: { id: 'A24', label: { en: 'Access', 'de-CH': 'Zugriff' } },
    label: { en: 'Personal API tokens', 'de-CH': 'Persönliche API-Tokens' },
    description: {
      en: 'Whether members may mint personal API tokens for an agent or an MCP client. Off refuses new tokens; tokens already minted keep working until they are revoked or expire.',
      'de-CH': 'Ob Mitglieder persönliche API-Tokens für einen Agenten oder einen MCP-Client erstellen dürfen. Aus verhindert neue Tokens; bestehende gelten weiter, bis sie widerrufen werden oder ablaufen.',
    },
  },
  {
    key: 'access.api_token_default_days',
    schema: { type: 'integer', min: 1, max: 3650, unit: 'days' },
    default: 90,
    owningCapability: 'manage_members',
    dialCapability: 'customize',
    humanOnly: true,
    area: { id: 'A24', label: { en: 'Access', 'de-CH': 'Zugriff' } },
    label: { en: 'Default API token lifetime', 'de-CH': 'Übliche Laufzeit eines API-Tokens' },
    description: {
      en: 'How many days a new personal API token lives when its maker picks no lifetime. Never more than the longest lifetime.',
      'de-CH': 'Wie viele Tage ein neues API-Token gilt, wenn bei der Erstellung keine Laufzeit gewählt wird. Nie mehr als die längste Laufzeit.',
    },
  },
  {
    key: 'agent.approve_on_owner_word',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_agent_dial',
    dialCapability: 'customize',
    humanOnly: true,
    area: { id: 'A26', label: { en: 'Agent', 'de-CH': 'Agent' } },
    label: { en: 'Agent approves on your word', 'de-CH': 'Agent genehmigt auf dein Wort' },
    description: {
      en: 'off (default): a Vorschlag waits for your click, or for the grant above. on: when you tell the agent in your own message that named Vorschläge are approved, it approves exactly those and runs them as drafted, of every kind. Your words are kept verbatim on each Vorschlag and in the Verlauf. Protected settings and "automate from now on" always wait for your click. Only a person can change this.',
      'de-CH': 'off (Standard): Ein Vorschlag wartet auf deinen Klick oder auf die Freigabe oben. on: Sagst du dem Agenten in deiner eigenen Nachricht, dass genannte Vorschläge genehmigt sind, genehmigt er genau diese und führt sie so aus, wie sie entworfen sind, jede Art. Deine Worte bleiben wörtlich bei jedem Vorschlag und im Verlauf. Geschützte Einstellungen und "künftig automatisch" warten immer auf deinen Klick. Nur eine Person kann das ändern.',
    },
  },
  // D213 (R5 of the MCP-first audit): whether the agent may arrange a person's screen. `on` (the default): with
  // `prefs_set { forPerson }` the agent sets that person's look-and-arrangement preferences (where the bank
  // details sit, column widths, the theme: only `AGENT_MAY_SET_PREFS`), never what decides whether something
  // waiting is shown, nor the payment confirmation. A person-scope preference needs it on in every workspace of
  // that person. `off`:
  // only the person sets them. Nothing in the books moves either way. Human-only and owned by
  // `manage_agent_dial`, like every setting that widens what the agent may do.
  {
    key: 'agent.may_set_person_prefs',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'on',
    owningCapability: 'manage_agent_dial',
    dialCapability: 'customize',
    humanOnly: true,
    area: { id: 'A26', label: { en: 'Agent', 'de-CH': 'Agent' } },
    label: { en: 'Agent arranges your screen', 'de-CH': 'Agent richtet deine Ansicht ein' },
    description: {
      en: 'on (default): the agent may set your look and arrangement for you, such as the theme or where the bank details sit. What is shown as waiting, and the confirmation before a payment posts, stay yours. off: only you set them. Only a person can change this.',
      'de-CH': 'on (Standard): Der Agent darf Darstellung und Anordnung für dich einstellen, etwa das Farbschema oder wo die Bankdetails stehen. Was als offen angezeigt wird und die Bestätigung vor dem Buchen einer Zahlung bleiben deine. off: Nur du stellst sie ein. Nur eine Person kann das ändern.',
    },
  },
  // D257 item 5 (owner, 30.11.2026): which tools the Studio's HTTP door LISTS to an agent. `essentials` (the
  // default): the everyday tools `till mcp` lists (`ESSENTIALS_TOOLS`, about fifty), so a client with a tool cap
  // (Cursor reports about 40) still connects; every other verb stays reachable through `get_api_catalog` and
  // `call_tool`, under the same dial, permissions and trace. `full`: every verb is listed. A list changes what an
  // agent SEES, never what may run. The MCP handshake names no workspace, so the door lists `full` while any
  // active (not archived) workspace of the book holds `full` (`httpToolProfile`, `src/api/mcp.ts`). The Studio's own session is not
  // governed by it. Human-only and owned by `manage_agent_dial`, like every agent rule.
  {
    key: 'agent.http_tools',
    schema: { type: 'enum', values: ['essentials', 'full'] },
    default: 'essentials',
    owningCapability: 'manage_agent_dial',
    dialCapability: 'customize',
    humanOnly: true,
    area: { id: 'A26', label: { en: 'Agent', 'de-CH': 'Agent' } },
    label: { en: 'Tools an agent sees over HTTP', 'de-CH': 'Werkzeuge, die ein Agent über HTTP sieht' },
    description: {
      en: 'essentials (default): an agent connected to the Studio sees the everyday tools, about fifty, and reaches every other one through the catalog. full: it sees every tool, which some agent programs cannot load. Set in one workspace, full applies to every agent of this book, because a connection names no workspace. What an agent may do is the same either way. Only a person can change this.',
      'de-CH': 'essentials (Standard): Ein Agent, der mit dem Studio verbunden ist, sieht die Werkzeuge für jeden Tag, rund fünfzig, und erreicht jedes andere über den Katalog. full: Er sieht jedes Werkzeug, was manche Agenten-Programme nicht laden können. In einem Arbeitsbereich gesetzt, gilt full für jeden Agenten dieses Buchs, weil eine Verbindung keinen Arbeitsbereich nennt. Was ein Agent darf, ist in beiden Fällen gleich. Nur eine Person kann das ändern.',
    },
  },
  // D213 (R12 of the MCP-first audit): an agent seat passes an idempotencyKey on every write that takes one, so a
  // retry after a lost answer never creates a second invoice. Off returns to the optional key, for an MCP
  // client that cannot mint one. Human-only and owned by `manage_agent_dial`, like every agent rule.
  {
    key: 'agent.require_idempotency_key',
    // G23: off removes the agent's double-post guard, so a moved default would change what can post twice.
    moneyPath: true,
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'on',
    owningCapability: 'manage_agent_dial',
    dialCapability: 'customize',
    humanOnly: true,
    area: { id: 'A26', label: { en: 'Agent', 'de-CH': 'Agent' } },
    label: { en: 'Agent names every repeatable write', 'de-CH': 'Agent kennzeichnet jede wiederholbare Änderung' },
    description: {
      en: 'on (default): the agent passes its own key on every write that takes one, so sending a call twice never creates a second invoice, payment or record. off: the key stays optional for the agent, for a client that cannot make one. Only a person can change this.',
      'de-CH': 'on (Standard): Der Agent gibt bei jeder Änderung, die einen Schlüssel kennt, seinen eigenen mit, damit ein doppelt gesendeter Aufruf nie eine zweite Rechnung, Zahlung oder einen zweiten Eintrag anlegt. off: Der Schlüssel bleibt für den Agenten freiwillig, für ein Programm, das keinen erzeugen kann. Nur eine Person kann das ändern.',
    },
  },
  // D213 (R13 of the MCP-first audit): a commit that has a preview (record_payment after preview_payment, the
  // opening import, the bank import, the disposal, the MWST-Saldierung, ...) takes the preview's digest and
  // refuses preview_stale when it would now do something else. On, the agent must pass that digest, so it never
  // commits what the person was not shown. Off (default): the digest stays optional. A person is never affected.
  // Human-only and owned by `manage_agent_dial`, like every agent rule (`src/api/preview-digest.ts`).
  {
    key: 'agent.require_preview_digest',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_agent_dial',
    dialCapability: 'customize',
    humanOnly: true,
    area: { id: 'A26', label: { en: 'Agent', 'de-CH': 'Agent' } },
    label: { en: 'Agent books only what it previewed', 'de-CH': 'Agent bucht nur, was er in der Vorschau zeigte' },
    description: {
      en: 'off (default): the agent may pass the preview it showed you when it books, and a changed book then stops the booking. on: the agent must pass it on every booking or send that has a preview (a payment, an opening balance, an import, a disposal, an invoice or reminder send and a few more), so none of these runs on anything you were not shown. A manual entry carries its own lines and has no preview. Your own bookings are never affected. Only a person can change this.',
      'de-CH': 'off (Standard): Der Agent darf beim Buchen die Vorschau mitgeben, die er dir gezeigt hat, und ein inzwischen geändertes Buch stoppt die Buchung dann. on: Der Agent muss sie bei jeder Buchung und jedem Versand mit Vorschau mitgeben (Zahlung, Eröffnungssaldo, Import, Abgang, Rechnungs- oder Mahnversand und einige mehr), damit keiner davon auf etwas läuft, das du nicht gesehen hast. Eine manuelle Buchung trägt ihre Zeilen selbst und hat keine Vorschau. Deine eigenen Buchungen sind nie betroffen. Nur eine Person kann das ändern.',
    },
  },
  // D209 (critic r2 L1, D172): how long before a Vorschlag was drafted the owner's words may have been written
  // ("approved, do it" said just before the agent drafts it). 0 means only words written after the draft count.
  // Human-only and owned by `manage_agent_dial`, like the setting it qualifies.
  {
    key: 'agent.owner_word_before_draft_minutes',
    // G23: a longer window lets the owner's word approve older drafts without a click.
    moneyPath: true,
    schema: { type: 'integer', min: 0, max: 1440 },
    default: 60,
    owningCapability: 'manage_agent_dial',
    dialCapability: 'customize',
    humanOnly: true,
    area: { id: 'A26', label: { en: 'Agent', 'de-CH': 'Agent' } },
    label: { en: 'Approval in chat: words before the proposal', 'de-CH': 'Freigabe im Chat: Worte vor dem Vorschlag' },
    description: {
      en: 'How many minutes before the agent drafted a proposal your approving words may have been written (default 60). 0: only words written after the proposal count. Only a person can change this.',
      'de-CH': 'Wie viele Minuten vor dem Entwurf eines Vorschlags deine Freigabe geschrieben sein darf (Standard 60). 0: Nur Worte nach dem Vorschlag zählen. Nur eine Person kann das ändern.',
    },
  },
  // D209 amendment (owner, 18.11.2026, after a security review: TILL cannot verify a quote the agent supplies):
  // the dial families the owner's word never approves; they always wait for a person's click. A comma-separated
  // list of dial families, default filing the VAT return, plugins and sharing with someone outside (D172: a
  // person may shrink or grow it). Human-only and owned by `manage_agent_dial`, like the setting it limits; read
  // fail closed (`ownerWordExcludedFamilies` in `core/agent/decisionGrant.ts`).
  {
    key: 'agent.owner_word_excluded',
    schema: { type: 'string', maxLength: OWNER_WORD_EXCLUDED_MAX_LENGTH },
    default: OWNER_WORD_EXCLUDED_DEFAULT,
    owningCapability: 'manage_agent_dial',
    dialCapability: 'customize',
    humanOnly: true,
    area: { id: 'A26', label: { en: 'Agent', 'de-CH': 'Agent' } },
    label: { en: 'Always your click, even on your word', 'de-CH': 'Immer dein Klick, auch auf dein Wort' },
    description: {
      en: 'The kinds of proposal the agent never approves on your word; they wait for your click in the Studio. A comma-separated list of dial families, or none. Default: filing VAT, plugins and sharing with someone outside. Only a person can change this.',
      'de-CH': 'Die Arten von Vorschlägen, die der Agent nie auf dein Wort genehmigt; sie warten auf deinen Klick im Studio. Eine Liste von Freigabe-Familien mit Komma, oder none. Standard: MWST einreichen, Plugins und Freigeben an Aussenstehende. Nur eine Person kann das ändern.',
    },
  },
  // D196 item 8 (owner, 12.11.2026): the agent's one-call Ignorieren under the grant. With `one_call` (the
  // default) an agent seat's `ignore_bank_line` that drafts (the `post` dial at ask) is approved under a live
  // `agent.decide_proposals = decide` grant in the same call, through the existing approval
  // (`src/api/agent-gate.ts`): nothing the two-call path cannot do. `two_calls` keeps the draft and the agent
  // approves it with a second call (or a person does). Without a `decide` grant it changes nothing. Owned by
  // `manage_agent_dial` and human-only, like the grant itself.
  {
    key: 'agent.ignore_under_grant',
    schema: { type: 'enum', values: ['one_call', 'two_calls'] },
    default: 'one_call',
    owningCapability: 'manage_agent_dial',
    dialCapability: 'customize',
    humanOnly: true,
    area: { id: 'A26', label: { en: 'Agent', 'de-CH': 'Agent' } },
    label: { en: 'Agent ignores bank lines in one step', 'de-CH': 'Agent ignoriert Bankzeilen in einem Schritt' },
    description: {
      en: 'one_call (default): when the agent may decide proposals (decide), its Ignorieren of a bank line is decided in the same step and shows your grant. two_calls: it stays a proposal until the agent or a person approves it. Without the decide grant nothing changes. Only a person can change this.',
      'de-CH': 'one_call (Standard): Darf der Agent Vorschläge entscheiden (decide), ist sein Ignorieren einer Bankzeile im selben Schritt entschieden und zeigt deine Freigabe. two_calls: Es bleibt ein Vorschlag, bis der Agent oder eine Person ihn genehmigt. Ohne die Freigabe decide ändert sich nichts. Nur eine Person kann das ändern.',
    },
  },
  // D196 item 9 (owner, 13.11.2026, with the batch reject `reject_drafted_actions`): whether the agent must say
  // WHY when it rejects a Vorschlag under the owner's grant. `optional` (the default since D204, 16.11.2026:
  // no mandatory reason anywhere, A03 §11): it may leave it out. `required`: a rejection the agent takes
  // under `agent.decide_proposals` without a reason refuses `reason_required`, for a team that wants the
  // reason on every row the agent closed (D172 keeps the choice). A person's
  // rejection never needs one. Checked in `rejectDraftedAction`, so the single verb and the batch agree.
  // Owned by `manage_agent_dial` and human-only, like the grant itself.
  {
    key: 'agent.reject_reason',
    schema: { type: 'enum', values: ['required', 'optional'] },
    default: 'optional',
    owningCapability: 'manage_agent_dial',
    dialCapability: 'customize',
    humanOnly: true,
    area: { id: 'A26', label: { en: 'Agent', 'de-CH': 'Agent' } },
    label: { en: 'Agent says why it rejects', 'de-CH': 'Agent begründet Ablehnungen' },
    description: {
      en: 'optional (default): when the agent rejects proposals under your grant, it may leave the reason out; who rejected and when are always kept. required: it must say why, and you see the reason on every proposal it rejected. Your own rejections never need one. Only a person can change this.',
      'de-CH': 'optional (Standard): Lehnt der Agent mit deiner Freigabe Vorschläge ab, darf er den Grund weglassen; wer wann abgelehnt hat, bleibt immer festgehalten. required: Er muss sagen, warum, und du siehst den Grund bei jedem Vorschlag, den er abgelehnt hat. Deine eigenen Ablehnungen brauchen nie einen Grund. Nur eine Person kann das ändern.',
    },
  },
  // D202 point 4 (owner, 15.11.2026, pick A): the areas of the Einstellungen in which the agent may change a
  // setting when the person tells it to, without a Vorschlag. A comma-separated list of area ids
  // (`./areas.ts`), empty by default (no area). It never covers a human-only setting (those are always a
  // person-only Vorschlag, D202 point 5). Owned by `manage_agent_dial` (the right that decides what the agent
  // may do) and HUMAN-ONLY: the agent can propose it, never apply it. In force only while the person who set
  // it still holds `manage_agent_dial` (`./agentAccess.ts`), like the D196 grant.
  {
    key: 'agent.settings_sections',
    schema: { type: 'string', maxLength: SETTINGS_SECTIONS_MAX_LENGTH },
    default: '',
    owningCapability: 'manage_agent_dial',
    dialCapability: 'customize',
    humanOnly: true,
    area: { id: 'A26', label: { en: 'Agent', 'de-CH': 'Agent' } },
    label: { en: 'Areas the agent may change', 'de-CH': 'Bereiche, die der Agent ändern darf' },
    description: {
      en: 'In these areas of the settings the agent changes a setting when you tell it to, without a proposal. Protected settings stay a proposal for you. None by default.',
      'de-CH': 'In diesen Bereichen der Einstellungen ändert der Agent eine Einstellung, wenn du es ihm sagst, ohne Vorschlag. Geschützte Einstellungen bleiben ein Vorschlag an dich. Standardmässig keiner.',
    },
  },
  // D202 point 5: how many person-only settings Vorschläge (a protected setting the agent proposes) may wait
  // at once. 3 is the decided rule. Human-only, owned by `manage_agent_dial`, like the permission above.
  {
    key: 'agent.settings_proposals_open_max',
    schema: { type: 'integer', min: 1, max: 10, unit: 'items' },
    default: 3,
    owningCapability: 'manage_agent_dial',
    dialCapability: 'customize',
    humanOnly: true,
    area: { id: 'A26', label: { en: 'Agent', 'de-CH': 'Agent' } },
    label: { en: 'Open setting proposals by the agent', 'de-CH': 'Offene Einstellungs-Vorschläge des Agenten' },
    description: {
      en: 'How many proposals to change a protected setting the agent may leave waiting for you at once.',
      'de-CH': 'Wie viele Vorschläge zu geschützten Einstellungen der Agent dir gleichzeitig offen lassen darf.',
    },
  },
  // D202 critic L1 (D172): whether an area opened to the agent (`agent.settings_sections`) still sends two
  // kinds of setting to a person: one whose dial family carries D103's strong default (`vat-file`,
  // `plugin-install`: what files with the ESTV or brings in third-party code), and any setting of the
  // Agent und Automatik area (what the agent may do and how its calls are judged). `true` (the default):
  // those stay a one-click Vorschlag even in an opened area. `false`: an opened area applies them at once.
  // Human-only and owned by `manage_agent_dial`, like the permission it narrows.
  {
    key: 'agent.settings_area_respects_strong_default',
    schema: { type: 'boolean' },
    default: true,
    owningCapability: 'manage_agent_dial',
    dialCapability: 'customize',
    humanOnly: true,
    area: { id: 'A26', label: { en: 'Agent', 'de-CH': 'Agent' } },
    label: { en: 'Opened areas keep asking for sensitive settings', 'de-CH': 'Offene Bereiche fragen bei heiklen Einstellungen nach' },
    description: {
      en: 'On (default): even in an area the agent may change, a setting that files with the tax office, installs code, or decides what the agent may do stays a proposal for you. Off: the opened area applies those at once too.',
      'de-CH': 'Ein (Standard): Auch in einem Bereich, den der Agent ändern darf, bleibt eine Einstellung zur MWST-Abrechnung, zu Erweiterungen oder dazu, was der Agent darf, ein Vorschlag an dich. Aus: Der offene Bereich ändert auch diese sofort.',
    },
  },
  // --- N02, Belege aus dem Chat (D183) --------------------------------------------------------------
  // The folders an agent may hand TILL a file from by path (`sourcePath`). HUMAN-ONLY: an agent can never
  // widen its own read roots, not even by proposing it. Owned by `manage_settings` (the owner), because
  // the value decides what on this computer TILL may read. `;` separates folders; a leading `~/` is the
  // home folder. A folder that does not exist is skipped.
  {
    key: 'files.source_roots',
    portable: 'computer',
    schema: { type: 'string', maxLength: 2000 },
    default: '~/.claude/uploads;~/TILL/Belegeingang',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    humanOnly: true,
    area: { id: 'N02', label: { en: 'Receipts', 'de-CH': 'Belege' } },
    label: { en: 'Folders an agent may attach files from', 'de-CH': 'Ordner, aus denen ein Agent Dateien anhängen darf' },
    description: {
      en: 'Folders, separated by ;, from which an agent may hand TILL a receipt by its path (PDF and images only). ~/ is your home folder. Only a person can change this.',
      'de-CH': 'Ordner, getrennt durch ;, aus denen ein Agent TILL einen Beleg über seinen Pfad übergeben darf (nur PDF und Bilder). ~/ ist dein Benutzerordner. Nur eine Person kann das ändern.',
    },
  },
  // D183 / R1 (receiptGuard.ts): one receipt evidences at most one live booking. `confirm` (default): a
  // person confirms a second booking with a reason, an agent's call becomes a Vorschlag; `allow` skips the
  // rule; `refuse` refuses every second booking, a confirmation included.
  {
    key: 'files.duplicate_beleg',
    moneyPath: true,
    schema: { type: 'enum', values: ['confirm', 'allow', 'refuse'] },
    default: 'confirm',
    owningCapability: 'manage_files',
    dialCapability: 'customize',
    // Critic: `allow` switches the receipt guard off, so only a person sets it (an agent at customize=auto
    // would otherwise lift the rule it runs under).
    humanOnly: true,
    area: { id: 'N02', label: { en: 'Receipts', 'de-CH': 'Belege' } },
    label: { en: 'A receipt that is already booked', 'de-CH': 'Ein Beleg, der schon gebucht ist' },
    description: {
      en: 'confirm (default): booking a receipt a second time needs a person to confirm it with a reason; an agent can only propose it. allow: a receipt may evidence several bookings. refuse: a second booking is always refused and names the record that holds the receipt. Only a person can change this.',
      'de-CH': 'confirm (Standard): Wer einen Beleg ein zweites Mal bucht, bestätigt das mit einer Begründung; ein Agent kann es nur vorschlagen. allow: Ein Beleg darf mehrere Buchungen belegen. refuse: Eine zweite Buchung wird immer abgelehnt und nennt den Eintrag, der den Beleg schon hat. Nur eine Person kann das ändern.',
    },
  },
  // Critic F1 (D183): a booking whose attach resolves to a receipt still waiting in Belege ohne Buchung
  // links its own filing row over the same bytes; `close` (default) then closes that capture as booked,
  // so it leaves the queue and can never be committed into a second booking; `keep` leaves it waiting.
  {
    key: 'files.capture_on_attach',
    moneyPath: true,
    schema: { type: 'enum', values: ['close', 'keep'] },
    default: 'close',
    owningCapability: 'manage_files',
    dialCapability: 'customize',
    area: { id: 'N02', label: { en: 'Receipts', 'de-CH': 'Belege' } },
    label: { en: 'A receipt waiting in Belege ohne Buchung is booked', 'de-CH': 'Ein Beleg aus Belege ohne Buchung wird gebucht' },
    description: {
      en: 'close (default): the waiting capture is closed as booked by that entry, so it cannot be booked a second time. keep: it stays in the queue.',
      'de-CH': 'close (Standard): Der wartende Beleg wird als gebucht abgeschlossen, damit er nicht ein zweites Mal gebucht wird. keep: Er bleibt in der Liste.',
    },
  },
  // How long a one-time drop link (`files_drop_link`) stays open.
  {
    key: 'files.drop_link_hours',
    schema: { type: 'integer', min: 1, max: 168 },
    default: 24,
    owningCapability: 'manage_files',
    dialCapability: 'customize',
    area: { id: 'N02', label: { en: 'Receipts', 'de-CH': 'Belege' } },
    label: { en: 'Drop link validity (hours)', 'de-CH': 'Gültigkeit eines Ablage-Links (Stunden)' },
    description: {
      en: 'How many hours a one-time link for dropping a receipt onto a booking stays valid. 24 by default.',
      'de-CH': 'Wie viele Stunden ein einmaliger Link zum Ablegen eines Belegs auf einer Buchung gültig bleibt. Standard 24.',
    },
  },
  // Critic F3/F7 (D183): how long a used or expired drop link row is kept before the scheduler prunes it.
  {
    key: 'files.drop_link_keep_days',
    schema: { type: 'integer', min: 1, max: 3650, unit: 'days' },
    default: 30,
    owningCapability: 'manage_files',
    dialCapability: 'customize',
    area: { id: 'N02', label: { en: 'Receipts', 'de-CH': 'Belege' } },
    label: { en: 'Keep old drop links (days)', 'de-CH': 'Alte Ablage-Links behalten (Tage)' },
    description: {
      en: 'How many days after it expired a drop link is still listed before it is removed. 30 by default. The receipt it brought stays.',
      'de-CH': 'Wie viele Tage nach dem Ablauf ein Ablage-Link noch aufgeführt bleibt, bevor er entfernt wird. Standard 30. Der damit abgelegte Beleg bleibt.',
    },
  },
  // The watched folder. HUMAN-ONLY for the same reason as the roots: it decides which folder the tick
  // reads and empties into `Erledigt/`.
  {
    key: 'files.belegeingang_folder',
    portable: 'computer',
    schema: { type: 'string', maxLength: 500 },
    default: '~/TILL/Belegeingang',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    humanOnly: true,
    area: { id: 'N02', label: { en: 'Receipts', 'de-CH': 'Belege' } },
    label: { en: 'Belegeingang folder', 'de-CH': 'Ordner Belegeingang' },
    description: {
      en: 'Receipts you save into this folder are captured into Belege ohne Buchung on the next scheduler tick while TILL runs. TILL never creates the folder. Only a person can change this.',
      'de-CH': 'Belege, die du in diesem Ordner speicherst, landen beim nächsten Durchlauf in Belege ohne Buchung, solange TILL läuft. TILL legt den Ordner nie selbst an. Nur eine Person kann das ändern.',
    },
  },
  {
    key: 'files.belegeingang_scan',
    schema: { type: 'enum', values: ['on', 'off'] },
    default: 'on',
    owningCapability: 'manage_files',
    dialCapability: 'customize',
    area: { id: 'N02', label: { en: 'Receipts', 'de-CH': 'Belege' } },
    label: { en: 'Watch the Belegeingang folder', 'de-CH': 'Ordner Belegeingang beobachten' },
    description: {
      en: 'on (default): the folder is scanned on every scheduler tick, when it exists. off: it is never read.',
      'de-CH': 'on (Standard): Der Ordner wird bei jedem Durchlauf gelesen, wenn es ihn gibt. off: Er wird nie gelesen.',
    },
  },
  {
    key: 'files.belegeingang_after',
    schema: { type: 'enum', values: ['move', 'keep'] },
    default: 'move',
    owningCapability: 'manage_files',
    dialCapability: 'customize',
    area: { id: 'N02', label: { en: 'Receipts', 'de-CH': 'Belege' } },
    label: { en: 'After a receipt is captured', 'de-CH': 'Nachdem ein Beleg erfasst ist' },
    description: {
      en: 'move (default): the file moves into the Erledigt folder beside it once the capture is saved. keep: it stays where it is and is not captured again.',
      'de-CH': 'move (Standard): Die Datei wandert in den Ordner Erledigt daneben, sobald die Erfassung gespeichert ist. keep: Sie bleibt, wo sie ist, und wird nicht nochmals erfasst.',
    },
  },
  // --- A41, the Beleg-Abgleich (D184) --------------------------------------------------------------
  // Critic A41 r1 G1: every belege.* setting feeds a decision (the evidence's certainty, and through it what the
  // bulk Buchen may take), so it is human-only and sits under the `post` dial: an agent may not widen a
  // tolerance to make its own Vorschlag look sure. (The A41.3 receipt gate for autobook is re-cut pending.)
  // Whether a captured receipt is offered as the Beleg of the bank line it fits (`belegCandidates` on the
  // inbox line, `bankLineCandidates` on a capture). A suggestion only: nothing is linked until a person or a
  // booking attaches it.
  {
    key: 'belege.match_mode',
    schema: { type: 'enum', values: ['suggest', 'off'] },
    default: 'suggest',
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'N02', label: { en: 'Receipts', 'de-CH': 'Belege' } },
    label: { en: 'Suggest the receipt of a bank line', 'de-CH': 'Beleg zur Bankzeile vorschlagen' },
    description: {
      en: 'suggest (default): a captured receipt whose amount, date and sender fit a bank line is shown on that line, ready to attach. off: no receipt is suggested.',
      'de-CH': 'suggest (Standard): Ein erfasster Beleg, dessen Betrag, Datum und Absender zu einer Bankzeile passen, wird bei dieser Zeile angezeigt und lässt sich anhängen. off: Es wird kein Beleg vorgeschlagen.',
    },
  },
  {
    key: 'belege.match_date_window_days',
    schema: { type: 'integer', min: 0, max: 60, unit: 'days' },
    default: 7,
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'N02', label: { en: 'Receipts', 'de-CH': 'Belege' } },
    label: { en: 'Receipt and bank line: days apart', 'de-CH': 'Beleg und Bankzeile: Tage auseinander' },
    description: {
      en: "How many days a receipt's invoice or due date may lie from the bank line's booking date for the two to fit. 7 by default.",
      'de-CH': 'Wie viele Tage das Rechnungs- oder Fälligkeitsdatum eines Belegs vom Buchungsdatum der Bankzeile entfernt sein darf, damit beide zusammenpassen. Standard 7.',
    },
  },
  {
    key: 'belege.match_fx_tolerance_pct',
    schema: { type: 'integer', min: 0, max: 20, unit: 'percent' },
    default: 3,
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'N02', label: { en: 'Receipts', 'de-CH': 'Belege' } },
    label: { en: 'Foreign-currency receipt: tolerance (percent)', 'de-CH': 'Beleg in Fremdwährung: Toleranz (Prozent)' },
    description: {
      en: "A receipt in another currency fits a CHF line when its amount, converted at the stored rate, lies within this percentage of the line. Used only when the statement does not state the amount in the receipt's currency. 3 by default.",
      'de-CH': 'Ein Beleg in anderer Währung passt zu einer CHF-Zeile, wenn sein Betrag, zum gespeicherten Kurs umgerechnet, höchstens so viele Prozent von der Zeile abweicht. Nur wenn der Kontoauszug den Betrag nicht in der Währung des Belegs nennt. Standard 3.',
    },
  },
  // D188 (A39 §21): a receipt's vendor word may match the START of a longer word of the line's counterparty or
  // card merchant ("MongoDB" in "MONGODBCLOUD"). `suggest` (default): such a receipt is a candidate a person
  // confirms, never one the engine pairs unattended. `engine`: the engine may pair it too. `off`: whole words only.
  {
    key: 'belege.match_vendor_prefix',
    schema: { type: 'enum', values: ['suggest', 'engine', 'off'] },
    default: 'suggest',
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'N02', label: { en: 'Receipts', 'de-CH': 'Belege' } },
    label: { en: 'Vendor name joined to more in the bank text', 'de-CH': 'Händlername im Banktext mit mehr verbunden' },
    description: {
      en: 'The bank often writes a vendor joined to more, for example MONGODBCLOUD for MongoDB. suggest (default): such a receipt is offered for the line, and you confirm it. engine: TILL may also assign it by itself when it is the only fitting receipt. off: only whole words count.',
      'de-CH': 'Die Bank schreibt einen Händler oft mit mehr zusammen, etwa MONGODBCLOUD für MongoDB. suggest (Standard): Ein solcher Beleg wird für die Zeile vorgeschlagen, und du bestätigst ihn. engine: TILL darf ihn auch selbst zuordnen, wenn er der einzige passende Beleg ist. off: Nur ganze Wörter zählen.',
    },
  },
  {
    key: 'belege.vat_delta_tolerance_rappen',
    schema: { type: 'integer', min: 0, max: 500 },
    default: 5,
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'N02', label: { en: 'Receipts', 'de-CH': 'Belege' } },
    label: { en: 'VAT on the receipt: tolerance (Rappen)', 'de-CH': 'MWST auf dem Beleg: Toleranz (Rappen)' },
    description: {
      en: "How many Rappen the receipt's VAT may differ from the VAT TILL computes before the proposal says to check it. A smaller difference is only noted. TILL always books the computed VAT. 5 by default.",
      'de-CH': 'Um wie viele Rappen die MWST auf dem Beleg von der MWST abweichen darf, die TILL rechnet, bevor der Vorschlag zum Prüfen auffordert. Eine kleinere Abweichung wird nur vermerkt. TILL bucht immer die gerechnete MWST. Standard 5.',
    },
  },
  // A41.8 (D193, owner 12.11.2026): whether the VAT a TRUSTED receipt states picks the input tax code of a bank
  // line's proposal. `propose` (default): yes; `compare_only`: the ladder's code as before, the receipt only compared.
  // Human-only under `post` like every belege.* setting (it decides what a proposal books).
  {
    key: 'belege.vat_from_receipt',
    schema: { type: 'enum', values: ['propose', 'compare_only'] },
    default: 'propose',
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'N02', label: { en: 'Receipts', 'de-CH': 'Belege' } },
    label: { en: 'VAT on the receipt picks the tax code', 'de-CH': 'MWST auf dem Beleg wählt den MWST-Code' },
    description: {
      en: 'propose (default): when a bank line has exactly one receipt that covers it, whose figures TILL trusts and which states one VAT rate, the proposal takes the matching Vorsteuer code (8.1, 2.6 or 3.8 %), or no code when the receipt states no VAT, but only if the VAT that code books matches the receipt. TILL still books the VAT it computes. compare_only: the proposal keeps the code of the rule or the history. In both modes a line whose receipt VAT differs, or cannot be checked because it has several receipts, a receipt that does not cover it or one in another currency, is not approved in bulk. Automatic booking waits on a differing receipt only while "Automatic booking needs its receipt" is on.',
      'de-CH': 'propose (Standard): Hat eine Bankzeile genau einen Beleg, der sie deckt, dessen Zahlen TILL vertraut und der einen MWST-Satz nennt, übernimmt der Vorschlag den passenden Vorsteuer-Code (8.1, 2.6 oder 3.8 %), oder keinen Code, wenn der Beleg keine MWST nennt, aber nur, wenn die MWST dieses Codes zum Beleg passt. TILL bucht weiterhin die MWST, die es rechnet. compare_only: Der Vorschlag behält den Code der Regel oder des Verlaufs. In beiden Fällen gibt TILL eine Zeile nicht gesammelt frei, deren Beleg-MWST abweicht oder sich nicht prüfen lässt, weil sie mehrere Belege hat, einen Beleg, der sie nicht deckt, oder einen in einer anderen Währung. Das automatische Buchen wartet bei abweichender Beleg-MWST nur, solange «Automatisches Buchen braucht den Beleg» eingeschaltet ist.',
    },
  },
  // A41.3 re-cut v2 (D184, I-F, owner decision 07.11.2026): which receipt figures may back an UNATTENDED
  // booking. `confirmed` (default): only figures a person confirmed ("Zahlen bestätigen") or read from a Swiss
  // QR code. `agent`: also figures an agent read. Human-only under `post` like every belege.* setting.
  {
    key: 'belege.autobook_figure_trust',
    schema: { type: 'enum', values: ['confirmed', 'agent'] },
    default: 'confirmed',
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'N02', label: { en: 'Receipts', 'de-CH': 'Belege' } },
    label: { en: 'Receipt figures automatic booking trusts', 'de-CH': 'Belegzahlen, denen das automatische Buchen vertraut' },
    description: {
      en: 'confirmed (default): TILL pairs a receipt with a bank line on its own, for automatic booking, only when a person confirmed its figures (Confirm figures) or TILL read them from the Swiss QR code. agent: figures an agent read count too; you accept that an agent reading error can book unattended.',
      'de-CH': 'confirmed (Standard): TILL ordnet einen Beleg für das automatische Buchen nur dann selbst einer Bankzeile zu, wenn eine Person seine Zahlen bestätigt hat (Zahlen bestätigen) oder TILL sie aus dem Swiss QR Code gelesen hat. agent: Auch Zahlen, die ein Agent gelesen hat, zählen; du nimmst in Kauf, dass ein Lesefehler des Agenten unbeaufsichtigt bucht.',
    },
  },
  // A41.3 re-cut v3 (owner 07.11.2026, D172): what a PERSON's act does with a receipt a PERSON assigned to another
  // bank line (an attach, a link, a pointer onto another booking). `refuse` (default): refused; "Lösen" there first,
  // then the act again. `move`: the receipt moves (the old line's assignment ends, its files leave the line, the line
  // is open again). It governs person rows only: a person's act always overrides TILL's own pairing, and a person's
  // capture commit always releases. Human-only under `post`.
  {
    key: 'belege.assigned_move',
    schema: { type: 'enum', values: ['refuse', 'move'] },
    default: 'refuse',
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'N02', label: { en: 'Receipts', 'de-CH': 'Belege' } },
    label: { en: 'A receipt you assigned, used elsewhere', 'de-CH': 'Zugeordneter Beleg, anderswo verwendet' },
    description: {
      en: 'refuse (default): a receipt you assigned to a bank line cannot be attached to another booking until you release it there (Release). move: it moves to the new booking, and the bank line it left is open again for another receipt. A receipt TILL paired on its own always gives way to your act.',
      'de-CH': 'refuse (Standard): Einen Beleg, den du einer Bankzeile zugeordnet hast, kannst du keiner anderen Buchung anhängen, bis du ihn dort löst (Lösen). move: Er geht zur neuen Buchung über, und die Bankzeile ist wieder offen für einen anderen Beleg. Ein Beleg, den TILL selbst zugeordnet hat, weicht deiner Handlung immer.',
    },
  },
  // A41.3 follow-ups (D172): what a file a person drops on an OPEN bank line becomes (`assign_beleg_file`). `assign`
  // (default): filed, captured and assigned in one act; a file that states no amount of its own takes the line's
  // amount as the person's. `assign_if_stated`: assigned only when the file states its amount, else filed and
  // captured, and the line waits. `file`: filed only (the D142 path). Human-only under `post`.
  {
    key: 'belege.drop_on_open_line',
    schema: { type: 'enum', values: ['assign', 'assign_if_stated', 'file'] },
    default: 'assign',
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'N02', label: { en: 'Receipts', 'de-CH': 'Belege' } },
    label: { en: 'A file dropped on an open bank line', 'de-CH': 'Datei auf eine offene Bankzeile gezogen' },
    description: {
      en: 'assign (default): TILL files it on the line, captures it and assigns it to the line as your receipt; if the file states no amount of its own (no QR code), the line\'s amount counts as yours. assign_if_stated: the same, but a file without its own amount is only filed and captured, and the line waits until you state the amount and assign it. file: TILL only files it on the line; you assign it later.',
      'de-CH': 'assign (Standard): TILL legt die Datei auf der Zeile ab, erfasst sie und ordnet sie der Zeile als deinen Beleg zu; nennt die Datei keinen eigenen Betrag (kein QR-Code), gilt der Betrag der Zeile als deiner. assign_if_stated: genauso, aber eine Datei ohne eigenen Betrag wird nur abgelegt und erfasst, und die Zeile wartet, bis du den Betrag nennst und sie zuordnest. file: TILL legt die Datei nur auf der Zeile ab; du ordnest sie später zu.',
    },
  },
  // A41.3 re-cut v2 (critic r2 F3, orchestrator decision 07.11.2026, a conservative default): an UNDATED receipt
  // (no invoice or due date of its own, a QR bill states none) pairs unattended only on an exact reference match,
  // or when it fits exactly one receipt-less line of its sender and amount within this many days back. 0: an
  // undated receipt never pairs on its own. Human-only under `post`.
  {
    key: 'belege.undated_lookback_days',
    schema: { type: 'integer', min: 0, max: 400 },
    default: 120,
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'N02', label: { en: 'Receipts', 'de-CH': 'Belege' } },
    label: { en: 'Receipts without a date: look back (days)', 'de-CH': 'Belege ohne Datum: Rückblick (Tage)' },
    description: {
      en: 'A receipt that states no date of its own (a QR bill, for one) is paired with a bank line automatically only when its payment reference matches the line, or when it fits exactly one line without a receipt of the same sender and amount within this many days back. 0: such receipts always wait for you. 120 by default.',
      'de-CH': 'Ein Beleg ohne eigenes Datum (zum Beispiel eine QR-Rechnung) wird einer Bankzeile nur dann automatisch zugeordnet, wenn seine Referenz zur Zeile passt, oder wenn er innerhalb dieser Anzahl Tage zurück zu genau einer Zeile ohne Beleg desselben Absenders und Betrags passt. 0: Solche Belege warten immer auf dich. Standard 120.',
    },
  },
  // A41.3 re-cut v2 (D184, I-F, security review 07.11.2026): a QR code counts as trusted only on a document a
  // person brought in. Whether a receipt from the Belegeingang folder (the owner's own channel) counts: `on`
  // (default). An agent with write access to that folder could plant a QR invoice there; `off` makes folder
  // receipts need "Zahlen bestätigen" like any other. Human-only under `post`.
  {
    key: 'belege.qr_trust_folder',
    schema: { type: 'enum', values: ['on', 'off'] },
    default: 'on',
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'N02', label: { en: 'Receipts', 'de-CH': 'Belege' } },
    label: { en: 'Trust the QR code of folder receipts', 'de-CH': 'QR-Code von Belegen aus dem Ordner vertrauen' },
    description: {
      en: 'on (default): the Swiss QR code of a receipt from your Belegeingang folder counts like one you captured yourself, for automatic booking. off: such receipts need Confirm figures first. Whoever can write into that folder (an agent with file access too) can put a QR invoice there.',
      'de-CH': 'on (Standard): Der Swiss QR Code eines Belegs aus deinem Belegeingang-Ordner zählt für das automatische Buchen wie einer, den du selbst erfasst hast. off: Solche Belege brauchen zuerst «Zahlen bestätigen». Wer in diesen Ordner schreiben kann (auch ein Agent mit Dateizugriff), kann dort eine QR-Rechnung ablegen.',
    },
  },
  // --- N00, the workspace brief and the Hausbuch ---------------------------------------------------
  // D183 (N00 §6b): which sections `workspace_brief` carries when the caller names none. A comma-separated
  // list because the registry has no list schema; the closed names and the parser live in
  // `core/hausbuch/sections.ts`, and `settings.ts` refuses an unknown or repeated name before anything is
  // written. Every section is the default. It decides only what an agent reads first, never what any verb
  // does, so `manage_settings` owns it and a governed seat drafts under `customize`.
  {
    key: 'hausbuch.brief_sections',
    schema: { type: 'string', maxLength: BRIEF_SECTIONS_MAX_LENGTH },
    default: BRIEF_SECTIONS_DEFAULT,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'N00', label: { en: 'House book', 'de-CH': 'Hausbuch' } },
    label: { en: 'What the workspace brief carries', 'de-CH': 'Was das Arbeitsbereich-Briefing enthält' },
    description: {
      en: 'The sections an agent reads first, comma-separated: accounts, vatCodes, bankAccounts, rules, notes, counts. All by default; an agent can still ask for one section by name.',
      'de-CH': 'Die Abschnitte, die ein Agent zuerst liest, durch Komma getrennt: accounts, vatCodes, bankAccounts, rules, notes, counts. Standardmässig alle; ein Agent kann einzelne Abschnitte trotzdem gezielt anfragen.',
    },
  },
  // --- N01, agent ergonomics: one key, one meaning ------------------------------------------------------
  // N01 US-N01.5 (orchestrator, conservative default, 02.11.2026): whether a free-text `reason` is part of
  // what an idempotency key means. `exclude` (the default): a retry that rewords its reason replays the one
  // act instead of tempting the caller to mint a second key; `include`: a reworded reason is another call
  // and refuses `idempotency_key_conflict`. Every other argument is compared either way (the invariant
  // itself is fixed). It decides whether a second act can happen under a key, so it is owned by
  // `manage_settings` and drafted under `post`, never cheaper.
  {
    key: 'idempotency.hash_free_text',
    schema: { type: 'enum', values: ['exclude', 'include'] },
    default: 'exclude',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    area: { id: 'N01', label: { en: 'Agents', 'de-CH': 'Agenten' } },
    label: { en: 'Free-text reason in a repeated request', 'de-CH': 'Freitext-Begründung bei einer wiederholten Anfrage' },
    description: {
      en: 'exclude (default): a repeated request whose only change is the wording of its reason counts as the same request. include: a changed reason counts as a different request and is refused under the same key.',
      'de-CH': 'exclude (Standard): Eine wiederholte Anfrage, bei der sich nur der Wortlaut der Begründung ändert, gilt als dieselbe Anfrage. include: Eine geänderte Begründung gilt als andere Anfrage und wird unter demselben Schlüssel abgelehnt.',
    },
  },
  // N01 US-N01.1 (§6b): whether a field that takes an account also takes its NUMBER ("6500"), resolved to
  // the id at the registry boundary (`src/api/input-boundary.ts`). `accept` is the default; `ids_only`
  // passes a number through untouched, so the verb answers it as before. It decides only which spelling
  // of an account a call may use, never which account a valid id names, so `customize` drafts it.
  {
    key: 'ledger.account_numbers',
    schema: { type: 'enum', values: ['accept', 'ids_only'] },
    default: 'accept',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'N01', label: { en: 'Agents', 'de-CH': 'Agenten' } },
    label: { en: 'Accounts by number', 'de-CH': 'Konten über die Kontonummer' },
    description: {
      en: 'accept (default): a call may name an account by its number (6500) instead of its id. ids_only: only ids are accepted.',
      'de-CH': 'accept (Standard): Ein Aufruf darf ein Konto über seine Nummer (6500) statt über seine ID nennen. ids_only: Nur IDs werden angenommen.',
    },
  },
  // N01 US-N01.4 (§6b, D183 amendment): what a field an agent sends that the verb does not know does.
  // `warn` (the conservative default, D183 rule 3 amending rule 6): the call runs and its answer carries
  // `warnings` with the closest field name; `refuse` refuses `unknown_field` and nothing runs; `ignore`
  // says nothing. The Studio's own calls have their own setting below.
  {
    key: 'mcp.unknown_fields_agent',
    schema: { type: 'enum', values: ['warn', 'refuse', 'ignore'] },
    default: 'warn',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'N01', label: { en: 'Agents', 'de-CH': 'Agenten' } },
    label: { en: 'Unknown fields in an agent call', 'de-CH': 'Unbekannte Felder in einem Agenten-Aufruf' },
    description: {
      en: 'warn (default): the call runs and the agent is told which field is unknown and what it probably meant. refuse: the call is refused and nothing is done. ignore: the field is dropped silently.',
      'de-CH': 'warn (Standard): Der Aufruf läuft, und der Agent erfährt, welches Feld unbekannt ist und welches wohl gemeint war. refuse: Der Aufruf wird abgelehnt, nichts passiert. ignore: Das Feld wird stillschweigend übergangen.',
    },
  },
  {
    key: 'mcp.unknown_fields_studio',
    schema: { type: 'enum', values: ['warn', 'refuse', 'ignore'] },
    default: 'warn',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'N01', label: { en: 'Agents', 'de-CH': 'Agenten' } },
    label: { en: 'Unknown fields in a Studio or member call', 'de-CH': 'Unbekannte Felder in einem Studio- oder Mitglieder-Aufruf' },
    description: {
      en: 'The same choice for calls that do not come from an agent seat (the Studio, people with their own login): warn (default), refuse or ignore.',
      'de-CH': 'Dieselbe Wahl für Aufrufe, die nicht von einem Agenten kommen (das Studio, Personen mit eigenem Login): warn (Standard), refuse oder ignore.',
    },
  },
  // N01 US-N01.6 (§6b): the most items one batch call (`book_bank_lines`, `post_entries`) may carry. More
  // refuses `batch_too_large` before any item runs. Every item is still its own act, so the bound is about
  // the size of one answer, never about what an item may do.
  {
    key: 'agent.batch_max_items',
    schema: { type: 'integer', min: 1, max: 1000, unit: 'items' },
    default: 200,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'N01', label: { en: 'Agents', 'de-CH': 'Agenten' } },
    label: { en: 'Most items in one batch call', 'de-CH': 'Höchstzahl Positionen in einem Sammelaufruf' },
    description: {
      en: 'How many bank lines or entries one batch call may carry. Each item is still booked as its own act.',
      'de-CH': 'Wie viele Bankzeilen oder Buchungen ein Sammelaufruf enthalten darf. Jede Position wird weiterhin einzeln gebucht.',
    },
  },
  // N01 US-N01.8 (§6b): whether a write's answer names the verb that undoes it (`undo { tool, args }`),
  // only where the inverse and its arguments are unambiguous. `on` is the default; `off` drops the hint.
  {
    key: 'agent.undo_hints',
    schema: { type: 'enum', values: ['on', 'off'] },
    default: 'on',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'N01', label: { en: 'Agents', 'de-CH': 'Agenten' } },
    label: { en: 'Undo hint in a write answer', 'de-CH': 'Rückgängig-Hinweis in der Antwort' },
    description: {
      en: 'on (default): a booking or a bank-line booking answers with the call that undoes it (reverse_entry, reopen_bank_line). off: no hint.',
      'de-CH': 'on (Standard): Eine Buchung oder eine gebuchte Bankzeile antwortet mit dem Aufruf, der sie rückgängig macht (reverse_entry, reopen_bank_line). off: kein Hinweis.',
    },
  },
  // --- E04, the local mail store ------------------------------------------------------------------
  // D172 (critic R2-M1 on the aux-durability port): what the busy check before a Thunderbird mbox Drafts
  // write does (`MBOX_CLIENT_GUARDS` in `src/core/mail/adapters.ts`). `refuse` is the critic-R1-L1 rule:
  // refuse when a mail client holds the mbox or its profile, and when `lsof` cannot answer.
  // `refuse_running` refuses only a proven holder (a sandboxed TILL.app or a box without lsof would
  // otherwise never write a Drafts mbox again); `off` does not check. The rename-time change check stays
  // under every value, so a draft the client saved meanwhile is never overwritten. Owned by `mail.write`,
  // the capability `mail_draft_write` itself needs. HUMAN-ONLY (critic r3 nit 1): it guards writes into
  // the user's own mail file, so an agent seat can neither loosen it nor draft a Vorschlag to, under any
  // dial. There is no mail dial family to gate it by (`payroll.month_guard` drafts under `post`).
  {
    key: 'mail.mbox_client_guard',
    portable: 'computer',
    schema: { type: 'enum', values: ['refuse', 'refuse_running', 'off'] },
    default: 'refuse',
    owningCapability: 'mail.write',
    dialCapability: 'customize',
    humanOnly: true,
    area: { id: 'E04', label: { en: 'Mail', 'de-CH': 'Mail' } },
    label: { en: 'Mail app check before writing a draft', 'de-CH': 'Mail-Programm prüfen vor einem Entwurf' },
    description: {
      en: 'Before TILL writes a draft into a Thunderbird mbox Drafts file: refuse while a mail app has it open or when the check cannot answer (default), refuse only while a mail app is proven to have it open, or do not check. A Drafts file that changed meanwhile is always refused.',
      'de-CH': 'Bevor TILL einen Entwurf in eine Thunderbird-Entwurfsdatei (mbox) schreibt: ablehnen, solange ein Mail-Programm sie offen hat oder die Prüfung keine Antwort gibt (Standard), nur ablehnen, wenn ein Mail-Programm sie nachweislich offen hat, oder nicht prüfen. Eine Entwurfsdatei, die sich inzwischen geändert hat, wird immer abgelehnt.',
    },
  },
  // --- Verkauf S1a (D232), the issued invoice is frozen at issue ---------------------------------------
  // A11 US-A11.6: what the issue does when the invoice cannot carry a Swiss payment part (no IBAN, no structured
  // creditor or customer address, a payload the IG refuses). `refuse` (the default for a new workspace): the
  // issue is refused and consumes no number. `allow`: it issues without a payment part and stays so (S1a freezes
  // what was issued). Money path: it decides whether an invoice the customer cannot pay by scan reaches the
  // books. U3: every workspace that exists when the book migrates keeps `allow`, today's behaviour (generation
  // 21). An error of an explicitly chosen bank account refuses under both values (US-A11.14).
  {
    key: 'invoices.issue_without_payment_part',
    schema: { type: 'enum', values: ['refuse', 'allow'] },
    default: 'refuse',
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    humanOnly: true,
    area: { id: 'A11', label: { en: 'Invoices', 'de-CH': 'Rechnungen' } },
    label: { en: 'Invoice without a payment part', 'de-CH': 'Rechnung ohne Zahlteil' },
    description: {
      en: 'refuse (default): an invoice that cannot carry a Swiss payment part (no IBAN, no address) is not issued. allow: it is issued without a payment part and stays so; send it with a reason, or cancel and re-issue it.',
      'de-CH': 'refuse (Standard): Eine Rechnung, die keinen Zahlteil tragen kann (keine IBAN, keine Adresse), wird nicht ausgestellt. allow: Sie wird ohne Zahlteil ausgestellt und bleibt so; du versendest sie mit einer Begründung oder stornierst sie und stellst sie neu aus.',
    },
  },
  // D270 (owner, 12.12.2026), A11 US-A11.22: an invoice line without a VAT code judged again on the ISSUE day. A draft
  // written before the VAT registration carries no code (none was needed); issued after it, the line posts with no
  // code and its turnover is MISSING FROM THE MWST RETURN (Ziffer 200; the return reads coded lines only).
  // `refuse` (default, for that reason): the issue asks `needs_tax_code` on the issue day and posts nothing. `allow`:
  // the behaviour before D270, the issue posts and warns (`uncoded_line_not_in_vat_return`). Money path, human only. A new key, so no U3 pin: every book takes the default, which is the fix.
  {
    key: 'invoices.issue_without_tax_code',
    schema: { type: 'enum', values: ['refuse', 'allow'] },
    default: 'refuse',
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'A11', label: { en: 'Invoices', 'de-CH': 'Rechnungen' } },
    label: { en: 'Invoice line without a VAT code', 'de-CH': 'Rechnungsposition ohne MWST-Code' },
    description: {
      en: 'refuse (default): when your book is registered for VAT on the issue day, an invoice with a line without a VAT code is not issued, even if the draft was written before the registration. allow: it is issued, and that line\'s turnover is missing from your VAT return (Ziffer 200), not just untaxed. That is why refuse is the default.',
      'de-CH': 'refuse (Standard): Ist dein Buch am Ausstelltag MWST-pflichtig, wird eine Rechnung mit einer Position ohne MWST-Code nicht ausgestellt, auch wenn der Entwurf vor der Registrierung entstand. allow: Die Rechnung wird ausgestellt, und der Umsatz dieser Position fehlt in deiner MWST-Abrechnung (Ziffer 200), er ist nicht bloss unbesteuert. Darum ist refuse der Standard.',
    },
  },
  // A11 US-A11.14: the bank account an invoice of a currency is paid into, as `CHF=<bankAccountId>,EUR=<id>`
  // (empty: the one creditor IBAN of the company profile). Read ONCE at issue; an issued invoice keeps the
  // account it was issued with whatever this says later. Names this book's own accounts, so it never travels in
  // a configuration package.
  {
    key: 'invoices.bank_account_by_currency',
    portable: 'book',
    schema: { type: 'string', maxLength: 400 },
    default: '',
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    humanOnly: true,
    area: { id: 'A11', label: { en: 'Invoices', 'de-CH': 'Rechnungen' } },
    label: { en: 'Bank account per currency', 'de-CH': 'Bankkonto je Währung' },
    description: {
      en: 'Which of your bank accounts an invoice in CHF or EUR is paid into, for example CHF=<account>,EUR=<account>. Empty: the IBAN of the company profile. An issued invoice keeps its account.',
      'de-CH': 'Auf welches deiner Bankkonten eine Rechnung in CHF oder EUR bezahlt wird, etwa CHF=<Konto>,EUR=<Konto>. Leer: die IBAN aus dem Firmenprofil. Eine ausgestellte Rechnung behält ihr Konto.',
    },
  },
  // D250 (`../sales/currencyAccount.ts`): when the mapping above names no account for an invoice's currency and the
  // company profile's IBAN cannot carry its payment part (a QR-IBAN on a EUR bill from the SIX IG v2.4 cutover of
  // 14.11.2026), the payment part names the ONE active bank account held in that currency that can. `use` (the
  // default): a Swiss company with a QR-IBAN for CHF and a EUR account can bill in EUR. `off`: the profile IBAN
  // only, the behaviour before D250. Money path: it decides which account a customer pays into. No pin: the
  // profile IBAN still wins whenever it carries the bill, so the key only turns a bill that had no conformant
  // payment part into one paid into the book's own account in the invoice's currency. D251 decision 1: the same key
  // governs an invoice issued before S1a (`legacy_live`, its served QR and PDF) and the reminders D251 decides
  // (`dunning.legacy_reminder_account = freeze`, `dunning.reminder_account_after_cutover = currency_account`), there
  // with the mapped account for the currency first; `off` keeps the profile IBAN (or the invoice's own account).
  {
    key: 'invoices.currency_account_fallback',
    schema: { type: 'enum', values: ['use', 'off'] },
    default: 'use',
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'A11', label: { en: 'Invoices', 'de-CH': 'Rechnungen' } },
    label: { en: 'Account in the invoice currency', 'de-CH': 'Konto in der Rechnungswährung' },
    description: {
      en: 'use (default): when the IBAN of the company profile cannot carry the payment part (a QR-IBAN on a EUR invoice), the invoice names your one active bank account in its currency. The same holds, with your mapped account in that currency first, for an invoice issued before the freeze and for its reminders and those of a EUR invoice on a QR-IBAN. off: the IBAN of the company profile only (on the reminder of a EUR invoice on a QR-IBAN, the account of the invoice).',
      'de-CH': 'use (Standard): Kann die IBAN aus dem Firmenprofil den Zahlteil nicht tragen (eine QR-IBAN auf einer Rechnung in EUR), nennt die Rechnung dein einziges aktives Bankkonto in ihrer Währung. Das gilt, zuerst mit deinem zugeordneten Konto in dieser Währung, auch für eine Rechnung von vor der Festschreibung und ihre Mahnungen sowie für die Mahnungen einer EUR-Rechnung auf QR-IBAN. off: nur die IBAN aus dem Firmenprofil (auf der Mahnung einer EUR-Rechnung auf QR-IBAN das Konto der Rechnung).',
    },
  },
  // D235 W0 (D03 US-D03.12): how an invoice from a sales order states the Leistungsdatum of a line delivered in
  // parts inside one VAT era. Across a rate or method change the line always splits (no setting, 04 §3).
  {
    key: 'sales_orders.supply_date_lines',
    schema: { type: 'enum', values: ['period', 'per_delivery'] },
    default: 'period',
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'D03', label: { en: 'Sales orders', 'de-CH': 'Aufträge' } },
    label: { en: 'Delivery dates on the invoice', 'de-CH': 'Lieferdaten auf der Rechnung' },
    description: {
      en: 'period (default): a line delivered in parts is one invoice line dated from the first to the last ship day. per_delivery: one invoice line per Lieferschein with its ship day. Deliveries across a VAT rate change always split.',
      'de-CH': 'period (Standard): Eine in Teilen gelieferte Position ist eine Rechnungsposition vom ersten bis zum letzten Liefertag. per_delivery: eine Rechnungsposition je Lieferschein mit seinem Liefertag. Lieferungen über einen MWST-Satzwechsel werden immer getrennt.',
    },
  },
  // D235 (D03 US-D03.16, row use-two-orders): what the ONE "In Auftrag umwandeln" on an accepted quote makes.
  // `sales_order` (default): the D03 order that ships and bills (`sales_order_from_quote`). `document_order`: the
  // A10 order document (`quotes_convert to='order'`). Both verbs keep their meaning over MCP; existing A10 orders
  // stay readable. Posts nothing either way, so not a money key.
  {
    key: 'sales_orders.quote_converts_to',
    schema: { type: 'enum', values: ['sales_order', 'document_order'] },
    default: 'sales_order',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D03', label: { en: 'Sales orders', 'de-CH': 'Aufträge' } },
    label: { en: 'Convert a quote into', 'de-CH': 'Offerte umwandeln in' },
    description: {
      en: 'sales_order (default): "Convert to order" on an accepted quote makes a sales order that ships and bills. document_order: it makes an order document without delivery.',
      'de-CH': 'sales_order (Standard): «In Auftrag umwandeln» auf einer angenommenen Offerte erstellt einen Auftrag, der geliefert und verrechnet wird. document_order: Es entsteht ein Auftragsdokument ohne Lieferung.',
    },
  },
  // D235 W3 (C01 US-C01.17, row lost-list): the lost reasons the lost dialog offers, semicolon-separated (the
  // bank.fee_texts list shape). A deal is CRUD over an estimate and posts nothing, so not a money key.
  {
    key: 'deals.lost_reasons',
    schema: { type: 'string', maxLength: 2000 },
    default: 'Preis; Mitbewerber; Kein Bedarf; Zeitpunkt; Keine Antwort',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'C01', label: { en: 'Pipeline', 'de-CH': 'Pipeline' } },
    label: { en: 'Lost reasons', 'de-CH': 'Verlustgründe' },
    description: {
      en: 'The reasons the lost dialog offers, separated by semicolons. The forecast counts lost deals by them.',
      'de-CH': 'Die Gründe, die der Dialog «Verloren» anbietet, durch Strichpunkte getrennt. Die Prognose zählt verlorene Deals nach ihnen.',
    },
  },
  // D235 W3 (C01 US-C01.17): how a lost reason is given. list_or_free (default, keeps today's free text): an entry
  // of the list or own text. list: only an entry of the list. free: own text only. No reason stays allowed (D204).
  {
    key: 'deals.lost_reason_mode',
    schema: { type: 'enum', values: ['list_or_free', 'list', 'free'] },
    default: 'list_or_free',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'C01', label: { en: 'Pipeline', 'de-CH': 'Pipeline' } },
    label: { en: 'How a lost reason is given', 'de-CH': 'Verlustgrund angeben' },
    description: {
      en: 'list_or_free (default): pick from the list or type your own. list: only from the list. free: your own text only.',
      'de-CH': 'list_or_free (Standard): aus der Liste wählen oder selbst schreiben. list: nur aus der Liste. free: nur eigener Text.',
    },
  },
  // D235 W5 (C01 §2b, the Add now off rows): each default keeps today's behaviour (D172). A deal posts nothing, so
  // none is a money key.
  // US-C01.10 (deal-owner, deal-participants, deal-source): the stand-in for the G23 form group deal.more.
  {
    key: 'deals.more_fields',
    schema: { type: 'enum', values: ['hidden', 'shown'] },
    default: 'hidden',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'C01', label: { en: 'Pipeline', 'de-CH': 'Pipeline' } },
    label: { en: 'Owner, persons and source on a deal', 'de-CH': 'Verantwortlich, Personen und Quelle am Deal' },
    description: {
      en: 'hidden (default): the deal form shows none of them. shown: owner, the persons of the company and the source.',
      'de-CH': 'hidden (Standard): Das Deal-Formular zeigt keines davon. shown: Verantwortlich, Personen der Firma und Quelle.',
    },
  },
  {
    key: 'deals.sources',
    schema: { type: 'string', maxLength: 2000 },
    default: 'Website; Empfehlung; Messe; Bestandskunde',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'C01', label: { en: 'Pipeline', 'de-CH': 'Pipeline' } },
    label: { en: 'Deal sources', 'de-CH': 'Deal-Quellen' },
    description: {
      en: 'Where a deal came from, separated by semicolons.',
      'de-CH': 'Woher ein Deal kommt, durch Strichpunkte getrennt.',
    },
  },
  // US-C01.11 (deal-delete): off keeps archive as the only way a deal leaves the board.
  {
    key: 'deals.allow_delete',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'C01', label: { en: 'Pipeline', 'de-CH': 'Pipeline' } },
    label: { en: 'Delete deals', 'de-CH': 'Deals löschen' },
    description: {
      en: 'off (default): a deal is archived, never deleted. on: a deal nothing points to (no quote, activity, task or history) may be deleted.',
      'de-CH': 'off (Standard): Ein Deal wird archiviert, nie gelöscht. on: Ein Deal ohne Offerte, Aktivität, Aufgabe und Verlauf darf gelöscht werden.',
    },
  },
  // US-C01.16 (lead-inbox, lead-convert): choice 8, a flagged pipeline, no second record kind.
  {
    key: 'deals.leads',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'C01', label: { en: 'Pipeline', 'de-CH': 'Pipeline' } },
    label: { en: 'Lead inbox', 'de-CH': 'Lead-Eingang' },
    description: {
      en: 'off (default): no lead inbox. on: early enquiries land in a lead pipeline shown as a list, and move into a sales pipeline from there.',
      'de-CH': 'off (Standard): kein Lead-Eingang. on: Frühe Anfragen landen in einer Lead-Pipeline als Liste und wechseln von dort in eine Verkaufs-Pipeline.',
    },
  },
  // US-C01.17 (lost-required): D204 keeps a lost reason optional by default.
  {
    key: 'deals.lost_reason_required',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'C01', label: { en: 'Pipeline', 'de-CH': 'Pipeline' } },
    label: { en: 'Lost reason required', 'de-CH': 'Verlustgrund Pflicht' },
    description: {
      en: 'off (default): a lost deal needs no reason. on: marking a deal lost needs a reason.',
      'de-CH': 'off (Standard): Ein verlorener Deal braucht keinen Grund. on: Wer einen Deal als verloren markiert, gibt einen Grund an.',
    },
  },
  // US-C01.19 (deal-merge).
  {
    key: 'deals.allow_merge',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'C01', label: { en: 'Pipeline', 'de-CH': 'Pipeline' } },
    label: { en: 'Merge deals', 'de-CH': 'Deals zusammenführen' },
    description: {
      en: 'off (default): deals are never merged. on: two open deals of one contact may be merged, with a reason.',
      'de-CH': 'off (Standard): Deals werden nie zusammengeführt. on: Zwei offene Deals eines Kontakts lassen sich mit Begründung zusammenführen.',
    },
  },
  // US-C01.20 (act-types): Label=kind entries; the stored kind stays the OP5 enum.
  {
    key: 'deals.activity_types',
    schema: { type: 'string', maxLength: 2000 },
    default: 'Notiz; Anruf; E-Mail; Termin; Aufgabe',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'C01', label: { en: 'Pipeline', 'de-CH': 'Pipeline' } },
    label: { en: 'Activity types', 'de-CH': 'Aktivitätsarten' },
    description: {
      en: 'The activity types a deal offers, separated by semicolons. An own type is written Label=kind, kind one of note, call, email, meeting, task (for example Besichtigung=meeting).',
      'de-CH': 'Die Aktivitätsarten eines Deals, durch Strichpunkte getrennt. Eine eigene Art heisst Bezeichnung=Art, Art eine von note, call, email, meeting, task (zum Beispiel Besichtigung=meeting).',
    },
  },
  // D235 W1 (D03 US-D03.20, row ord-edit-confirmed): whether a confirmed order may still change. `locked` (default,
  // today's rule, a money key keeps today's behaviour): only a draft is edited. `remainder`: `sales_order_update`
  // changes the open remainder of a confirmed order and adds lines, never below what is delivered or invoiced.
  {
    key: 'sales_orders.edit_after_confirm',
    schema: { type: 'enum', values: ['locked', 'remainder'] },
    default: 'locked',
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'D03', label: { en: 'Sales orders', 'de-CH': 'Aufträge' } },
    label: { en: 'Change a confirmed order', 'de-CH': 'Bestätigten Auftrag ändern' },
    description: {
      en: 'locked (default): only a draft order can be changed. remainder: the open quantity of a confirmed order can change and lines can be added, never below what is delivered or invoiced.',
      'de-CH': 'locked (Standard): Nur ein Entwurf lässt sich ändern. remainder: Die offene Menge eines bestätigten Auftrags lässt sich ändern und Positionen kommen dazu, nie unter das Gelieferte oder Verrechnete.',
    },
  },
  // D235 W1 (D03 US-D03.26, row inv-policy): what an order line may bill. `delivered` (default, today): the delivered
  // quantity. `ordered`: the ordered quantity, right after confirm (a prepaid order). The ONE ceiling is
  // `billableCeiling` in `sales/orderInvoiceLink.ts`; a later delivery never bills a quantity again.
  {
    key: 'sales_orders.invoicing_policy',
    schema: { type: 'enum', values: ['delivered', 'ordered'] },
    default: 'delivered',
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'D03', label: { en: 'Sales orders', 'de-CH': 'Aufträge' } },
    label: { en: 'Invoice an order', 'de-CH': 'Auftrag verrechnen' },
    description: {
      en: 'delivered (default): an invoice from an order bills what was delivered. ordered: it bills what was ordered, right after confirmation, before delivery.',
      'de-CH': 'delivered (Standard): Eine Rechnung aus dem Auftrag verrechnet das Gelieferte. ordered: Sie verrechnet das Bestellte, gleich nach der Bestätigung und vor der Lieferung.',
    },
  },
  // D235 W1 (D03 US-D03.24, row ord-shipping): which invoice bills a shipping or packing charge line (`ancillary`).
  // `first_invoice` (default): the whole charge with the first invoice of goods. `each_invoice`: each invoice its
  // goods' share. No order carried a charge before this key, so the default changes nothing an existing book posts.
  {
    key: 'sales_orders.shipping_billed_on',
    schema: { type: 'enum', values: ['first_invoice', 'each_invoice'] },
    default: 'first_invoice',
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'D03', label: { en: 'Sales orders', 'de-CH': 'Aufträge' } },
    label: { en: 'Bill shipping charges', 'de-CH': 'Versandkosten verrechnen' },
    description: {
      en: 'first_invoice (default): a shipping or packing charge is billed whole with the first invoice of goods. each_invoice: each invoice bills the share its goods are of the order. The charge takes the VAT of its goods, split in proportion across rates.',
      'de-CH': 'first_invoice (Standard): Versand- oder Verpackungskosten kommen ganz auf die erste Rechnung mit Ware. each_invoice: Jede Rechnung verrechnet den Anteil ihrer Ware am Auftrag. Die Kosten tragen die MWST ihrer Ware, bei zwei Sätzen anteilig aufgeteilt.',
    },
  },
  // D235 critic M2 (coordinator decision, 24.11.2026, D172): the VAT of a shipping or packing charge whose goods
  // carry more than one code. `order_goods_ratio` (default): split across the ORDER's goods by net ratio, so the
  // order confirmation and its invoices agree. `normal_rate`: the whole charge at the normal rate. Before this key
  // a first_invoice charge took the codes of the first invoice's goods only; that was the defect, so it is not
  // kept as a value and existing books get no pin.
  {
    key: 'sales_orders.shipping_vat_split',
    schema: { type: 'enum', values: ['order_goods_ratio', 'normal_rate'] },
    default: 'order_goods_ratio',
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'D03', label: { en: 'Sales orders', 'de-CH': 'Aufträge' } },
    label: { en: 'VAT on shipping charges', 'de-CH': 'MWST auf Versandkosten' },
    description: {
      en: 'When the goods of an order carry more than one VAT rate. order_goods_ratio (default): the shipping or packing charge is split by the net amounts of the goods it goes with: the whole order\'s goods when the charge bills once (sales_orders.shipping_billed_on = first_invoice, as the order confirmation shows it), the goods on each invoice when each bills its share (each_invoice). normal_rate: the whole charge at the normal rate. The earlier behaviour (the first invoice\'s goods only, under first_invoice) was a defect and is not offered.',
      'de-CH': 'Wenn die Ware eines Auftrags mehrere MWST-Sätze hat. order_goods_ratio (Standard): Versand- oder Verpackungskosten werden nach den Nettobeträgen der Ware aufgeteilt, zu der sie gehören: der Ware des ganzen Auftrags, wenn die Kosten einmal verrechnet werden (sales_orders.shipping_billed_on = first_invoice, so wie die Auftragsbestätigung sie zeigt), der Ware der jeweiligen Rechnung, wenn jede Rechnung ihren Anteil verrechnet (each_invoice). normal_rate: die ganzen Kosten zum Normalsatz. Das frühere Verhalten (unter first_invoice nur die Ware der ersten Rechnung) war ein Fehler und wird nicht angeboten.',
    },
  },  // Lager round 3 (D01 §11, 25.11.2026): a Lieferschein reversal CANCELS its issue. A count frozen between the
  // issue and the reversal counted goods that never left and booked them as a surplus, so a cancellation would
  // add them a second time. `refuse` (default): the reversal is refused `counted_since_issue`. `allow`: it books.
  {
    key: 'sales_orders.reverse_after_count',
    schema: { type: 'enum', values: ['refuse', 'allow'] },
    default: 'refuse',
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'D03', label: { en: 'Sales orders', 'de-CH': 'Aufträge' } },
    label: { en: 'Reverse a delivery note after a count', 'de-CH': 'Lieferschein nach einer Inventur stornieren' },
    description: {
      en: 'refuse (default): a delivery note is not reversed once a committed count of its item and location was frozen on or after the delivery, because that count already booked the goods back. allow: it is reversed anyway.',
      'de-CH': 'refuse (Standard): Ein Lieferschein wird nicht storniert, wenn eine abgeschlossene Inventur seines Artikels am Lagerort am Liefertag oder später eingefroren wurde, denn sie hat die Ware schon zurückgebucht. allow: Er wird trotzdem storniert.',
    },
  },
  // D235 W1 (D03 US-D03.23, row ord-cancel-reason): the reasons the cancel dialog offers, separated by semicolons
  // (the bank.fee_texts shape). A reason stays optional (D204) and free text is accepted beside the list.
  {
    key: 'sales_orders.cancel_reasons',
    schema: { type: 'string', maxLength: 2000 },
    default: 'Kunde; Lieferengpass; Fehler; Anderes',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D03', label: { en: 'Sales orders', 'de-CH': 'Aufträge' } },
    label: { en: 'Reasons to cancel an order', 'de-CH': 'Gründe für einen Auftragsstorno' },
    description: {
      en: 'The reasons offered when an order is cancelled, separated by semicolons. A reason stays optional, and any other text can be typed.',
      'de-CH': 'Die Gründe, die beim Stornieren eines Auftrags zur Wahl stehen, durch Strichpunkte getrennt. Ein Grund bleibt freiwillig, und jeder andere Text lässt sich eintippen.',
    },
  },
  // D235 W4 (D03 US-D03.28, row ful-draft): how "Ausliefern" ships. `direct` (default, today): one step creates and
  // issues the Lieferschein. `draft_first`: it creates a draft (a pick list) and a second "Ausgeben" issues it. The
  // engine's two verbs are unchanged either way; posts nothing.
  {
    key: 'delivery_notes.issue_mode',
    schema: { type: 'enum', values: ['direct', 'draft_first'] },
    default: 'direct',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D03', label: { en: 'Sales orders', 'de-CH': 'Aufträge' } },
    label: { en: 'Deliver an order', 'de-CH': 'Auftrag ausliefern' },
    description: {
      en: 'direct (default): Deliver creates and issues the delivery note in one step. draft_first: Deliver creates a draft to pick from, and Issue ships it.',
      'de-CH': 'direct (Standard): «Ausliefern» erstellt und gibt den Lieferschein in einem Schritt aus. draft_first: «Ausliefern» erstellt einen Entwurf zum Rüsten, «Ausgeben» liefert ihn aus.',
    },
  },
  // D235 W4 (D03 US-D03.28, row ful-ship-policy): `partial` (default, today) ships what is on hand; `complete` ships
  // an order only in full, every open stock line from a location that covers it (`incomplete_delivery`). An order
  // may override it (`sales_order.ship_policy`). Moves stock only when a note is issued, as before; posts nothing.
  {
    key: 'delivery_notes.ship_policy',
    schema: { type: 'enum', values: ['partial', 'complete'] },
    default: 'partial',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D03', label: { en: 'Sales orders', 'de-CH': 'Aufträge' } },
    label: { en: 'Partial deliveries', 'de-CH': 'Teillieferungen' },
    description: {
      en: 'partial (default): an order ships what is on hand. complete: an order ships only in full. An order can set its own.',
      'de-CH': 'partial (Standard): Ein Auftrag liefert, was am Lager ist. complete: Ein Auftrag wird nur vollständig geliefert. Ein Auftrag kann es selbst festlegen.',
    },
  },
  // D235 W4 (D03 US-D03.31, row slip-prices): what a Lieferschein prints of the prices at its first render. `none`
  // (default, today): no prices. `net`: net unit prices, net amounts and a net total, never a VAT amount or
  // "inkl. MWST" (MWSTG Art. 27 Abs. 2). A filed note is never re-rendered, so the key changes later notes only.
  {
    key: 'delivery_notes.show_prices',
    schema: { type: 'enum', values: ['none', 'net'] },
    default: 'none',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D03', label: { en: 'Sales orders', 'de-CH': 'Aufträge' } },
    label: { en: 'Prices on the delivery note', 'de-CH': 'Preise auf dem Lieferschein' },
    description: {
      en: 'none (default): the delivery note shows no prices. net: net unit prices and a net total, never VAT.',
      'de-CH': 'none (Standard): Der Lieferschein zeigt keine Preise. net: Nettopreise und ein Total netto, nie MWST.',
    },
  },
  // D235 W4 (D03 US-D03.30, row ord-proforma): `off` (default, today): no Proforma. `on`: an order also renders as a
  // Proformarechnung (`sales_order_render.kind = proforma`), titled "keine Rechnung", without any VAT amount, filed
  // nowhere and posting nothing.
  {
    key: 'sales_orders.proforma',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D03', label: { en: 'Sales orders', 'de-CH': 'Aufträge' } },
    label: { en: 'Pro forma invoice', 'de-CH': 'Proformarechnung' },
    description: {
      en: 'off (default): no pro forma invoice. on: an order can also be printed as a pro forma invoice, marked "not an invoice" and without VAT.',
      'de-CH': 'off (Standard): keine Proformarechnung. on: Ein Auftrag lässt sich auch als Proformarechnung drucken, bezeichnet als «keine Rechnung» und ohne MWST.',
    },
  },
  // D235 W4 (D03 US-D03.29, row ful-notify): `off` (default, today): no delivery notice. `on`: `delivery_note_notify`
  // mails the issued, filed Lieferschein with its tracking number through Verkauf's send (P8 confirmation kept); the
  // Studio offers it after Ausliefern. Posts nothing.
  {
    key: 'delivery_notes.notify_customer',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D03', label: { en: 'Sales orders', 'de-CH': 'Aufträge' } },
    label: { en: 'Delivery notice to the customer', 'de-CH': 'Versandmeldung an den Kunden' },
    description: {
      en: 'off (default): no notice. on: after a delivery the customer can get the delivery note with the tracking number by mail.',
      'de-CH': 'off (Standard): keine Meldung. on: Nach dem Ausliefern erhält der Kunde den Lieferschein mit der Sendungsnummer per E-Mail.',
    },
  },
  // D235 W4 (D03 US-D03.35, row ful-hold): `off` (default, today): no hold exists. `on`: an order can be put on hold
  // with a reason (`sales_order_hold`), and while held it is not delivered or invoiced (`order_on_hold`) until a
  // release. A money key: it can stop an invoice.
  {
    key: 'sales_orders.allow_hold',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'D03', label: { en: 'Sales orders', 'de-CH': 'Aufträge' } },
    label: { en: 'Put orders on hold', 'de-CH': 'Aufträge anhalten' },
    description: {
      en: 'off (default): orders cannot be put on hold. on: an order can be put on hold with a reason; while held it is neither delivered nor invoiced until released.',
      'de-CH': 'off (Standard): Aufträge lassen sich nicht anhalten. on: Ein Auftrag lässt sich mit einem Grund anhalten; dann wird er weder geliefert noch verrechnet, bis er freigegeben ist.',
    },
  },
  // D235 W1 (D03 US-D03.34, row acct-accrual; owner decision 24.11.2026): the year-end Abgrenzung of goods delivered
  // by the closing date and not yet invoiced. `off` (default, today; OR Art. 958b Abs. 2 lets a small book skip it):
  // nothing is proposed. `propose`: the year-end read proposes one A38 accrual per order, net, which a person creates
  // and posts. The values mirror `recurring.year_end_accrual`. Money path, human only.
  {
    key: 'sales_orders.year_end_accrual',
    schema: { type: 'enum', values: ['off', 'propose'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'D03', label: { en: 'Sales orders', 'de-CH': 'Aufträge' } },
    label: { en: 'Year-end accrual for delivered, uninvoiced orders', 'de-CH': 'Abgrenzung gelieferter, nicht verrechneter Aufträge' },
    description: {
      en: 'off (default): nothing is proposed. propose: at the year end one Abgrenzung per order is proposed for what was delivered by the closing date and not yet invoiced, net, on the accrual account below; a person creates and posts it.',
      'de-CH': 'off (Standard): Es wird nichts vorgeschlagen. propose: Am Jahresende wird je Auftrag eine Abgrenzung für das bis zum Abschlusstag Gelieferte und noch nicht Verrechnete vorgeschlagen, netto, auf dem Abgrenzungskonto unten; du legst sie an und buchst sie.',
    },
  },
  // D235 W1 (D03 US-D03.34, owner decision 24.11.2026): the balance-sheet account that Abgrenzung debits. `1300`
  // (Aktive Rechnungsabgrenzungen, A38's own account) by default; the value must name an ACTIVE asset account of this
  // workspace (`invalid_account`, checked in `settings.ts`). Money path, human only.
  {
    key: 'sales_orders.year_end_accrual_account',
    schema: { type: 'string', maxLength: 10 },
    default: '1300',
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'D03', label: { en: 'Sales orders', 'de-CH': 'Aufträge' } },
    label: { en: 'Accrual account for delivered, uninvoiced orders', 'de-CH': 'Abgrenzungskonto für gelieferte, nicht verrechnete Aufträge' },
    description: {
      en: 'The asset account number the year-end Abgrenzung of delivered, uninvoiced orders debits. 1300 by default.',
      'de-CH': 'Die Nummer des Aktivkontos, das die Abgrenzung gelieferter, nicht verrechneter Aufträge am Jahresende belastet. Standard: 1300.',
    },
  },
  // A11 US-A11.14: the reminder of an invoice issued WITHOUT a payment part has no frozen account. `none` (the
  // default for a new workspace): the reminder carries no payment part for it. `current`: today's account, one
  // audit row per reminder item. U3: every workspace that exists when the book migrates keeps `current`
  // (generation 22). Drafts under `dun`, the family the reminder itself uses.
  {
    key: 'dunning.frozen_null_account',
    schema: { type: 'enum', values: ['none', 'current'] },
    default: 'none',
    owningCapability: 'manage_settings',
    dialCapability: 'dun',
    humanOnly: true,
    area: { id: 'A15', label: { en: 'Dunning', 'de-CH': 'Mahnwesen' } },
    label: { en: 'Reminder of an invoice without a payment part', 'de-CH': 'Mahnung einer Rechnung ohne Zahlteil' },
    description: {
      en: "none (default): the reminder carries no payment part for an invoice that was issued without one. current: it asks for payment into today's account, recorded in the audit log.",
      'de-CH': 'none (Standard): Die Mahnung trägt keinen Zahlteil für eine Rechnung, die ohne ausgestellt wurde. current: Sie bittet um Zahlung auf das Konto von heute, festgehalten im Protokoll.',
    },
  },
  // D251 decision 2 (`../dunning/pdf.ts`, `reminderAccountAtIssue`): the reminder of an invoice issued before S1a
  // (`legacy_live`, no frozen account of its own). Read ONCE, at `issue_dunning_run`, and stored with the run's item
  // with the account: every later read and send of that run follows the stored mode, and a change here only
  // reaches runs issued afterwards. `freeze` (default): the account (the company IBAN the reminder's party snapshot
  // froze, or where that QR-IBAN cannot carry the run's non-CHF bill from the v2.4 cutover the mapped or the one
  // account in the item's currency, D251 decision 1 under `invoices.currency_account_fallback`) is resolved once and
  // frozen on the item, or the reason there is none. `profile_only`: the company IBAN the party snapshot froze, the
  // behaviour before D251. Money path: it decides which account a customer pays into. No pin (D251): the default
  // only gives a payment part where none was possible and freezes what a reprint shows. `live_audited` was dropped
  // by the owner's revision of D251 (an IBAN cannot be kept in the hash-chained audit log).
  {
    key: 'dunning.legacy_reminder_account',
    schema: { type: 'enum', values: ['freeze', 'profile_only'] },
    default: 'freeze',
    owningCapability: 'manage_settings',
    dialCapability: 'dun',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'A15', label: { en: 'Dunning', 'de-CH': 'Mahnwesen' } },
    label: { en: 'Account on a reminder of an older invoice', 'de-CH': 'Konto auf der Mahnung einer älteren Rechnung' },
    description: {
      en: 'For an invoice issued before the freeze. freeze (default): the account is fixed when the reminder run is issued, and every reprint and send names it until an unsent letter is re-issued; from 14.11.2026, where the QR-IBAN of the company profile cannot carry a EUR reminder, your mapped or only account in EUR. profile_only: the IBAN of the company profile only, as fixed with the reminder. A run keeps the value it was issued with.',
      'de-CH': 'Für eine Rechnung von vor der Festschreibung. freeze (Standard): Das Konto wird beim Ausstellen des Mahnlaufs festgehalten, jeder Nachdruck und Versand nennt es, bis ein nicht versandter Brief neu ausgestellt wird; ab 14.11.2026, wo die QR-IBAN aus dem Firmenprofil eine Mahnung in EUR nicht tragen kann, dein zugeordnetes oder einziges Konto in EUR. profile_only: nur die IBAN aus dem Firmenprofil, wie sie mit der Mahnung festgehalten wurde. Ein Mahnlauf behält den Wert, mit dem er ausgestellt wurde.',
    },
  },
  // D251 decision 3 (`../dunning/pdf.ts`, `reminderAccountAtIssue`): the reminder of a FROZEN (S1a) invoice whose
  // frozen account is a QR-IBAN on a non-CHF bill, on a letter dated from the SIX IG v2.4 cutover (14.11.2026), where
  // that account can no longer carry the reminder's bill (the mode is stored whatever the run date; a re-issue
  // resolves it again on the re-issued letter's date). Read ONCE, at `issue_dunning_run`, and stored with the
  // run's item: a change here only reaches runs issued afterwards. `currency_account` (default): the reminder is a
  // new bill and names the account D251 decision 1 names (the mapped account for the currency, else the one account
  // in it, under `invoices.currency_account_fallback`), frozen on the item with a SCOR reference from the invoice
  // number, which A14 matches to the invoice; the invoice keeps its v2.3 bill. `frozen`: D232's one source, no
  // payment part after the cutover. Money path, no pin (D251).
  {
    key: 'dunning.reminder_account_after_cutover',
    schema: { type: 'enum', values: ['currency_account', 'frozen'] },
    default: 'currency_account',
    owningCapability: 'manage_settings',
    dialCapability: 'dun',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'A15', label: { en: 'Dunning', 'de-CH': 'Mahnwesen' } },
    label: { en: 'Reminder of a EUR invoice on a QR-IBAN', 'de-CH': 'Mahnung einer EUR-Rechnung auf QR-IBAN' },
    description: {
      en: 'From 14.11.2026 a QR-IBAN carries CHF only. For an invoice issued in EUR on a QR-IBAN: currency_account (default): the reminder names your mapped or only account in EUR, fixed when the reminder run is issued until an unsent letter is re-issued; the invoice keeps its own bill. frozen: the account of the invoice only, so the reminder has no payment part. A run keeps the value it was issued with.',
      'de-CH': 'Ab 14.11.2026 trägt eine QR-IBAN nur CHF. Für eine Rechnung in EUR auf einer QR-IBAN: currency_account (Standard): Die Mahnung nennt dein zugeordnetes oder einziges Konto in EUR, festgehalten beim Ausstellen des Mahnlaufs, bis ein nicht versandter Brief neu ausgestellt wird; die Rechnung behält ihren Zahlteil. frozen: nur das Konto der Rechnung, die Mahnung hat also keinen Zahlteil. Ein Mahnlauf behält den Wert, mit dem er ausgestellt wurde.',
    },
  },
  // A10 US-A10.16: issue renders the invoice PDF once and stores it (an E00 file linked to the invoice, retained
  // 10 years), so every send and download hands out the bytes that left. Off: the PDF is drawn from the frozen
  // snapshot on every read, never from live data. Read at issue only. Not money path: either way the same frozen
  // content is served.
  {
    key: 'documents.archive_pdf',
    schema: { type: 'boolean' },
    default: true,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'A10', label: { en: 'Documents', 'de-CH': 'Belege' } },
    label: { en: 'Store the issued PDF', 'de-CH': 'Ausgestelltes PDF ablegen' },
    description: {
      en: 'On (default): the PDF of an issued invoice is stored once at issue and every send or download hands out exactly those bytes. Off: it is drawn again from what was frozen at issue.',
      'de-CH': 'Ein (Standard): Das PDF einer ausgestellten Rechnung wird beim Ausstellen einmal abgelegt, und jeder Versand und Download gibt genau diese Bytes heraus. Aus: Es wird jedes Mal neu aus dem gezeichnet, was beim Ausstellen festgehalten wurde.',
    },
  },
  // --- D00, the item catalog on a sales line (S1, US-D00.7) ---------------------------------------
  // What a line filled from an item (`fillFromItem: true`, the one filler `sales/lineFill.ts`) takes from it.
  // `all` (default): price, VAT code and text. `price_and_vat`: the text stays as typed. `name_only`: only the
  // text; the line must state its price (`price_required`) and, while VAT-registered, its code
  // (`tax_code_required`). A line without the flag is written as before under every value. MONEY PATH (it
  // decides the price and the VAT code an invoice carries): human-only, drafted under `issue` on the dial.
  {
    key: 'items.line.fill',
    schema: { type: 'enum', values: ['all', 'price_and_vat', 'name_only'] },
    default: 'all',
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    humanOnly: true,
    area: { id: 'D00', label: { en: 'Items', 'de-CH': 'Artikel' } },
    label: { en: 'What picking an item fills', 'de-CH': 'Was die Artikelwahl ausfüllt' },
    description: {
      en: 'all (default): price, VAT code and text come from the item. price_and_vat: price and VAT code; the text stays as typed. name_only: only the text; you state price and VAT code yourself.',
      'de-CH': 'all (Standard): Preis, MWST-Code und Text kommen vom Artikel. price_and_vat: Preis und MWST-Code; der Text bleibt, wie du ihn schreibst. name_only: nur der Text; Preis und MWST-Code gibst du selbst an.',
    },
  },
  // Which item text a filled line takes as its description. Wording only, never a figure: not money path.
  {
    key: 'items.line.text_source',
    schema: { type: 'enum', values: ['description', 'name', 'name_and_description'] },
    default: 'description',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D00', label: { en: 'Items', 'de-CH': 'Artikel' } },
    label: { en: 'Line text from the item', 'de-CH': 'Positionstext vom Artikel' },
    description: {
      en: 'description (default): the item\'s sales text, else its name. name: the name only. name_and_description: the name, then the sales text on the next line.',
      'de-CH': 'description (Standard): der Verkaufstext des Artikels, sonst sein Name. name: nur der Name. name_and_description: der Name, darunter der Verkaufstext.',
    },
  },
  // D00 S5a (US-D00.23): the most items one bulk act may change. A size cap: every change is still checked like a
  // single write and recorded in the act; more items than this are refused `bulk_too_large` (split the selection).
  {
    key: 'items.bulk.max',
    schema: { type: 'integer', min: 1, max: 5000, unit: 'items' },
    default: 1000,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D00', label: { en: 'Items', 'de-CH': 'Artikel' } },
    label: { en: 'Most items in one bulk change', 'de-CH': 'Höchstzahl Artikel in einer Sammeländerung' },
    description: {
      en: 'How many items one bulk change (VAT code, revenue account, category, archive) may cover. More is refused; split the selection.',
      'de-CH': 'Wie viele Artikel eine Sammeländerung (MWST-Code, Ertragskonto, Kategorie, Archivieren) umfassen darf. Mehr wird abgelehnt; teile die Auswahl auf.',
    },
  },
  // D00 S6 (US-D00.24): how a catalog import matches, treats a blank cell and an unknown category, and how long its
  // preview is kept. Each is the person's choice for their file; MONEY PATH for the three that decide which item a
  // row writes and what a blank does, so they are human-only and drafted under issue on the dial (the items.line.fill
  // precedent: the settings dial type names the posting families only).
  {
    key: 'items.import.match',
    schema: { type: 'enum', values: ['sku', 'sku_then_name'] },
    default: 'sku',
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    humanOnly: true,
    area: { id: 'D00', label: { en: 'Items', 'de-CH': 'Artikel' } },
    label: { en: 'How an import finds the item', 'de-CH': 'Wie ein Import den Artikel findet' },
    description: {
      en: 'sku (default): by Artikelnummer only; a row without one creates an item. sku_then_name: a row without an Artikelnummer matches by exact name; two items with that name refuse the row.',
      'de-CH': 'sku (Standard): nur über die Artikelnummer; eine Zeile ohne Nummer legt einen Artikel an. sku_then_name: eine Zeile ohne Artikelnummer findet den Artikel über den genauen Namen; tragen zwei Artikel diesen Namen, wird die Zeile abgelehnt.',
    },
  },
  {
    key: 'items.import.blank_cell',
    schema: { type: 'enum', values: ['keep', 'clear'] },
    default: 'keep',
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    humanOnly: true,
    area: { id: 'D00', label: { en: 'Items', 'de-CH': 'Artikel' } },
    label: { en: 'An empty cell in an import', 'de-CH': 'Eine leere Zelle im Import' },
    description: {
      en: 'keep (default): an empty cell keeps the stored value. clear: it clears a text field; a price, VAT code or account clears only with #leer.',
      'de-CH': 'keep (Standard): eine leere Zelle behält den gespeicherten Wert. clear: sie leert ein Textfeld; Preis, MWST-Code oder Konto leert nur #leer.',
    },
  },
  {
    key: 'items.import.unknown_category',
    schema: { type: 'enum', values: ['refuse', 'create'] },
    default: 'refuse',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D00', label: { en: 'Items', 'de-CH': 'Artikel' } },
    label: { en: 'An unknown category in an import', 'de-CH': 'Eine unbekannte Kategorie im Import' },
    description: {
      en: 'refuse (default): the row is refused with its reason. create: the category is created when the import is applied.',
      'de-CH': 'refuse (Standard): die Zeile wird mit Grund abgelehnt. create: die Kategorie wird beim Übernehmen angelegt.',
    },
  },
  {
    key: 'items.import.preview_hours',
    schema: { type: 'integer', min: 1, max: 168 },
    default: 24,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D00', label: { en: 'Items', 'de-CH': 'Artikel' } },
    label: { en: 'How long an import preview stays', 'de-CH': 'Wie lange eine Importvorschau gilt' },
    description: {
      en: 'Hours a checked import file can still be applied. After that, check the file again.',
      'de-CH': 'Stunden, in denen eine geprüfte Importdatei noch übernommen werden kann. Danach prüfe die Datei erneut.',
    },
  },
  // --- J02, the stock ledger (Lager benchmark, 24.11.2026) ------------------------------------------
  // lg-use-cost-snapshot (decision e5): an inbound movement that names no unit cost. Read at write time by
  // the one chokepoint `inboundUnitCost` (J02 `inventoryMove`, D01 `recordStockMove`). Before this row D01
  // valued such a movement at the item's cost at READ time and J03 at 0, so no prior value exists to pin:
  // the default is the decided rule. Money path (it sets the value J03 and J06 carry), human only.
  // Lager round 5 (25.11.2026, D172): the inventory control account J06 posts the valuation to, and the account
  // whose GL balance is the posted figure before any J06 run (`postedInventoryBaseline`, read by
  // `stock_valuation_report`). Before this row both read the KMU default 1200 hard-coded; a per-run
  // `inventoryAccountId` still wins for that run. Money path (it names the account J06 books), human only.
  {
    key: 'inventory.control_account',
    schema: { type: 'string', maxLength: 10 },
    default: '1200',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'J06', label: { en: 'Stock', 'de-CH': 'Lager' } },
    label: { en: 'Inventory account', 'de-CH': 'Konto für den Lagerbestand' },
    description: {
      en: 'The account number the inventory valuation is posted to (default 1200 Vorräte Handelswaren). Before the first posted valuation, its balance is the inventory value the books already hold.',
      'de-CH': 'Die Kontonummer, auf die die Lagerbewertung gebucht wird (Standard 1200 Vorräte Handelswaren). Vor der ersten gebuchten Bewertung gilt sein Saldo als der Lagerwert, den die Buchhaltung schon führt.',
    },
  },
  {
    key: 'stock.missing_cost',
    schema: { type: 'enum', values: ['item_cost', 'refuse'] },
    default: 'item_cost',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'J02', label: { en: 'Stock', 'de-CH': 'Lager' } },
    label: { en: 'Stock received without a cost', 'de-CH': 'Wareneingang ohne Einstandspreis' },
    description: {
      en: "item_cost (default): the item's cost price at booking time is stored on the movement, so a later price change never moves a past value. refuse: the movement needs its own cost.",
      'de-CH': 'item_cost (Standard): Der Einstandspreis des Artikels beim Buchen wird auf der Bewegung festgehalten, eine spätere Preisänderung ändert keinen früheren Wert. refuse: Die Bewegung braucht einen eigenen Einstandspreis.',
    },
  },
  // lg-lot-expiry (decision e9): an issue of a held lot, an expired lot or a lot past its expiry date on the
  // movement's date. Read by `lotIssueWarning`'s caller in J02 `inventoryMove`. Before this row such a lot
  // was issued without a word; `warn` books it as before and only adds the warning. Quantity only, no money.
  {
    key: 'stock.expired_lot',
    schema: { type: 'enum', values: ['warn', 'block'] },
    default: 'warn',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'J01', label: { en: 'Stock', 'de-CH': 'Lager' } },
    label: { en: 'Issuing an expired or held lot', 'de-CH': 'Abgelaufene oder gesperrte Charge ausbuchen' },
    description: {
      en: 'warn (default): the issue is booked and names the lot. block: the issue is refused; scrap and transfers stay possible.',
      'de-CH': 'warn (Standard): Die Ausbuchung wird gebucht und nennt die Charge. block: Die Ausbuchung wird abgelehnt; Entsorgung und Umlagerung bleiben möglich.',
    },
  },
  // --- O00, What's new (D199) ---------------------------------------------------------------------
  // Display choices of the release notes. Neither changes what money does.
  {
    key: 'releases.whats_new_toast',
    schema: { type: 'boolean' },
    default: true,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'O00', label: { en: 'Updates', 'de-CH': 'Updates' } },
    label: { en: "Show What's new after an update", 'de-CH': 'Neuigkeiten nach einem Update zeigen' },
    description: {
      en: "After TILL updates, show a short note with a What's new button once. The notes stay in the menu either way.",
      'de-CH': 'Nach einem Update einmal einen kurzen Hinweis mit Neuigkeiten zeigen. Im Menü bleiben sie so oder so.',
    },
  },
  {
    key: 'releases.whats_new_versions',
    schema: { type: 'integer', min: 1, max: 20, unit: 'items' },
    default: 10,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'O00', label: { en: 'Updates', 'de-CH': 'Updates' } },
    label: { en: 'Versions in the notes', 'de-CH': 'Versionen in den Neuigkeiten' },
    description: {
      en: 'How many versions the notes list shows. Older versions are on tillbooks.ch/changelog.',
      'de-CH': 'Wie viele Versionen die Neuigkeiten zeigen. Ältere stehen auf tillbooks.ch/changelog.',
    },
  },
  // O01 small notice (owner, 15.12.2026): whether TILL may ask npm once a day for a newer version. `ask` (default)
  // and `off` send nothing; the Studio asks once on the first start and writes `on` or `off`. Human-only (it opens
  // an outbound request) and not portable (per workspace, and the configuration package leaves it out: it is about the network, not the books).
  {
    key: 'releases.update_check',
    schema: { type: 'enum', values: ['ask', 'on', 'off'] },
    default: 'ask',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'O00', label: { en: 'Updates', 'de-CH': 'Updates' } },
    label: { en: 'Look for new versions', 'de-CH': 'Nach neuen Versionen suchen' },
    description: {
      en: 'on: TILL asks the npm registry whether a newer version is out, once a day or as releases.update_interval says. ask (default): the Studio asks once. off: TILL never asks.',
      'de-CH': 'on: TILL fragt bei npm nach, ob es eine neuere Version gibt, einmal am Tag oder wie releases.update_interval sagt. ask (Standard): Das Studio fragt einmal. off: TILL fragt nie.',
    },
    humanOnly: true,
    portable: 'computer',
  },
  // D276 (owner, 16.12.2026, the update notice in the menu foot): how often a running TILL asks npm again while the
  // check is on, so a version published while TILL runs shows without a restart. Not portable for the same reason.
  // Human-only like releases.update_check (critic S2): it sets how often that outbound request leaves the machine, so
  // an agent's change is a Vorschlag a person approves.
  {
    key: 'releases.update_interval',
    schema: { type: 'enum', values: ['daily', '6h', 'weekly'] },
    default: 'daily',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'O00', label: { en: 'Updates', 'de-CH': 'Updates' } },
    label: { en: 'How often to look', 'de-CH': 'Wie oft suchen' },
    description: {
      en: 'While the search is on, how often TILL asks npm again while it runs. daily (default), 6h or weekly.',
      'de-CH': 'Solange die Suche an ist: wie oft TILL während des Betriebs wieder bei npm nachfragt. daily (Standard), 6h oder weekly.',
    },
    humanOnly: true,
    portable: 'computer',
  },
  // --- P00, the shop module (D229, §6b) ------------------------------------------------------------
  // Off by default and separately: the module (shop.enabled) and its writes to the shop (shop.push.allowed,
  // human-only: a person opens the outward write). The money-path keys (what is sold or at what price) are
  // declared moneyPath; nothing in the module posts.
  {
    key: 'shop.enabled',
    schema: { type: 'enum', values: ['on', 'off'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'P00', label: { en: 'Shop', 'de-CH': 'Shop' } },
    label: { en: 'Shop module', 'de-CH': 'Shop-Modul' },
    description: {
      en: 'off (default): the shop module is switched off; its verbs answer module_disabled. on: the module connects to Shopify and keeps the shop data of your items.',
      'de-CH': 'off (Standard): Das Shop-Modul ist ausgeschaltet; seine Befehle antworten module_disabled. on: Das Modul verbindet sich mit Shopify und führt die Shop-Daten deiner Artikel.',
    },
  },
  {
    key: 'shop.push.allowed',
    schema: { type: 'enum', values: ['on', 'off'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'P00', label: { en: 'Shop', 'de-CH': 'Shop' } },
    label: { en: 'Writes to the shop', 'de-CH': 'Schreiben in den Shop' },
    description: {
      en: 'off (default): the module only reads and previews, and the app needs no write scope. on: a person may push the catalog to the shop. Only a person can change this.',
      'de-CH': 'off (Standard): Das Modul liest nur und zeigt Vorschauen, und die App braucht keine Schreibrechte. on: Eine Person darf den Katalog in den Shop übertragen. Nur eine Person kann das ändern.',
    },
  },
  {
    key: 'shop.languages',
    schema: { type: 'string', maxLength: 20 },
    default: 'de',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'P00', label: { en: 'Shop', 'de-CH': 'Shop' } },
    label: { en: 'Shop languages', 'de-CH': 'Shop-Sprachen' },
    description: {
      en: 'The languages the shop texts are kept in, comma separated (de, fr, it, en); the first is sent to the shop. Default: de.',
      'de-CH': 'Die Sprachen der Shop-Texte, durch Komma getrennt (de, fr, it, en); die erste geht an den Shop. Standard: de.',
    },
  },
  {
    key: 'shop.push.scope',
    schema: { type: 'string', maxLength: 140 },
    default: 'tagged',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    moneyPath: true,
    area: { id: 'P00', label: { en: 'Shop', 'de-CH': 'Shop' } },
    label: { en: 'Which items go to the shop', 'de-CH': 'Welche Artikel in den Shop gehen' },
    description: {
      en: 'tagged (default): the items with shop data. all_active: every active item. saved_view:<id>: the items a saved view on items lists.',
      'de-CH': 'tagged (Standard): die Artikel mit Shop-Daten. all_active: alle aktiven Artikel. saved_view:<id>: die Artikel einer gespeicherten Ansicht auf Artikel.',
    },
  },
  {
    key: 'shop.push.net_store',
    schema: { type: 'enum', values: ['refuse', 'push_net'] },
    default: 'refuse',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    moneyPath: true,
    area: { id: 'P00', label: { en: 'Shop', 'de-CH': 'Shop' } },
    label: { en: 'Store without prices incl. VAT', 'de-CH': 'Shop ohne Preise inkl. MWST' },
    description: {
      en: 'refuse (default): pushes refuse while the store does not show prices including VAT (PBV). push_net: push net prices to such a store.',
      'de-CH': 'refuse (Standard): Übertragungen verweigern, solange der Shop keine Preise inklusive MWST zeigt (PBV). push_net: Nettopreise an einen solchen Shop übertragen.',
    },
  },
  {
    key: 'shop.push.on_archive',
    schema: { type: 'enum', values: ['archive', 'draft', 'delete'] },
    default: 'archive',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    // Security review (23.11.2026): `delete` turns a push into a deletion in the merchant's store, so only a
    // person chooses it; the preview names each such item `delete`.
    humanOnly: true,
    area: { id: 'P00', label: { en: 'Shop', 'de-CH': 'Shop' } },
    label: { en: 'Archived items in the shop', 'de-CH': 'Archivierte Artikel im Shop' },
    description: {
      en: 'archive (default): an archived item becomes an archived product in the shop. draft: it becomes a draft. delete: the product is deleted in the shop.',
      'de-CH': 'archive (Standard): Ein archivierter Artikel wird im Shop zum archivierten Produkt. draft: Er wird zum Entwurf. delete: Das Produkt wird im Shop gelöscht.',
    },
  },
  {
    key: 'shop.price.source',
    schema: { type: 'string', maxLength: 140 },
    default: 'base',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    moneyPath: true,
    area: { id: 'P00', label: { en: 'Shop', 'de-CH': 'Shop' } },
    label: { en: 'Shop price source', 'de-CH': 'Quelle des Shop-Preises' },
    description: {
      en: 'base (default): the item sales price. price_list:<id>: the price of that price list, else the sales price. VAT is added by the item VAT code on the push day.',
      'de-CH': 'base (Standard): der Verkaufspreis des Artikels. price_list:<id>: der Preis dieser Preisliste, sonst der Verkaufspreis. Die MWST kommt nach dem MWST-Code des Artikels am Übertragungstag dazu.',
    },
  },
  {
    key: 'shop.shopify.vat_overrides',
    schema: { type: 'enum', values: ['collections', 'off'] },
    default: 'collections',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    moneyPath: true,
    area: { id: 'P00', label: { en: 'Shop', 'de-CH': 'Shop' } },
    label: { en: 'Reduced VAT rates in Shopify', 'de-CH': 'Reduzierte MWST-Sätze in Shopify' },
    description: {
      en: 'collections (default): items at the reduced or the accommodation rate join a collection per rate, on which you set the tax override in Shopify once. off: no such collections.',
      'de-CH': 'collections (Standard): Artikel zum reduzierten Satz oder zum Beherbergungssatz kommen in eine Sammlung pro Satz, auf der du in Shopify einmal die Steuer-Ausnahme setzt. off: keine solchen Sammlungen.',
    },
  },
  {
    key: 'shop.stock.sync',
    schema: { type: 'enum', values: ['off', 'push'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'P00', label: { en: 'Shop', 'de-CH': 'Shop' } },
    label: { en: 'Stock to the shop', 'de-CH': 'Bestand an den Shop' },
    description: {
      en: 'off (default): no stock is sent and the app needs no inventory scope. push: the inventory scopes are asked for; sending stock is a later step.',
      'de-CH': 'off (Standard): Kein Bestand wird gesendet, und die App braucht keine Lager-Berechtigung. push: Die Lager-Berechtigungen werden verlangt; das Senden folgt in einem späteren Schritt.',
    },
  },
  {
    key: 'shop.retention.after_disconnect_days',
    schema: { type: 'integer', min: 0, max: 30, unit: 'days' },
    default: 30,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'P00', label: { en: 'Shop', 'de-CH': 'Shop' } },
    label: { en: 'Keep shop ids after a disconnect', 'de-CH': 'Shop-IDs nach dem Trennen behalten' },
    description: {
      en: 'How many days after a disconnect TILL keeps the shop ids and digests of the channel (at most 30, Shopify API Terms). Push records stay.',
      'de-CH': 'Wie viele Tage nach dem Trennen TILL die Shop-IDs und Prüfsummen des Kanals behält (höchstens 30, API-Bedingungen von Shopify). Die Übertragungsprotokolle bleiben.',
    },
  },
  // Critic F2 (23.11.2026): productSet replaces lists in full, so what the merchant added in the shop is kept unless a
  // person chooses otherwise; `remove` deletes in the merchant's store, so only a person sets it.
  {
    key: 'shop.push.remote_extras',
    schema: { type: 'enum', values: ['keep', 'remove'] },
    default: 'keep',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    humanOnly: true,
    area: { id: 'P00', label: { en: 'Shop', 'de-CH': 'Shop' } },
    label: { en: 'Variants and files added in the shop', 'de-CH': 'Im Shop ergänzte Varianten und Dateien' },
    description: {
      en: 'keep (default): variants and files the merchant added in the shop stay when TILL pushes the product. remove: the push deletes them; the preview names each one first. Only a person can change this.',
      'de-CH': 'keep (Standard): Varianten und Dateien, die im Shop dazukamen, bleiben, wenn TILL das Produkt überträgt. remove: Die Übertragung löscht sie; die Vorschau nennt jede vorher. Nur eine Person kann das ändern.',
    },
  },
  // Security review (23.11.2026): a product text may be written by an agent and is shown on a public storefront.
  {
    key: 'shop.push.body_html',
    schema: { type: 'enum', values: ['sanitize', 'plain_text'] },
    default: 'sanitize',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'P00', label: { en: 'Shop', 'de-CH': 'Shop' } },
    label: { en: 'Product text in the shop', 'de-CH': 'Produkttext im Shop' },
    description: {
      en: 'sanitize (default): the product text keeps paragraphs, line breaks, bold, italic, lists, headings and safe links; everything else, scripts first, is removed. plain_text: only the text goes to the shop.',
      'de-CH': 'sanitize (Standard): Der Produkttext behält Absätze, Zeilenumbrüche, fett, kursiv, Listen, Titel und sichere Links; alles andere, zuerst Skripte, wird entfernt. plain_text: Nur der Text geht an den Shop.',
    },
  },
  // Shop read egress (16.12.2026, the D276 class): READ verbs open to an agent reach the store, shop_status (the
  // app's scopes), shop_taxonomy_search and shop_push_preview. These keys bound how often. Human-only like releases.update_check:
  // each sets how often an outbound request leaves the machine, so an agent's change is a Vorschlag a person approves.
  // Not portable: they are about this computer's network, not the books.
  {
    key: 'shop.scope_check_interval',
    schema: { type: 'enum', values: ['daily', '6h', 'weekly'] },
    default: 'daily',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    humanOnly: true,
    portable: 'computer',
    area: { id: 'P00', label: { en: 'Shop', 'de-CH': 'Shop' } },
    label: { en: 'How often to check the app scopes', 'de-CH': 'Wie oft die App-Berechtigungen prüfen' },
    description: {
      en: 'How often the shop status asks the store which scopes your app holds. daily (default), 6h or weekly. In between it answers what it last heard; a person can ask again at once. Each running TILL counts apart. Only a person can change this.',
      'de-CH': 'Wie oft der Shop-Status beim Shop nachfragt, welche Berechtigungen deine App hat. daily (Standard), 6h oder weekly. Dazwischen antwortet er mit dem letzten Stand; eine Person kann sofort neu fragen. Jedes laufende TILL zählt für sich. Nur eine Person kann das ändern.',
    },
  },
  // Critic finding 3 (16.12.2026): a FAILED scope question is kept only this long, not the whole interval, so one
  // timeout does not show "scope unknown" for a day. 5 minutes by default: a Shopify timeout or throttle is usually
  // over within a minute or two, and an agent loop against a store that stays down still sends at most 12 requests
  // an hour per running TILL. At most 60, below the shortest interval (6h). A person's refresh asks at once anyway.
  {
    key: 'shop.scope_check_retry_minutes',
    schema: { type: 'integer', min: 1, max: 60 },
    default: 5,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    humanOnly: true,
    portable: 'computer',
    area: { id: 'P00', label: { en: 'Shop', 'de-CH': 'Shop' } },
    label: { en: 'Retry a failed scope check after', 'de-CH': 'Fehlgeschlagene Berechtigungsprüfung wiederholen nach' },
    description: {
      en: 'How many minutes TILL waits before it asks the store again for the app scopes when the last question failed. Default: 5. A good answer is kept for the whole check interval. Only a person can change this.',
      'de-CH': 'Wie viele Minuten TILL wartet, bis es den Shop nochmals nach den App-Berechtigungen fragt, wenn die letzte Frage fehlschlug. Standard: 5. Eine gute Antwort gilt das ganze Prüfintervall. Nur eine Person kann das ändern.',
    },
  },
  {
    key: 'shop.taxonomy.cache_days',
    schema: { type: 'integer', min: 1, max: 90, unit: 'days' },
    default: 7,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    humanOnly: true,
    portable: 'computer',
    area: { id: 'P00', label: { en: 'Shop', 'de-CH': 'Shop' } },
    label: { en: 'Keep category search answers', 'de-CH': 'Antworten der Kategoriesuche behalten' },
    description: {
      en: 'How many days TILL keeps the answer to a category search and gives it again without asking Shopify. Default: 7. Shopify changes its categories at most once a quarter. Only a person can change this.',
      'de-CH': 'Wie viele Tage TILL die Antwort einer Kategoriesuche behält und sie wieder gibt, ohne Shopify zu fragen. Standard: 7. Shopify ändert seine Kategorien höchstens einmal im Quartal. Nur eine Person kann das ändern.',
    },
  },
  {
    key: 'shop.taxonomy.agent_searches_per_hour',
    schema: { type: 'integer', min: 0, max: 120, unit: 'items' },
    default: 30,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    humanOnly: true,
    portable: 'computer',
    area: { id: 'P00', label: { en: 'Shop', 'de-CH': 'Shop' } },
    label: { en: 'Category searches per hour for an agent', 'de-CH': 'Kategoriesuchen pro Stunde für einen Agenten' },
    description: {
      en: 'How many new category searches an agent may send to Shopify per hour, per agent seat and running TILL. Default: 30. 0: an agent gets only answers TILL already kept. Your own searches have no cap. Only a person can change this.',
      'de-CH': 'Wie viele neue Kategoriesuchen ein Agent pro Stunde an Shopify schicken darf, pro Agentensitz und laufendem TILL. Standard: 30. 0: Ein Agent bekommt nur Antworten, die TILL schon behalten hat. Deine eigenen Suchen haben keine Grenze. Nur eine Person kann das ändern.',
    },
  },
  {
    key: 'shop.preview.store_read_minutes',
    schema: { type: 'integer', min: 1, max: 60 },
    default: 10,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    humanOnly: true,
    portable: 'computer',
    area: { id: 'P00', label: { en: 'Shop', 'de-CH': 'Shop' } },
    label: { en: 'Keep what a preview read in the shop', 'de-CH': 'Was eine Vorschau im Shop las, behalten' },
    description: {
      en: 'How many minutes TILL keeps what a push preview read in the shop, so a second preview reads no product again. Default: 10. A push always reads the shop afresh and forgets what this running TILL kept. Only a person can change this.',
      'de-CH': 'Wie viele Minuten TILL behält, was eine Vorschau im Shop gelesen hat, damit eine zweite Vorschau kein Produkt nochmals liest. Standard: 10. Eine Übertragung liest den Shop immer neu und vergisst, was dieses laufende TILL behalten hat. Nur eine Person kann das ändern.',
    },
  },
  {
    key: 'shop.preview.agent_previews_per_hour',
    schema: { type: 'integer', min: 0, max: 120, unit: 'items' },
    default: 20,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    humanOnly: true,
    portable: 'computer',
    area: { id: 'P00', label: { en: 'Shop', 'de-CH': 'Shop' } },
    label: { en: 'Previews per hour for an agent', 'de-CH': 'Vorschauen pro Stunde für einen Agenten' },
    description: {
      en: 'How many push previews that read the shop anew an agent may run per hour, per agent seat and running TILL. Default: 20. 0: an agent gets only previews TILL can answer from what it kept. Your own previews have no cap. Only a person can change this.',
      'de-CH': 'Wie viele Vorschauen, die den Shop neu lesen, ein Agent pro Stunde machen darf, pro Agentensitz und laufendem TILL. Standard: 20. 0: Ein Agent bekommt nur Vorschauen, die TILL aus dem Behaltenen beantworten kann. Deine eigenen Vorschauen haben keine Grenze. Nur eine Person kann das ändern.',
    },
  },
  // D234 W0 (B04 US-B04.12): time worked inside a Mandat's period but approved after that period was billed.
  // `next_period` (default): it draws into the next open period as a Nachtrag (its draw names the period it was
  // worked in), and B02 never offers it at the hourly rate while the Mandat runs. `hourly`: it becomes billable
  // by the hour through B02. No stored use before this key, so the default is free (U3). Money path, human only.
  {
    key: 'retainers.late_time',
    schema: { type: 'enum', values: ['next_period', 'hourly'] },
    default: 'next_period',
    owningCapability: 'retainer.manage',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'B04', label: { en: 'Retainers', 'de-CH': 'Mandate' } },
    label: { en: 'Time approved after its period was billed', 'de-CH': 'Zeit, die nach der Abrechnung ihrer Periode freigegeben wird' },
    description: {
      en: 'next_period (default): the time goes onto the next Mandat invoice as an addition, inside that period\'s hours. hourly: it is billed by the hour like any other time. Once the Mandat has ended, such time is always billed by the hour.',
      'de-CH': 'next_period (Standard): Die Zeit kommt als Nachtrag auf die nächste Mandatsrechnung, innerhalb der Stunden dieser Periode. hourly: Sie wird nach Stunden verrechnet wie jede andere Zeit. Nach dem Ende des Mandats wird solche Zeit immer nach Stunden verrechnet.',
    },
  },
  // D234 W1 (B04 US-B04.13): due Mandat periods drafted by the scheduler as the owner seat, never issued. `draft`
  // (the default for a new book): every due, unbilled period becomes a draft, at most 24 per Mandat per tick.
  // `off`: nothing drafts until a person runs it. Every workspace that holds an active Mandat when the book
  // migrates keeps `off` as a stored row (generation 24), so an upgrade never makes a backlog of drafts.
  // Money path, human only, owned by `retainer.manage` (the right `retainer_run_due` asks).
  {
    key: 'retainers.auto_generate',
    schema: { type: 'enum', values: ['draft', 'off'] },
    default: 'draft',
    owningCapability: 'retainer.manage',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'B04', label: { en: 'Retainers', 'de-CH': 'Mandate' } },
    label: { en: 'Due retainer periods', 'de-CH': 'Fällige Mandatsperioden' },
    description: {
      en: 'draft (default): TILL drafts the invoice of every due retainer period by itself and never issues it. off: nothing is drafted until you run it.',
      'de-CH': 'draft (Standard): TILL erstellt die Rechnung jeder fälligen Mandatsperiode selbst als Entwurf und stellt sie nie aus. off: Nichts wird erstellt, bis du es auslöst.',
    },
  },
  // D234 W1 (B04 US-B04.23): the share of a running period's included hours or cap at which the Mandat shows as
  // a Pendenz. 80 (default); 0 turns it off. A read only: it never changes what a period bills (not money path).
  {
    key: 'retainers.alert_percent',
    schema: { type: 'integer', min: 0, max: 100 },
    default: 80,
    owningCapability: 'retainer.manage',
    dialCapability: 'customize',
    area: { id: 'B04', label: { en: 'Retainers', 'de-CH': 'Mandate' } },
    label: { en: 'Warn at this share of a retainer period', 'de-CH': 'Warnen ab diesem Anteil einer Mandatsperiode' },
    description: {
      en: 'Percent of the included hours or of the cap a running period may use before the retainer shows under Pendenzen. 80 (default). 0: no warning.',
      'de-CH': 'Prozent der inbegriffenen Stunden oder der Obergrenze, ab denen eine laufende Periode unter Pendenzen erscheint. 80 (Standard). 0: keine Warnung.',
    },
  },  // === D239 area 09, B01 time (Zeiterfassung): append B01 keys inside this block only =====================
  // pj-te-timezone (e21): the zone a work day and month are cut in. `Europe/Zurich` (default): a timer started at
  // 00:30 in Zurich on 1 December is December's work, at December's rate and in December's VAT period. `UTC`
  // keeps the old cut. It moves which month and VAT period an hour belongs to, so money path, human only.
  // A10 US-A10.15 (coordinator 02.12.2026, critic r2 S2): the ONE zone of the book. Documents read it too: a
  // document's issue date, its number year and the year a start number is set for are this zone's day, so billable
  // time and the invoice for it never sit on different days. A change that would date the next document before
  // one already issued is refused (`zone_change_backdates`, settings rule).
  {
    key: 'time.zone',
    schema: { type: 'enum', values: ['Europe/Zurich', 'UTC'] },
    default: 'Europe/Zurich',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'B01', label: { en: 'Time tracking', 'de-CH': 'Zeiterfassung' } },
    label: { en: 'Time zone of the book', 'de-CH': 'Zeitzone des Buchs' },
    description: {
      en: 'Europe/Zurich (default): the day and month of a time entry and the date and number year of a document are the Swiss calendar day, so 00:30 on 1 January is the new year. UTC: the UTC day.',
      'de-CH': 'Europe/Zurich (Standard): Tag und Monat eines Zeiteintrags sowie Datum und Nummernjahr eines Belegs sind der Schweizer Kalendertag, 00:30 am 1. Januar gehört also zum neuen Jahr. UTC: der UTC-Tag.',
    },
  },
  // pj-appr-lock-new (e13): new time into a locked month or before the lock date. A refusal can be overridden per call with an audited reason.
  {
    key: 'time.locked_month_new',
    schema: { type: 'enum', values: ['refuse', 'allow'] },
    default: 'refuse',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'B01', label: { en: 'Time tracking', 'de-CH': 'Zeiterfassung' } },
    label: { en: 'New time in a locked month', 'de-CH': 'Neue Zeit in einem gesperrten Monat' },
    description: { en: 'Refuse (default): only with a reason. Allow: no question asked.', 'de-CH': 'Ablehnen (Standard): nur mit Grund. Erlauben: ohne Rückfrage.' },
  },
  // pj-use-closed (e12): time on a paused or closed project. A draft project always takes time.
  {
    key: 'time.closed_project',
    schema: { type: 'enum', values: ['ask_reason', 'refuse', 'allow'] },
    default: 'ask_reason',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'B01', label: { en: 'Time tracking', 'de-CH': 'Zeiterfassung' } },
    label: { en: 'Time on a paused or closed project', 'de-CH': 'Zeit auf ein pausiertes oder geschlossenes Projekt' },
    description: { en: 'Ask for a reason (default), refuse, or allow.', 'de-CH': 'Nach dem Grund fragen (Standard), ablehnen oder erlauben.' },
  },
  // pj-te-timer-long (e22): a timer running longer asks for the real end on stop. 0 never asks.
  {
    key: 'time.timer_max_minutes',
    schema: { type: 'integer', min: 0, max: 1440 },
    default: 600,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'B01', label: { en: 'Time tracking', 'de-CH': 'Zeiterfassung' } },
    label: { en: 'A timer asks for its end after (minutes)', 'de-CH': 'Stoppuhr fragt nach dem Ende ab (Minuten)' },
    description: { en: 'A timer running longer asks for the real end when it stops. 0: never.', 'de-CH': 'Läuft eine Stoppuhr länger, fragt TILL beim Stopp nach dem echten Ende. 0: nie.' },
  },
  // pj-te-rounding (e11, e24): billed time per entry is rounded to this step; the real minutes stay. It moves the billed amount, so money path.
  {
    key: 'time.rounding_step',
    schema: { type: 'enum', values: ['none', '6', '15', '30'] },
    default: 'none',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'B01', label: { en: 'Time tracking', 'de-CH': 'Zeiterfassung' } },
    label: { en: 'Round billed time to', 'de-CH': 'Verrechnete Zeit runden auf' },
    description: { en: 'None (default), or 6, 15 or 30 minutes per entry. The real minutes stay.', 'de-CH': 'Nicht runden (Standard), oder 6, 15 oder 30 Minuten pro Eintrag. Die echte Zeit bleibt.' },
  },
  // pj-te-rounding: how a step rounds. Money path with the step.
  {
    key: 'time.rounding_mode',
    schema: { type: 'enum', values: ['up', 'commercial'] },
    default: 'up',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'B01', label: { en: 'Time tracking', 'de-CH': 'Zeiterfassung' } },
    label: { en: 'Rounding direction', 'de-CH': 'Rundungsart' },
    description: { en: 'Up (default) or commercially (half up).', 'de-CH': 'Aufrunden (Standard) oder kaufmännisch.' },
  },
  // pj-appr-off (e9): off means logged time is approved (a running timer never is). It decides which hours are billable, so money path.
  {
    key: 'time.approval',
    schema: { type: 'enum', values: ['required', 'off'] },
    default: 'required',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'B01', label: { en: 'Time tracking', 'de-CH': 'Zeiterfassung' } },
    label: { en: 'Approval of time', 'de-CH': 'Freigabe der Zeit' },
    description: { en: 'Required (default), or off: logged time counts as approved.', 'de-CH': 'Nötig (Standard), oder aus: erfasste Zeit gilt als freigegeben.' },
  },
  // pj-appr-four-eyes (e10): on means no one approves their own time.
  {
    key: 'time.four_eyes',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'B01', label: { en: 'Time tracking', 'de-CH': 'Zeiterfassung' } },
    label: { en: 'No one approves their own time', 'de-CH': 'Niemand gibt die eigene Zeit frei' },
    description: { en: 'Off (default) or on.', 'de-CH': 'Aus (Standard) oder ein.' },
  },
  // pj-te-policy: the most minutes one person logs on one work day. 0 is off.
  {
    key: 'time.max_minutes_per_day',
    schema: { type: 'integer', min: 0, max: 1440 },
    default: 0,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'B01', label: { en: 'Time tracking', 'de-CH': 'Zeiterfassung' } },
    label: { en: 'Most minutes per person and day', 'de-CH': 'Höchstens Minuten pro Person und Tag' },
    description: { en: '0 (default): no limit.', 'de-CH': '0 (Standard): keine Grenze.' },
  },
  // pj-te-policy: whether one person's entries may overlap in time.
  {
    key: 'time.overlap',
    schema: { type: 'enum', values: ['allow', 'refuse'] },
    default: 'allow',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'B01', label: { en: 'Time tracking', 'de-CH': 'Zeiterfassung' } },
    label: { en: 'Overlapping entries', 'de-CH': 'Überschneidende Einträge' },
    description: { en: 'Allow (default) or refuse.', 'de-CH': 'Erlauben (Standard) oder ablehnen.' },
  },
  // pj-task-required: what an entry must name.
  {
    key: 'time.entry_requires',
    schema: { type: 'enum', values: ['none', 'activity', 'note', 'both'] },
    default: 'none',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'B01', label: { en: 'Time tracking', 'de-CH': 'Zeiterfassung' } },
    label: { en: 'An entry needs', 'de-CH': 'Ein Eintrag braucht' },
    description: { en: 'Nothing more (default), an activity, a note, or both.', 'de-CH': 'Nichts weiter (Standard), eine Tätigkeit, eine Notiz oder beides.' },
  },
  // pj-rate-redate: an entry moved to another day takes that day's rate (default) or keeps its own. It moves the price, so money path.
  {
    key: 'time.redate_rate',
    schema: { type: 'enum', values: ['entry_day', 'keep'] },
    default: 'entry_day',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'B01', label: { en: 'Time tracking', 'de-CH': 'Zeiterfassung' } },
    label: { en: 'Rate of a moved entry', 'de-CH': 'Satz eines verschobenen Eintrags' },
    description: { en: 'The rate of the new day (default), or keep the captured rate.', 'de-CH': 'Der Satz des neuen Tages (Standard), oder den erfassten Satz behalten.' },
  },
  // pj-appr-reopen: whether an approval or a lock may be lifted with a reason. Billed time never reopens.
  {
    key: 'time.reopen_approval',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'B01', label: { en: 'Time tracking', 'de-CH': 'Zeiterfassung' } },
    label: { en: 'Lift an approval', 'de-CH': 'Freigabe aufheben' },
    description: { en: 'Off (default), or on: an approver lifts an approval or a lock with a reason.', 'de-CH': 'Aus (Standard), oder ein: wer freigibt, hebt eine Freigabe oder Sperre mit Grund auf.' },
  },
  // pj-appr-week: the period you submit and lock by. The engine takes both; this picks what the Studio offers.
  {
    key: 'time.period_unit',
    schema: { type: 'enum', values: ['month', 'week'] },
    default: 'month',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'B01', label: { en: 'Time tracking', 'de-CH': 'Zeiterfassung' } },
    label: { en: 'Submit and lock by', 'de-CH': 'Einreichen und sperren pro' },
    description: { en: 'Month (default) or week.', 'de-CH': 'Monat (Standard) oder Woche.' },
  },
  // pj-appr-lockdate: work before this day (YYYY-MM-DD) is closed to capture and edits, like a locked month. Empty is off.
  {
    key: 'time.lock_before',
    schema: { type: 'string', maxLength: 10 },
    default: '',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'B01', label: { en: 'Time tracking', 'de-CH': 'Zeiterfassung' } },
    label: { en: 'Time before this day is locked', 'de-CH': 'Zeit vor diesem Tag ist gesperrt' },
    description: { en: 'Empty (default): off. A day YYYY-MM-DD: earlier work is closed.', 'de-CH': 'Leer (Standard): aus. Ein Tag JJJJ-MM-TT: frühere Arbeit ist gesperrt.' },
  },
  // pj-rate-basis: which rate card wins. It moves the price, so money path.
  {
    key: 'time.rate_precedence',
    schema: { type: 'enum', values: ['client_project_activity_employee', 'activity_first', 'employee_first'] },
    default: 'client_project_activity_employee',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'B01', label: { en: 'Time tracking', 'de-CH': 'Zeiterfassung' } },
    label: { en: 'Which rate wins', 'de-CH': 'Welcher Satz gilt' },
    description: { en: 'Client, project, activity, person (default); activity first; or person first.', 'de-CH': 'Kunde, Projekt, Tätigkeit, Person (Standard); Tätigkeit zuerst; oder Person zuerst.' },
  },
  // pj-rate-overhead: the cost of an hour includes this overhead share. 0 is off. It moves the internal cost basis only, never a billed amount.
  {
    key: 'time.cost_overhead_percent',
    schema: { type: 'integer', min: 0, max: 500, unit: 'percent' },
    default: 0,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'B01', label: { en: 'Time tracking', 'de-CH': 'Zeiterfassung' } },
    label: { en: 'Overhead on the cost of an hour', 'de-CH': 'Gemeinkosten auf den Kostensatz' },
    description: { en: '0 (default): none.', 'de-CH': '0 (Standard): keine.' },
  },
  // pj-rate-day: whether the Tarife form offers day rates.
  {
    key: 'time.day_rates',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'B01', label: { en: 'Time tracking', 'de-CH': 'Zeiterfassung' } },
    label: { en: 'Day rates', 'de-CH': 'Tagessätze' },
    description: { en: 'Off (default) or on.', 'de-CH': 'Aus (Standard) oder ein.' },
  },
  // pj-rate-day: how many minutes a day rate covers. It prices day-rate time, so money path.
  {
    key: 'time.minutes_per_day',
    schema: { type: 'integer', min: 60, max: 1440 },
    default: 480,
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'B01', label: { en: 'Time tracking', 'de-CH': 'Zeiterfassung' } },
    label: { en: 'Minutes in a day rate', 'de-CH': 'Minuten eines Tagessatzes' },
    description: { en: '480 (default): 8 hours.', 'de-CH': '480 (Standard): 8 Stunden.' },
  },
  // pj-rate-visible: who sees rates and amounts on the time sheet.
  {
    key: 'time.rates_visible',
    schema: { type: 'enum', values: ['all', 'managers'] },
    default: 'all',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'B01', label: { en: 'Time tracking', 'de-CH': 'Zeiterfassung' } },
    label: { en: 'Who sees rates and amounts', 'de-CH': 'Wer Sätze und Beträge sieht' },
    description: { en: 'Everyone (default), or only who manages rates or approves time.', 'de-CH': 'Alle (Standard), oder nur wer Tarife pflegt oder Zeit freigibt.' },
  },
  // pj-te-week (e19): the view the Zeit screen opens with.
  {
    key: 'time.capture_view',
    schema: { type: 'enum', values: ['list', 'week'] },
    default: 'list',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'B01', label: { en: 'Time tracking', 'de-CH': 'Zeiterfassung' } },
    label: { en: 'Time screen opens as', 'de-CH': 'Zeit öffnet als' },
    description: { en: 'List (default) or week grid.', 'de-CH': 'Liste (Standard) oder Wochenraster.' },
  },
  // pj-list-bulk: whether the sheet offers selecting many entries at once.
  {
    key: 'time.bulk_actions',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'B01', label: { en: 'Time tracking', 'de-CH': 'Zeiterfassung' } },
    label: { en: 'Act on many entries at once', 'de-CH': 'Viele Einträge auf einmal bearbeiten' },
    description: { en: 'Off (default) or on.', 'de-CH': 'Aus (Standard) oder ein.' },
  },
  // === end B01 block ======================================================================================
  // === D239 area 09, B00/B03 projects and costing: append B00 and B03 keys inside this block only ===========
  // --- B00 keys (orchestrator) ---
  // D239 pj-proj-billing-method: how a new project is billed. Each project carries its own method; this is only the
  // default the form starts with. Money path: it decides whether a new project's hours reach an hours invoice.
  {
    key: 'projects.default_billing_method',
    schema: { type: 'enum', values: ['hourly', 'fixed', 'none'] },
    default: 'hourly',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'B00', label: { en: 'Projects', 'de-CH': 'Projekte' } },
    label: { en: 'New projects are billed', 'de-CH': 'Neue Projekte verrechnen' },
    description: {
      en: 'hourly (default): by the hour. fixed: as a fixed fee. none: not billed.',
      'de-CH': 'hourly (Standard): nach Aufwand. fixed: pauschal. none: gar nicht.',
    },
  },
  // D239 pj-proj-number-mask: the pattern of a suggested project code. Tokens {YYYY}, {YY}, {seq:N}.
  {
    key: 'projects.number_mask',
    schema: { type: 'string', maxLength: 40 },
    default: 'P-{seq:4}',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'B00', label: { en: 'Projects', 'de-CH': 'Projekte' } },
    label: { en: 'Project number pattern', 'de-CH': 'Muster der Projektnummer' },
    description: {
      en: 'P-{seq:4} (default) gives P-0001. Use {YYYY} or {YY} for the year and {seq:N} for a number with N digits; with a year the number restarts each year.',
      'de-CH': 'P-{seq:4} (Standard) ergibt P-0001. {YYYY} oder {YY} setzen das Jahr, {seq:N} eine Nummer mit N Stellen; mit Jahr beginnt die Nummer jedes Jahr neu.',
    },
  },
  // D239 pj-proj-billed-change: a client change on a project with billed hours.
  {
    key: 'projects.billed_client_change',
    schema: { type: 'enum', values: ['confirm', 'refuse', 'allow'] },
    default: 'confirm',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'B00', label: { en: 'Projects', 'de-CH': 'Projekte' } },
    label: { en: 'Client change after billing', 'de-CH': 'Kundenwechsel nach Verrechnung' },
    description: {
      en: 'confirm (default): you confirm the change. refuse: the client stays. allow: no question.',
      'de-CH': 'confirm (Standard): Du bestätigst den Wechsel. refuse: Der Kunde bleibt. allow: ohne Rückfrage.',
    },
  },
  // D239 pj-proj-template.
  {
    key: 'projects.templates',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'B00', label: { en: 'Projects', 'de-CH': 'Projekte' } },
    label: { en: 'Project templates', 'de-CH': 'Projektvorlagen' },
    description: { en: 'off (default). on: a project can be kept as a template for new ones.', 'de-CH': 'off (Standard). on: Ein Projekt lässt sich als Vorlage für neue halten.' },
  },
  // D239 pj-proj-from-quote.
  {
    key: 'projects.from_quote',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'B00', label: { en: 'Projects', 'de-CH': 'Projekte' } },
    label: { en: 'Projects from quotes', 'de-CH': 'Projekte aus Offerten' },
    description: { en: 'off (default). on: an accepted quote becomes a project.', 'de-CH': 'off (Standard). on: Aus einer angenommenen Offerte entsteht ein Projekt.' },
  },
  // D239 pj-proj-package.
  {
    key: 'projects.phase_estimates',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'B00', label: { en: 'Projects', 'de-CH': 'Projekte' } },
    label: { en: 'Estimated hours per phase', 'de-CH': 'Geschätzte Stunden pro Phase' },
    description: { en: 'off (default). on: a phase shows its estimated hours next to the worked ones.', 'de-CH': 'off (Standard). on: Eine Phase zeigt ihre geschätzten neben den geleisteten Stunden.' },
  },
  // D239 pj-task-team.
  {
    key: 'projects.team',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'B00', label: { en: 'Projects', 'de-CH': 'Projekte' } },
    label: { en: 'Project members', 'de-CH': 'Projektmitglieder' },
    description: { en: 'off (default). on: a project names its members.', 'de-CH': 'off (Standard). on: Ein Projekt nennt seine Mitglieder.' },
  },
  // D239 pj-task-scope.
  {
    key: 'projects.members_only_time',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'B00', label: { en: 'Projects', 'de-CH': 'Projekte' } },
    label: { en: 'Time only from members', 'de-CH': 'Zeit nur von Mitgliedern' },
    description: { en: 'off (default). on: on a project with members, only its members log time.', 'de-CH': 'off (Standard). on: Auf einem Projekt mit Mitgliedern erfassen nur diese Zeit.' },
  },
  // D239 pj-task-assign.
  {
    key: 'projects.activity_list',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'B00', label: { en: 'Projects', 'de-CH': 'Projekte' } },
    label: { en: 'Activities per project', 'de-CH': 'Tätigkeiten pro Projekt' },
    description: { en: 'off (default). on: a project with an activity list takes time only on those activities, billable as listed.', 'de-CH': 'off (Standard). on: Ein Projekt mit Tätigkeitsliste nimmt Zeit nur auf diesen Tätigkeiten an, verrechenbar wie aufgeführt.' },
  },
  // D239 pj-appr-route: who approves a project's time.
  {
    key: 'time.approval_route',
    schema: { type: 'enum', values: ['role', 'project_manager'] },
    default: 'role',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'B00', label: { en: 'Projects', 'de-CH': 'Projekte' } },
    label: { en: 'Who approves time', 'de-CH': 'Wer Zeit freigibt' },
    description: {
      en: 'role (default): anyone holding the approval right. project_manager: the project\'s responsible person (and the owner).',
      'de-CH': 'role (Standard): wer das Recht zur Freigabe hat. project_manager: die verantwortliche Person des Projekts (und die Inhaberin).',
    },
  },
  // --- B03 keys (costing agent) ---
  // pj-bud-one-number (e15): the rate the budget bar values hours at, the same one the Projekterfolg uses.
  {
    key: 'projects.budget_basis',
    schema: { type: 'enum', values: ['bill', 'cost'] },
    default: 'bill',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'B03', label: { en: 'Budget and costing', 'de-CH': 'Budget und Projekterfolg' } },
    label: { en: 'Budget values hours at', 'de-CH': 'Budget bewertet Stunden zum' },
    description: { en: 'bill (default): the billing rate. cost: the cost rate.', 'de-CH': 'bill (Standard): Verrechnungssatz. cost: Kostensatz.' },
  },
  // pj-bud-one-number (e15): whether open and submitted time counts in the budget, or approved time only.
  {
    key: 'projects.budget_counts_open',
    schema: { type: 'enum', values: ['on', 'off'] },
    default: 'on',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'B03', label: { en: 'Budget and costing', 'de-CH': 'Budget und Projekterfolg' } },
    label: { en: 'Budget counts unapproved time', 'de-CH': 'Budget zählt nicht freigegebene Zeit' },
    description: { en: 'on (default): every hour recorded. off: approved hours only.', 'de-CH': 'on (Standard): jede erfasste Stunde. off: nur freigegebene Stunden.' },
  },
  // pj-bud-expenses: whether bills, purchases and expense claims count into the money budget.
  {
    key: 'projects.budget_includes_costs',
    schema: { type: 'enum', values: ['on', 'off'] },
    default: 'on',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'B03', label: { en: 'Budget and costing', 'de-CH': 'Budget und Projekterfolg' } },
    label: { en: 'Bills and expenses count in the budget', 'de-CH': 'Belege und Spesen zählen ins Budget' },
    description: { en: 'on (default): time, bills, purchases and expenses. off: time only. A project can differ.', 'de-CH': 'on (Standard): Zeit, Belege, Einkäufe und Spesen. off: nur Zeit. Ein Projekt kann abweichen.' },
  },
  // pj-bud-monthly: the budget covers the whole project, or starts again every month.
  {
    key: 'projects.budget_period',
    schema: { type: 'enum', values: ['total', 'month'] },
    default: 'total',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'B03', label: { en: 'Budget and costing', 'de-CH': 'Budget und Projekterfolg' } },
    label: { en: 'Budget period', 'de-CH': 'Budgetzeitraum' },
    description: { en: 'total (default): the whole project. month: the budget starts again each month. A project can differ.', 'de-CH': 'total (Standard): das ganze Projekt. month: das Budget beginnt jeden Monat neu. Ein Projekt kann abweichen.' },
  },
  // pj-bud-split: a budget per activity or per person beside the project's.
  {
    key: 'projects.budget_split',
    schema: { type: 'enum', values: ['off', 'activity', 'person'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'B03', label: { en: 'Budget and costing', 'de-CH': 'Budget und Projekterfolg' } },
    label: { en: 'Budget per activity or person', 'de-CH': 'Budget pro Tätigkeit oder Person' },
    description: { en: 'off (default). activity or person: a budget for each. A project can differ.', 'de-CH': 'off (Standard). activity oder person: ein Budget für jede. Ein Projekt kann abweichen.' },
  },
  // pj-bud-alert (e14): the share of the budget at which project.budget_reached fires, in basis points. 0 is off.
  {
    key: 'projects.budget_alert_bp',
    schema: { type: 'integer', min: 0, max: 10000 },
    default: 8000,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'B03', label: { en: 'Budget and costing', 'de-CH': 'Budget und Projekterfolg' } },
    label: { en: 'Budget alert at (basis points)', 'de-CH': 'Budgetwarnung ab (Basispunkte)' },
    description: { en: '8000 (default): 80 %. 0: off. The whole budget always alerts too. A project can differ.', 'de-CH': '8000 (Standard): 80 %. 0: aus. Das ganze Budget meldet sich immer auch. Ein Projekt kann abweichen.' },
  },
  // pj-bud-cap: time past the hours budget is warned or refused (a refusal takes an audited reason).
  {
    key: 'projects.budget_cap',
    schema: { type: 'enum', values: ['off', 'warn', 'block'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'B03', label: { en: 'Budget and costing', 'de-CH': 'Budget und Projekterfolg' } },
    label: { en: 'Time over the budget', 'de-CH': 'Zeit über dem Budget' },
    description: { en: 'off (default). warn: record and warn. block: refuse unless a reason is given. A project can differ.', 'de-CH': 'off (Standard). warn: erfassen und warnen. block: ablehnen, ausser mit Grund. Ein Projekt kann abweichen.' },
  },
  // pj-plan-capacity: a person's weekly capacity when they have none of their own (2520 minutes, 42 hours).
  {
    key: 'projects.weekly_capacity_minutes',
    schema: { type: 'integer', min: 0, max: 10080 },
    default: 2520,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'B03', label: { en: 'Budget and costing', 'de-CH': 'Budget und Projekterfolg' } },
    label: { en: 'Weekly capacity (minutes)', 'de-CH': 'Wochenkapazität (Minuten)' },
    description: { en: '2520 (default): 42 hours. A person can differ.', 'de-CH': '2520 (Standard): 42 Stunden. Eine Person kann abweichen.' },
  },
  // pj-plan-capacity: whether capacity shows beside a person's hours.
  {
    key: 'costing.capacity',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'B03', label: { en: 'Budget and costing', 'de-CH': 'Budget und Projekterfolg' } },
    label: { en: 'Capacity beside the hours', 'de-CH': 'Kapazität neben den Stunden' },
    description: { en: 'Off (default) or on.', 'de-CH': 'Aus (Standard) oder ein.' },
  },
  // pj-rep-person: margin per person and activity on the Projekterfolg.
  {
    key: 'costing.person_margin',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'B03', label: { en: 'Budget and costing', 'de-CH': 'Budget und Projekterfolg' } },
    label: { en: 'Margin per person and activity', 'de-CH': 'Marge pro Person und Tätigkeit' },
    description: { en: 'Off (default) or on.', 'de-CH': 'Aus (Standard) oder ein.' },
  },
  // pj-rep-utilisation: billable hours against capacity in the hours report.
  {
    key: 'costing.utilisation',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'B03', label: { en: 'Budget and costing', 'de-CH': 'Budget und Projekterfolg' } },
    label: { en: 'Utilisation per person', 'de-CH': 'Auslastung pro Person' },
    description: { en: 'Off (default) or on.', 'de-CH': 'Aus (Standard) oder ein.' },
  },
  // === end B00/B03 block ==================================================================================
  // === D239 area 09, B02 time billing: append B02 keys inside this block only ==============================
  // D239 pj-appr-lock-bill (e2, n8): locking a month never strands its hours. Money path, human only.
  {
    key: 'billing.locked_time',
    schema: { type: 'enum', values: ['billable', 'not_billable'] },
    default: 'billable',
    owningCapability: 'billing.generate',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'B02', label: { en: 'Billing time', 'de-CH': 'Zeit verrechnen' } },
    label: { en: 'Locked time', 'de-CH': 'Gesperrte Zeit' },
    description: {
      en: 'billable (default): locked hours can still be billed, and a released locked hour is locked again. not_billable: only approved hours are billed.',
      'de-CH': 'billable (Standard): Gesperrte Stunden lassen sich weiterhin verrechnen, und eine zurückgegebene gesperrte Stunde ist wieder gesperrt. not_billable: Nur freigegebene Stunden werden verrechnet.',
    },
  },
  // D239 pj-use-draft-cancel (e5): a draft never keeps hours on a line it deleted. Money path, human only.
  {
    key: 'billing.release_on_draft_change',
    schema: { type: 'enum', values: ['auto', 'refuse'] },
    default: 'auto',
    owningCapability: 'billing.generate',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'B02', label: { en: 'Billing time', 'de-CH': 'Zeit verrechnen' } },
    label: { en: 'Hours of a changed draft', 'de-CH': 'Stunden eines geänderten Entwurfs' },
    description: {
      en: 'auto (default): cancelling an hours draft, or rewriting its lines, gives the hours that left it back to "Nicht verrechnet". refuse: the cancel or rewrite is refused until you give the hours back by hand.',
      'de-CH': 'auto (Standard): Stornierst du einen Stundenentwurf oder schreibst du seine Positionen neu, gehen die Stunden, die ihn verlassen, zurück zu «Nicht verrechnet». refuse: Storno oder Änderung werden abgelehnt, bis du die Stunden von Hand zurückgibst.',
    },
  },
  // D239 pj-use-credit (e4). Every book that holds time when it migrates keeps never (generation 28, U3). Money path.
  {
    key: 'billing.credit_note_time',
    schema: { type: 'enum', values: ['ask', 'always', 'never'] },
    default: 'ask',
    owningCapability: 'billing.generate',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'B02', label: { en: 'Billing time', 'de-CH': 'Zeit verrechnen' } },
    label: { en: 'Hours of a credited invoice', 'de-CH': 'Stunden einer gutgeschriebenen Rechnung' },
    description: {
      en: 'ask (default for new books): when you credit an hours invoice you decide whether its hours become billable again. always: they always come back. never: they stay billed. Books that billed hours before keep never.',
      'de-CH': 'ask (Standard für neue Bücher): Schreibst du eine Stundenrechnung gut, entscheidest du, ob ihre Stunden wieder verrechenbar werden. always: Sie kommen immer zurück. never: Sie bleiben verrechnet. Bücher, die schon Stunden verrechnet haben, behalten never.',
    },
  },
  // D239 pj-acct-revenue (e6): hours are a service, not merchandise. Generation 27 pins the old account for books with time (U3).
  {
    key: 'billing.time_revenue_account',
    schema: { type: 'string', maxLength: 10 },
    default: '3400',
    owningCapability: 'billing.generate',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'B02', label: { en: 'Billing time', 'de-CH': 'Zeit verrechnen' } },
    label: { en: 'Revenue account for hours', 'de-CH': 'Ertragskonto für Stunden' },
    description: {
      en: 'The account an hours line books when its activity names none. 3400 Erlöse aus Dienstleistungen for new books; books that billed hours before keep the account they used. Must be an active class-3 account; when it is missing the invoice account applies.',
      'de-CH': 'Das Konto, auf das eine Stundenposition bucht, wenn ihre Tätigkeit keines nennt. 3400 Erlöse aus Dienstleistungen für neue Bücher; Bücher, die schon Stunden verrechnet haben, behalten ihr Konto. Muss ein aktives Konto der Klasse 3 sein; fehlt es, gilt das Rechnungskonto.',
    },
  },
  // D239 pj-acct-vat-place: the place of supply of a service is the recipient's seat. Money path, human only.
  {
    key: 'billing.foreign_customer_vat',
    schema: { type: 'enum', values: ['export_code', 'keep'] },
    default: 'export_code',
    owningCapability: 'billing.generate',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'B02', label: { en: 'Billing time', 'de-CH': 'Zeit verrechnen' } },
    label: { en: 'VAT on hours for a customer abroad', 'de-CH': 'MWST auf Stunden für Kunden im Ausland' },
    description: {
      en: 'export_code (default): hours for a customer whose address is outside Switzerland carry the code for supplies abroad (AUSLAND0, MWSTG Art. 8 Abs. 1). keep: the activity code applies, for work on a property in Switzerland (Art. 8 Abs. 2 lit. f).',
      'de-CH': 'export_code (Standard): Stunden für Kunden mit Adresse ausserhalb der Schweiz tragen den Code für Leistungen im Ausland (AUSLAND0, MWSTG Art. 8 Abs. 1). keep: Es gilt der Code der Tätigkeit, für Arbeit an einem Grundstück in der Schweiz (Art. 8 Abs. 2 lit. f).',
    },
  },
  // D239 pj-bill-group: organisational only; a line never merges two projects, codes or rates.
  {
    key: 'billing.group_by',
    schema: { type: 'enum', values: ['project', 'phase', 'activity', 'person', 'day', 'entry'] },
    default: 'project',
    owningCapability: 'billing.generate',
    dialCapability: 'customize',
    area: { id: 'B02', label: { en: 'Billing time', 'de-CH': 'Zeit verrechnen' } },
    label: { en: 'How hours become lines', 'de-CH': 'Wie Stunden zu Positionen werden' },
    description: {
      en: 'project (default): one line per project. phase, activity, person, day: one line per each, always inside one project. entry: one line per time entry.',
      'de-CH': 'project (Standard): eine Position pro Projekt. phase, activity, person, day: eine Position pro Phase, Tätigkeit, Person oder Tag, immer innerhalb eines Projekts. entry: eine Position pro Eintrag.',
    },
  },
  // D239 pj-bill-text (e7, n9): the amount is the same integer sum either way.
  {
    key: 'billing.line_style',
    schema: { type: 'enum', values: ['hours_rate', 'lump'] },
    default: 'hours_rate',
    owningCapability: 'billing.generate',
    dialCapability: 'customize',
    area: { id: 'B02', label: { en: 'Billing time', 'de-CH': 'Zeit verrechnen' } },
    label: { en: 'Hours line', 'de-CH': 'Stundenposition' },
    description: {
      en: 'hours_rate (default): the line is hours times rate with the unit Std. when that is exact to the Rappen, else one line naming hours and rate. lump: one line "Arbeitszeit: X Std.".',
      'de-CH': 'hours_rate (Standard): Die Position ist Stunden mal Satz mit der Einheit Std., wenn das auf den Rappen aufgeht, sonst eine Zeile mit Stunden und Satz im Text. lump: eine Zeile «Arbeitszeit: X Std.».',
    },
  },
  // D239 pj-bill-notes.
  {
    key: 'billing.line_notes',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'billing.generate',
    dialCapability: 'customize',
    area: { id: 'B02', label: { en: 'Billing time', 'de-CH': 'Zeit verrechnen' } },
    label: { en: 'Entry notes under the line', 'de-CH': 'Notizen unter der Position' },
    description: {
      en: 'off (default): the line names the work. on: the notes of its entries stand as detail under it.',
      'de-CH': 'off (Standard): Die Position nennt die Arbeit. on: Die Notizen ihrer Einträge stehen als Detail darunter.',
    },
  },
  // D239 pj-proj-reference.
  {
    key: 'billing.customer_reference',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'billing.generate',
    dialCapability: 'customize',
    area: { id: 'B02', label: { en: 'Billing time', 'de-CH': 'Zeit verrechnen' } },
    label: { en: 'Customer reference on hours invoices', 'de-CH': 'Kundenreferenz auf Stundenrechnungen' },
    description: {
      en: "off (default). on: the project's customer reference (the customer's order number) stands on every hours invoice of the project.",
      'de-CH': 'off (Standard). on: Die Kundenreferenz des Projekts (die Bestellnummer des Kunden) steht auf jeder Stundenrechnung des Projekts.',
    },
  },
  // D239 pj-bill-lang.
  {
    key: 'billing.line_language',
    schema: { type: 'enum', values: ['book', 'customer'] },
    default: 'book',
    owningCapability: 'billing.generate',
    dialCapability: 'customize',
    area: { id: 'B02', label: { en: 'Billing time', 'de-CH': 'Zeit verrechnen' } },
    label: { en: 'Language of the hours line', 'de-CH': 'Sprache der Stundenposition' },
    description: {
      en: "book (default): German. customer: the contact's language (German, French, Italian or English).",
      'de-CH': 'book (Standard): Deutsch. customer: die Sprache des Kontakts (Deutsch, Französisch, Italienisch oder Englisch).',
    },
  },
  // D239 pj-bill-milestone. Money path, human only.
  {
    key: 'billing.milestone_fees',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'billing.generate',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'B02', label: { en: 'Billing time', 'de-CH': 'Zeit verrechnen' } },
    label: { en: 'Phase fees at their milestone', 'de-CH': 'Phasenhonorar am Meilenstein' },
    description: {
      en: 'off (default). on: a phase with a fee can be billed once its milestone is done, once per phase.',
      'de-CH': 'off (Standard). on: Eine Phase mit Honorar lässt sich verrechnen, sobald ihr Meilenstein erledigt ist, einmal pro Phase.',
    },
  },
  // D239 pj-use-document, pj-use-order.
  {
    key: 'billing.document_project',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'billing.generate',
    dialCapability: 'customize',
    area: { id: 'B02', label: { en: 'Billing time', 'de-CH': 'Zeit verrechnen' } },
    label: { en: 'Project on the hours invoice', 'de-CH': 'Projekt auf der Stundenrechnung' },
    description: {
      en: 'off (default). on: the hours invoice names its project.',
      'de-CH': 'off (Standard). on: Die Stundenrechnung nennt ihr Projekt.',
    },
  },
  // D239 pj-exp-rebill (e17): rebilled expenses at cost (0, default) or with a mark-up in percent, rounded once per
  // expense. Money path, human only.
  {
    key: 'billing.expense_markup_percent',
    schema: { type: 'integer', min: 0, max: 100 },
    default: 0,
    owningCapability: 'billing.generate',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'B02', label: { en: 'Billing time', 'de-CH': 'Zeit verrechnen' } },
    label: { en: 'Mark-up on rebilled expenses', 'de-CH': 'Zuschlag auf weiterverrechnete Spesen' },
    description: {
      en: 'Percent added to a billable expense when it goes onto the invoice with the hours. 0 (default): at cost.',
      'de-CH': 'Prozent, die auf eine verrechenbare Spese kommen, wenn sie mit den Stunden auf die Rechnung geht. 0 (Standard): zu Kosten.',
    },
  },
  // D239 pj-exp-rebill (e23): the VAT code of a rebilled expense. with_hours (default): the code of the hours it goes
  // with (MWSTG Art. 24 Abs. 1). purchase_rate: an output code at the purchase code's rate. Money path, human only.
  {
    key: 'billing.expense_vat_code',
    schema: { type: 'enum', values: ['with_hours', 'purchase_rate'] },
    default: 'with_hours',
    owningCapability: 'billing.generate',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'B02', label: { en: 'Billing time', 'de-CH': 'Zeit verrechnen' } },
    label: { en: 'VAT on rebilled expenses', 'de-CH': 'MWST auf weiterverrechneten Spesen' },
    description: {
      en: 'with_hours (default): a rebilled expense takes the VAT code of the hours it goes with; a pass-through item carries none. purchase_rate: the output code at the rate of its purchase.',
      'de-CH': 'with_hours (Standard): Eine weiterverrechnete Spese nimmt den MWST-Code der Stunden, mit denen sie verrechnet wird; ein durchlaufender Posten trägt keinen. purchase_rate: der Umsatzsteuercode zum Satz des Einkaufs.',
    },
  },
  // D239 pj-exp-close: a project closes only when its billable expenses are billed. off (default). Not money path:
  // it only holds a close, it never changes what is billed.
  {
    key: 'billing.expense_close_guard',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'billing.generate',
    dialCapability: 'customize',
    area: { id: 'B02', label: { en: 'Billing time', 'de-CH': 'Zeit verrechnen' } },
    label: { en: 'Close only with expenses billed', 'de-CH': 'Schliessen erst mit verrechneten Spesen' },
    description: {
      en: 'off (default). on: a project with open billable expenses does not close.',
      'de-CH': 'off (Standard). on: Ein Projekt mit offenen verrechenbaren Spesen lässt sich nicht schliessen.',
    },
  },
  // === end B02 block ======================================================================================
  // --- E02, Spesen und Personal (D240, area 10): the claim half. Money keys are person-only (D172). ---
  {
    key: 'spesen.self_approval',
    schema: { type: 'enum', values: ['refuse', 'allow_with_reason'] },
    default: 'refuse',
    owningCapability: 'spesen.approve',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'E02', label: { en: 'Staff and expenses', 'de-CH': 'Spesen und Personal' } },
    label: { en: 'Approve your own claim', 'de-CH': 'Eigene Abrechnung genehmigen' },
    description: {
      en: 'refuse (default): nobody approves their own claim. allow_with_reason: when nobody else holds the approve right, you approve your own with a recorded reason, never through a rule or the agent.',
      'de-CH': 'refuse (Standard): niemand genehmigt die eigene Abrechnung. allow_with_reason: hält sonst niemand das Recht zum Genehmigen, genehmigst du deine eigene mit einem festgehaltenen Grund, nie durch eine Regel oder den Agenten.',
    },
  },
  {
    key: 'spesen.vat_without_receipt',
    schema: { type: 'enum', values: ['drop_code', 'warn'] },
    default: 'drop_code',
    owningCapability: 'spesen.approve',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'E02', label: { en: 'Staff and expenses', 'de-CH': 'Spesen und Personal' } },
    label: { en: 'Input VAT without a receipt', 'de-CH': 'Vorsteuer ohne Quittung' },
    description: {
      en: 'drop_code (default): a line with neither a receipt nor an own note loses its input VAT code, with a warning. warn: the code stays and the line warns.',
      'de-CH': 'drop_code (Standard): eine Position ohne Quittung und ohne Eigenbeleg verliert ihren Vorsteuer-Code, mit Warnung. warn: der Code bleibt, die Position warnt.',
    },
  },
  {
    key: 'spesen.foreign_receipt_vat',
    schema: { type: 'enum', values: ['none', 'category_code'] },
    default: 'none',
    owningCapability: 'spesen.approve',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'E02', label: { en: 'Staff and expenses', 'de-CH': 'Spesen und Personal' } },
    label: { en: 'Input VAT on foreign receipts', 'de-CH': 'Vorsteuer auf Quittungen in Fremdwährung' },
    description: {
      en: 'none (default): a line in a foreign currency gets no input VAT code from its category; a code you name stays. category_code: the category code applies, and the line warns.',
      'de-CH': 'none (Standard): eine Position in Fremdwährung erhält von ihrer Kategorie keinen Vorsteuer-Code; ein Code, den du nennst, bleibt. category_code: der Code der Kategorie gilt, die Position warnt.',
    },
  },
  {
    key: 'spesen.posting_date',
    schema: { type: 'enum', values: ['approval_day', 'last_expense_day'] },
    default: 'approval_day',
    owningCapability: 'spesen.approve',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'E02', label: { en: 'Staff and expenses', 'de-CH': 'Spesen und Personal' } },
    label: { en: 'Date of the claim posting', 'de-CH': 'Datum der Spesenbuchung' },
    description: {
      en: 'approval_day (default): the posting carries the approval day. last_expense_day: the day of the last expense, so a December claim books in December.',
      'de-CH': 'approval_day (Standard): die Buchung trägt den Tag der Genehmigung. last_expense_day: den Tag der letzten Ausgabe, eine Dezember-Abrechnung bucht im Dezember.',
    },
  },
  {
    key: 'spesen.payable_account',
    schema: { type: 'string', maxLength: 10 },
    default: '2260',
    owningCapability: 'spesen.approve',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'E02', label: { en: 'Staff and expenses', 'de-CH': 'Spesen und Personal' } },
    label: { en: 'Account for owed expenses', 'de-CH': 'Konto der geschuldeten Spesen' },
    description: {
      en: 'The account approved expenses are owed on until they are paid. Default 2260.',
      'de-CH': 'Das Konto, auf dem genehmigte Spesen geschuldet sind, bis sie bezahlt werden. Standard 2260.',
    },
  },
  {
    key: 'spesen.payout_mode',
    schema: { type: 'enum', values: ['bank', 'owner_account'] },
    default: 'bank',
    owningCapability: 'spesen.approve',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'E02', label: { en: 'Staff and expenses', 'de-CH': 'Spesen und Personal' } },
    label: { en: 'Your own expenses as owner', 'de-CH': 'Eigene Spesen als Inhaber' },
    description: {
      en: 'bank (default): paid out like everyone else. owner_account: credited to your current account instead of paid out.',
      'de-CH': 'bank (Standard): ausbezahlt wie alle. owner_account: TILL schreibt sie deinem Kontokorrent gut, statt sie auszuzahlen.',
    },
  },
  {
    key: 'spesen.owner_account',
    schema: { type: 'string', maxLength: 10 },
    default: '',
    owningCapability: 'spesen.approve',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'E02', label: { en: 'Staff and expenses', 'de-CH': 'Spesen und Personal' } },
    label: { en: 'Owner current account', 'de-CH': 'Kontokorrent des Inhabers' },
    description: {
      en: 'The account your own expenses are credited to when you do not pay them out. Empty (default): none yet, TILL asks for it.',
      'de-CH': 'Das Konto, dem eigene Spesen gutgeschrieben werden, wenn du sie nicht auszahlst. Leer (Standard): noch keines, TILL fragt danach.',
    },
  },
  {
    key: 'spesen.negative_lines',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'spesen.approve',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'E02', label: { en: 'Staff and expenses', 'de-CH': 'Spesen und Personal' } },
    label: { en: 'Negative lines', 'de-CH': 'Negative Positionen' },
    description: {
      en: 'off (default): every line is positive. on: a line may be negative, such as a refunded ticket.',
      'de-CH': 'off (Standard): jede Position ist positiv. on: eine Position darf negativ sein, etwa ein zurückerstattetes Billett.',
    },
  },

  {
    key: 'spesen.approver_may_correct',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'spesen.approve',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'E02', label: { en: 'Staff and expenses', 'de-CH': 'Spesen und Personal' } },
    label: { en: 'Approver corrects', 'de-CH': 'Genehmigende Person korrigiert' },
    description: {
      en: 'off (default): a submitted line stays as it is. on: the approver corrects category, account or VAT code.',
      'de-CH': 'off (Standard): eine eingereichte Position bleibt, wie sie ist. on: wer genehmigt, korrigiert Kategorie, Konto oder MWST-Code.',
    },
  },
  {
    key: 'spesen.card_paid_by',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'spesen.approve',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'E02', label: { en: 'Staff and expenses', 'de-CH': 'Spesen und Personal' } },
    label: { en: 'Paid with the company card', 'de-CH': 'Mit der Firmenkarte bezahlt' },
    description: {
      en: 'off (default): the company owes every line to the person. on: a company card line books to the card account.',
      'de-CH': 'off (Standard): jede Position schuldet die Firma der Person. on: eine Position mit der Firmenkarte bucht aufs Kartenkonto.',
    },
  },
  {
    key: 'spesen.card_account',
    schema: { type: 'string', maxLength: 10 },
    default: '',
    owningCapability: 'spesen.approve',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'E02', label: { en: 'Staff and expenses', 'de-CH': 'Spesen und Personal' } },
    label: { en: 'Card account', 'de-CH': 'Kartenkonto' },
    description: {
      en: 'The account company card lines book to. Empty (default): none yet, TILL asks for it.',
      'de-CH': 'Das Konto, auf das Firmenkarten-Positionen buchen. Leer (Standard): noch keines, TILL fragt danach.',
    },
  },
  {
    key: 'spesen.advances',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'spesen.approve',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'E02', label: { en: 'Staff and expenses', 'de-CH': 'Spesen und Personal' } },
    label: { en: 'Offset advances', 'de-CH': 'Vorschüsse verrechnen' },
    description: {
      en: 'off (default): no advances. on: an advance paid to a person stands on the payable account and is offset against their next reimbursement.',
      'de-CH': 'off (Standard): keine Vorschüsse. on: ein Vorschuss an eine Person steht auf dem Konto der geschuldeten Spesen und wird mit ihrer nächsten Rückerstattung verrechnet.',
    },
  },
  {
    key: 'spesen.bulk_approve',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'spesen.approve',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'E02', label: { en: 'Staff and expenses', 'de-CH': 'Spesen und Personal' } },
    label: { en: 'Approve several at once', 'de-CH': 'Mehrere auf einmal genehmigen' },
    description: {
      en: 'off (default): you approve one claim at a time. on: you approve several at once.',
      'de-CH': 'off (Standard): du genehmigst eine Abrechnung nach der anderen. on: du genehmigst mehrere auf einmal.',
    },
  },
  {
    key: 'spesen.payment_run',
    schema: { type: 'enum', values: ['separate', 'with_bills'] },
    default: 'separate',
    owningCapability: 'spesen.approve',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'E02', label: { en: 'Staff and expenses', 'de-CH': 'Spesen und Personal' } },
    label: { en: 'Claims in the payment run', 'de-CH': 'Spesen im Zahlungslauf' },
    description: {
      en: 'separate (default): each claim is paid on its own. with_bills: approved claims join the payment run with the supplier bills.',
      'de-CH': 'separate (Standard): jede Abrechnung wird einzeln bezahlt. with_bills: genehmigte Abrechnungen kommen in den Zahlungslauf mit den Lieferantenrechnungen.',
    },
  },
  {
    key: 'spesen.receipt_required_over_minor',
    schema: { type: 'integer', min: 0, max: 100000000 },
    default: 5000,
    owningCapability: 'hr.manage',
    dialCapability: 'customize',
    area: { id: 'E02', label: { en: 'Staff and expenses', 'de-CH': 'Spesen und Personal' } },
    label: { en: 'Receipt needed from', 'de-CH': 'Quittung nötig ab' },
    description: {
      en: 'From which amount in Rappen a line needs a receipt. Default 5000 (CHF 50). 0: every line.',
      'de-CH': 'Ab welchem Betrag in Rappen eine Position eine Quittung braucht. Standard 5000 (CHF 50). 0: jede Position.',
    },
  },
  {
    key: 'spesen.receipt_missing',
    schema: { type: 'enum', values: ['refuse', 'warn'] },
    default: 'refuse',
    owningCapability: 'hr.manage',
    dialCapability: 'customize',
    area: { id: 'E02', label: { en: 'Staff and expenses', 'de-CH': 'Spesen und Personal' } },
    label: { en: 'Missing receipt', 'de-CH': 'Fehlende Quittung' },
    description: {
      en: 'refuse (default): a missing receipt stops the submit. warn: the claim goes on with a warning.',
      'de-CH': 'refuse (Standard): eine fehlende Quittung stoppt das Einreichen. warn: die Abrechnung geht mit Warnung weiter.',
    },
  },
  {
    key: 'spesen.eigenbeleg_max_minor',
    schema: { type: 'integer', min: 0, max: 100000000 },
    default: 5000,
    owningCapability: 'hr.manage',
    dialCapability: 'customize',
    area: { id: 'E02', label: { en: 'Staff and expenses', 'de-CH': 'Spesen und Personal' } },
    label: { en: 'Own note up to', 'de-CH': 'Eigenbeleg bis' },
    description: {
      en: 'Up to which amount in Rappen an own note replaces the receipt. Default 5000 (CHF 50). 0: never.',
      'de-CH': 'Bis zu welchem Betrag in Rappen ein Eigenbeleg die Quittung ersetzt. Standard 5000 (CHF 50). 0: nie.',
    },
  },
  {
    key: 'spesen.max_age_days',
    schema: { type: 'integer', min: 0, max: 3650 },
    default: 0,
    owningCapability: 'hr.manage',
    dialCapability: 'customize',
    area: { id: 'E02', label: { en: 'Staff and expenses', 'de-CH': 'Spesen und Personal' } },
    label: { en: 'Lines older than', 'de-CH': 'Positionen älter als' },
    description: {
      en: 'A line older than this many days warns. 0 (default): no warning.',
      'de-CH': 'Eine Position, die älter ist als so viele Tage, warnt. 0 (Standard): keine Warnung.',
    },
  },
  {
    key: 'spesen.line_warn_over_minor',
    schema: { type: 'integer', min: 0, max: 100000000 },
    default: 0,
    owningCapability: 'hr.manage',
    dialCapability: 'customize',
    area: { id: 'E02', label: { en: 'Staff and expenses', 'de-CH': 'Spesen und Personal' } },
    label: { en: 'Line over', 'de-CH': 'Position über' },
    description: {
      en: 'A line over this amount in Rappen warns. 0 (default): no warning.',
      'de-CH': 'Eine Position über diesem Betrag in Rappen warnt. 0 (Standard): keine Warnung.',
    },
  },
  {
    key: 'spesen.vat_receipt_check',
    schema: { type: 'enum', values: ['warn', 'off'] },
    default: 'warn',
    owningCapability: 'hr.manage',
    dialCapability: 'customize',
    area: { id: 'E02', label: { en: 'Staff and expenses', 'de-CH': 'Spesen und Personal' } },
    label: { en: 'Receipt in the company name', 'de-CH': 'Quittung auf die Firma' },
    description: {
      en: 'warn (default): a line over CHF 400 with input VAT asks whether the receipt names the company (MWSTV Art. 57). off: no question.',
      'de-CH': 'warn (Standard): eine Position über CHF 400 mit Vorsteuer fragt, ob die Quittung auf die Firma lautet (MWSTV Art. 57). off: keine Frage.',
    },
  },
  {
    key: 'spesen.foreign_vat_check',
    schema: { type: 'enum', values: ['warn', 'off'] },
    default: 'warn',
    owningCapability: 'hr.manage',
    dialCapability: 'customize',
    area: { id: 'E02', label: { en: 'Staff and expenses', 'de-CH': 'Spesen und Personal' } },
    label: { en: 'Foreign currency with input VAT', 'de-CH': 'Fremdwährung mit Vorsteuer' },
    description: {
      en: 'warn (default): a foreign currency receipt with a Swiss input VAT code warns. off: no warning.',
      'de-CH': 'warn (Standard): eine Quittung in Fremdwährung mit Schweizer Vorsteuer-Code warnt. off: keine Warnung.',
    },
  },
  {
    key: 'hr.ahv_check',
    schema: { type: 'enum', values: ['refuse', 'off'] },
    default: 'refuse',
    owningCapability: 'hr.manage',
    dialCapability: 'customize',
    area: { id: 'E02', label: { en: 'Staff and expenses', 'de-CH': 'Spesen und Personal' } },
    label: { en: 'Check the AHV number', 'de-CH': 'AHV-Nummer prüfen' },
    description: {
      en: 'refuse (default): an AHV number with a wrong check digit is refused. off: it is kept as typed.',
      'de-CH': 'refuse (Standard): eine AHV-Nummer mit falscher Prüfziffer wird abgelehnt. off: sie bleibt, wie getippt.',
    },
  },
  {
    key: 'hr.absence_hours',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'hr.manage',
    dialCapability: 'customize',
    area: { id: 'E02', label: { en: 'Staff and expenses', 'de-CH': 'Spesen und Personal' } },
    label: { en: 'Absences in hours', 'de-CH': 'Abwesenheiten in Stunden' },
    description: {
      en: 'off (default): an absence is whole or half days. on: a single day can also be recorded in hours.',
      'de-CH': 'off (Standard): eine Abwesenheit sind ganze oder halbe Tage. on: ein einzelner Tag lässt sich auch in Stunden erfassen.',
    },
  },
  {
    key: 'spesen.employee_defaults',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'hr.manage',
    dialCapability: 'customize',
    area: { id: 'E02', label: { en: 'Staff and expenses', 'de-CH': 'Spesen und Personal' } },
    label: { en: 'Person defaults on lines', 'de-CH': 'Vorschläge der Person auf Positionen' },
    description: {
      en: "off (default): a line names its own cost centre and project. on: a line without them takes the person's.",
      'de-CH': 'off (Standard): eine Position nennt ihre Kostenstelle und ihr Projekt selbst. on: eine Position ohne sie nimmt die der Person.',
    },
  },
  {
    key: 'spesen.notify',
    schema: { type: 'enum', values: ['on', 'off'] },
    default: 'on',
    owningCapability: 'hr.manage',
    dialCapability: 'customize',
    area: { id: 'E02', label: { en: 'Staff and expenses', 'de-CH': 'Spesen und Personal' } },
    label: { en: 'Pendenz for claims', 'de-CH': 'Pendenz für Abrechnungen' },
    description: {
      en: "on (default): the person's approver gets a Pendenz for a submitted claim, the person one for a returned claim. off: no Pendenz.",
      'de-CH': 'on (Standard): Die genehmigende Person bekommt eine Pendenz für eine eingereichte Abrechnung, die Person eine für eine zurückgeschickte. off: keine Pendenz.',
    },
  },
  {
    key: 'spesen.duplicate_check',
    schema: { type: 'enum', values: ['warn', 'off'] },
    default: 'warn',
    owningCapability: 'hr.manage',
    dialCapability: 'customize',
    area: { id: 'E02', label: { en: 'Staff and expenses', 'de-CH': 'Spesen und Personal' } },
    label: { en: 'Duplicate line', 'de-CH': 'Doppelte Position' },
    description: {
      en: 'warn (default): the same amount, currency and day as another line warns. off: no warning.',
      'de-CH': 'warn (Standard): gleicher Betrag, gleiche Währung und gleicher Tag wie eine andere Position warnt. off: keine Warnung.',
    },
  },
  {
    key: 'spesen.future_check',
    schema: { type: 'enum', values: ['warn', 'off'] },
    default: 'warn',
    owningCapability: 'hr.manage',
    dialCapability: 'customize',
    area: { id: 'E02', label: { en: 'Staff and expenses', 'de-CH': 'Spesen und Personal' } },
    label: { en: 'Date in the future', 'de-CH': 'Datum in der Zukunft' },
    description: {
      en: 'warn (default): a line dated in the future warns. off: no warning.',
      'de-CH': 'warn (Standard): eine Position mit einem Datum in der Zukunft warnt. off: keine Warnung.',
    },
  },
  {
    key: 'spesen.merchant_memory',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'hr.manage',
    dialCapability: 'customize',
    area: { id: 'E02', label: { en: 'Staff and expenses', 'de-CH': 'Spesen und Personal' } },
    label: { en: 'Merchant remembers category', 'de-CH': 'Geschäft merkt sich Kategorie' },
    description: {
      en: 'off (default): nothing is proposed. on: a merchant proposes the category and VAT code of its last line.',
      'de-CH': 'off (Standard): nichts wird vorgeschlagen. on: ein Geschäft schlägt die Kategorie und den MWST-Code seiner letzten Position vor.',
    },
  },
  {
    key: 'spesen.merchant_uid',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'hr.manage',
    dialCapability: 'customize',
    area: { id: 'E02', label: { en: 'Staff and expenses', 'de-CH': 'Spesen und Personal' } },
    label: { en: 'Merchant VAT number', 'de-CH': 'MWST-Nr. des Geschäfts' },
    description: {
      en: 'off (default): no field. on: for a receipt over CHF 400 you record the merchant VAT number.',
      'de-CH': 'off (Standard): kein Feld. on: bei einer Quittung über CHF 400 hältst du die MWST-Nr. des Geschäfts fest.',
    },
  },
  {
    key: 'spesen.invitation',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'hr.manage',
    dialCapability: 'customize',
    area: { id: 'E02', label: { en: 'Staff and expenses', 'de-CH': 'Spesen und Personal' } },
    label: { en: 'Client invitation', 'de-CH': 'Kundeneinladung' },
    description: {
      en: 'off (default): no field. on: for an invitation you record guests, venue and purpose.',
      'de-CH': 'off (Standard): kein Feld. on: bei einer Einladung hältst du Gäste, Lokal und Zweck fest.',
    },
  },
  {
    key: 'spesen.number_mask',
    schema: { type: 'string', maxLength: 40 },
    default: '',
    owningCapability: 'hr.manage',
    dialCapability: 'customize',
    area: { id: 'E02', label: { en: 'Staff and expenses', 'de-CH': 'Spesen und Personal' } },
    label: { en: 'Claim number', 'de-CH': 'Nummer der Abrechnung' },
    description: {
      en: 'Empty (default): no number. Otherwise a mask such as SP-{YYYY}-{NNN}, given at submit.',
      'de-CH': 'Leer (Standard): keine Nummer. Sonst eine Maske wie SP-{YYYY}-{NNN}, die beim Einreichen vergeben wird.',
    },
  },
  {
    key: 'spesen.period',
    schema: { type: 'enum', values: ['off', 'month'] },
    default: 'off',
    owningCapability: 'hr.manage',
    dialCapability: 'customize',
    area: { id: 'E02', label: { en: 'Staff and expenses', 'de-CH': 'Spesen und Personal' } },
    label: { en: 'Claim per month', 'de-CH': 'Abrechnung pro Monat' },
    description: {
      en: 'off (default): a claim has a title. month: it covers one month.',
      'de-CH': 'off (Standard): eine Abrechnung hat einen Titel. month: sie gilt für einen Monat.',
    },
  },
  {
    key: 'spesen.reject_copy',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'hr.manage',
    dialCapability: 'customize',
    area: { id: 'E02', label: { en: 'Staff and expenses', 'de-CH': 'Spesen und Personal' } },
    label: { en: 'Rejected into a new draft', 'de-CH': 'Abgelehnte in neuen Entwurf' },
    description: {
      en: 'off (default): a rejected claim stays as it is. on: its lines go into a new draft.',
      'de-CH': 'off (Standard): eine abgelehnte Abrechnung bleibt, wie sie ist. on: ihre Positionen kommen in einen neuen Entwurf.',
    },
  },
  {
    key: 'spesen.reglement',
    schema: { type: 'string', maxLength: 80 },
    default: '',
    owningCapability: 'hr.manage',
    dialCapability: 'customize',
    area: { id: 'E02', label: { en: 'Staff and expenses', 'de-CH': 'Spesen und Personal' } },
    label: { en: 'Approved expense regulations', 'de-CH': 'Genehmigtes Spesenreglement' },
    description: {
      en: 'Empty (default): none. Otherwise canton and approval date, such as ZH 2026-03-01, for the salary certificate.',
      'de-CH': 'Leer (Standard): keines. Sonst Kanton und Datum der Genehmigung, etwa ZH 2026-03-01, für den Lohnausweis.',
    },
  },
  // D243 cluster R, the Kasse: every cash.*, pos.* and vouchers.* row, one array per slice (src/core/cash/*/settingDefs.ts).
  ...CASH_SETTINGS,
  // --- D236 Einkauf: goods receipt (slice RCV) ---
  // ek-gr-over: the over-receipt posture moves from the I02 `goods_receipt_config` table into the registry (U4:
  // expand, migrate, then contract; `migrateReceiptConfigToSettings` in `core/procurement/receipt.ts` moves a stored
  // row). `accept_flag` (default, D100 / owner 11.08.2026): an over-delivery posts at its full quantity and is
  // flagged. `refuse`: nothing above the open quantity (`qty_exceeds_open`). `cap`: flagged up to
  // `goods_receipts.over_receipt_pct` of the ordered quantity, refused above it (`over_receipt`). It changes what
  // stock the books carry, so it is money path and human only (D202).
  {
    key: 'goods_receipts.over_receipt',
    schema: { type: 'enum', values: ['accept_flag', 'refuse', 'cap'] },
    default: 'accept_flag',
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Delivery above the ordered quantity', 'de-CH': 'Lieferung über der bestellten Menge' },
    description: {
      en: 'accept_flag (default): the receipt takes the full quantity and marks the excess. refuse: nothing above the open quantity. cap: marked up to the percentage below, refused above it.',
      'de-CH': 'accept_flag (Standard): Der Eingang nimmt die ganze Menge und markiert das Zuviel. refuse: nichts über der offenen Menge. cap: markiert bis zum Prozentsatz unten, darüber abgelehnt.',
    },
  },
  // ek-gr-over: the tolerance `cap` reads, a whole percentage of the ORDERED quantity, rounded down.
  {
    key: 'goods_receipts.over_receipt_pct',
    schema: { type: 'integer', min: 1, max: 100, unit: 'percent' },
    default: 10,
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Over-delivery tolerance', 'de-CH': 'Toleranz für Mehrlieferungen' },
    description: {
      en: 'Only with cap: how many percent of the ordered quantity a delivery may exceed the open quantity. 10 (default).',
      'de-CH': 'Nur mit cap: Um wie viele Prozent der bestellten Menge eine Lieferung die offene Menge übersteigen darf. 10 (Standard).',
    },
  },
  // ek-use-receipt-fx (decision e8, N6): the rate a foreign order's receipt values stock at. `receipt_day` (default
  // for a new book): the rate of the receipt's own date (OR Art. 960 and 960c, the acquisition day). `order`: the
  // rate the order was written at (today's behaviour). Every book that exists when generation 29 runs keeps
  // `order` as an explicit row (U3, `pinReceiptFxRateAtOrder` in `core/procurement/receipt.ts`).
  {
    key: 'goods_receipts.fx_rate_at',
    schema: { type: 'enum', values: ['receipt_day', 'order'] },
    default: 'receipt_day',
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Exchange rate for a goods receipt', 'de-CH': 'Kurs für den Wareneingang' },
    description: {
      en: 'receipt_day (default): a foreign order\'s goods enter stock at the rate of the receipt date. order: at the rate the order was written at.',
      'de-CH': 'receipt_day (Standard): Die Ware einer Bestellung in Fremdwährung kommt zum Kurs des Eingangstags ins Lager. order: zum Kurs, zu dem die Bestellung geschrieben wurde.',
    },
  },
  // ek-gr-cost-override (N4, N29): a receipt line whose unit cost differs from the order line. `override` (default):
  // allowed only with the per-call `costOverride: true` (D172), recorded as a `cost_override` event with who, when
  // and the reason when given (D204: the typed reason stays optional, the override flag stays); otherwise refused
  // `cost_override_required`. `refuse`: never. `free`: any cost, no flag (the behaviour before D236). The override
  // is denylisted for automation rules (`NOT_AUTOMATABLE_INPUTS`).
  {
    key: 'goods_receipts.cost_override',
    schema: { type: 'enum', values: ['override', 'refuse', 'free'] },
    default: 'override',
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Receipt cost other than the order', 'de-CH': 'Eingangswert abweichend von der Bestellung' },
    description: {
      en: 'override (default): a different unit cost needs an explicit override and is logged. refuse: the cost is always the order\'s. free: any cost, nothing logged.',
      'de-CH': 'override (Standard): Ein anderer Stückwert braucht eine ausdrückliche Übersteuerung und wird protokolliert. refuse: immer der Wert der Bestellung. free: jeder Wert, nichts protokolliert.',
    },
  },
  // ek-gr-carrier (Add now, off): the carrier and tracking fields on a receipt. Off (default): the Studio does not
  // show them; the engine keeps whatever a caller sends. A display choice, not money path.
  {
    key: 'goods_receipts.carrier_fields',
    schema: { type: 'boolean' },
    default: false,
    owningCapability: 'manage_master_data',
    dialCapability: 'customize',
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Carrier and tracking on a receipt', 'de-CH': 'Transporteur und Sendungsnummer im Eingang' },
    description: {
      en: 'Off (default): a receipt shows no carrier or tracking number. On: both fields show on the receipt.',
      'de-CH': 'Aus (Standard): Ein Eingang zeigt keinen Transporteur und keine Sendungsnummer. Ein: Beide Felder erscheinen im Eingang.',
    },
  },
  // ek-gr-multi-po (Add now, off): one delivery for several orders of the same supplier on one receipt. Off
  // (default): one order per receipt, as before. On: `goods_receipt_create` takes `poIds[]` of one supplier.
  {
    key: 'goods_receipts.multi_po',
    schema: { type: 'boolean' },
    default: false,
    owningCapability: 'manage_master_data',
    dialCapability: 'customize',
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'One receipt for several orders', 'de-CH': 'Ein Eingang für mehrere Bestellungen' },
    description: {
      en: 'Off (default): one order per receipt. On: a receipt may carry the lines of several open orders of the same supplier.',
      'de-CH': 'Aus (Standard): eine Bestellung pro Eingang. Ein: Ein Eingang kann Positionen mehrerer offener Bestellungen desselben Lieferanten tragen.',
    },
  },
  // --- D236 Einkauf: supplier prices, supplier performance, analytics, import and export ---
  // ek-price-breaks: a cheaper price from a minimum quantity. `off` (default, today): the resolver ignores
  // `minQty` and takes the latest valid row. `on`: the highest `minQty` not above the line's quantity wins.
  {
    key: 'purchasing.price_breaks',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    moneyPath: true,
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Quantity breaks in supplier prices', 'de-CH': 'Staffelpreise der Lieferanten' },
    description: {
      en: 'off (default): an order line takes the supplier price valid on its day, whatever the quantity. on: a price with a minimum quantity applies from that quantity on.',
      'de-CH': 'off (Standard): Eine Bestellposition nimmt den Lieferantenpreis, der an ihrem Tag gilt, egal welche Menge. on: Ein Preis mit Mindestmenge gilt ab dieser Menge.',
    },
  },
  // ek-price-valid-to: a price that ends. `off` (default, today): an end date is stored but ignored.
  {
    key: 'purchasing.price_valid_to',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    moneyPath: true,
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Supplier prices with an end date', 'de-CH': 'Lieferantenpreise mit Enddatum' },
    description: {
      en: 'off (default): a supplier price stays valid until a newer one starts. on: a price with an end date no longer applies after that day.',
      'de-CH': 'off (Standard): Ein Lieferantenpreis gilt, bis ein neuerer beginnt. on: Ein Preis mit Enddatum gilt nach diesem Tag nicht mehr.',
    },
  },
  // ek-price-import: import and export supplier price lists (CSV). `off` (default): the import refuses.
  {
    key: 'purchasing.price_import',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Import supplier price lists', 'de-CH': 'Preislisten der Lieferanten importieren' },
    description: {
      en: 'off (default): supplier prices are entered one by one. on: a CSV price list can be checked and imported; a row already there is skipped.',
      'de-CH': 'off (Standard): Lieferantenpreise werden einzeln erfasst. on: Eine CSV-Preisliste kann geprüft und importiert werden; eine schon vorhandene Zeile wird übersprungen.',
    },
  },
  // ek-use-price-learn (decision 11): a sent order writes its line prices into the supplier prices.
  {
    key: 'purchasing.learn_supplier_price',
    schema: { type: 'enum', values: ['off', 'on_send'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Learn supplier prices from orders', 'de-CH': 'Lieferantenpreise aus Bestellungen lernen' },
    description: {
      en: 'off (default): an order changes no supplier price. on_send: when an order is sent, each item line whose price differs from the supplier price adds a new supplier price from that day.',
      'de-CH': 'off (Standard): Eine Bestellung ändert keinen Lieferantenpreis. on_send: Beim Senden einer Bestellung ergibt jede Artikelposition mit anderem Preis einen neuen Lieferantenpreis ab diesem Tag.',
    },
  },
  // ek-use-item-cost (decision 11, e11): a purchase does not change the item. The alternatives write the line's
  // CHF unit cost into the item's purchase price as an audited item edit. Money path, human only.
  {
    key: 'purchasing.update_item_cost',
    schema: { type: 'enum', values: ['off', 'on_receipt', 'on_bill', 'on_send'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Item purchase price follows purchases', 'de-CH': 'Einkaufspreis des Artikels folgt dem Einkauf' },
    description: {
      en: 'off (default): a purchase never changes the item. on_receipt, on_bill, on_send: the item\'s purchase price takes the order line\'s price in CHF at the goods receipt, at the supplier bill, or when the order is sent. Only a person can change this.',
      'de-CH': 'off (Standard): Ein Einkauf ändert den Artikel nie. on_receipt, on_bill, on_send: Der Einkaufspreis des Artikels übernimmt den Preis der Bestellposition in CHF beim Wareneingang, bei der Lieferantenrechnung oder beim Senden der Bestellung. Nur eine Person kann das ändern.',
    },
  },
  // ek-perf-config: the scorecard's grace days, weights and alert thresholds. The defaults are I05's constants,
  // so a book that never sets them scores as before. A read only: a score never changes the books.
  {
    key: 'supplier_performance.grace_days',
    schema: { type: 'integer', min: 0, max: 30, unit: 'days' },
    default: 2,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Days a delivery may be late and still count as on time', 'de-CH': 'Tage, die eine Lieferung zu spät sein darf und noch pünktlich zählt' },
    description: {
      en: 'Days after the expected date a receipt still counts as on time in the supplier scorecard. 2 (default).',
      'de-CH': 'Tage nach dem erwarteten Datum, an denen ein Wareneingang in der Lieferantenbewertung noch als pünktlich zählt. 2 (Standard).',
    },
  },
  {
    key: 'supplier_performance.weight_otif',
    schema: { type: 'integer', min: 0, max: 100, unit: 'percent' },
    default: 40,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Weight of on time and in full', 'de-CH': 'Gewicht von pünktlich und vollständig' },
    description: {
      en: 'Weight of on time and in full deliveries in the overall supplier score. 40 (default). 0 leaves it out.',
      'de-CH': 'Gewicht der pünktlichen und vollständigen Lieferungen in der Gesamtnote. 40 (Standard). 0 lässt es weg.',
    },
  },
  {
    key: 'supplier_performance.weight_price',
    schema: { type: 'integer', min: 0, max: 100, unit: 'percent' },
    default: 25,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Weight of price variance', 'de-CH': 'Gewicht der Preisabweichung' },
    description: {
      en: 'Weight of the price variance between order and bill in the overall supplier score. 25 (default). 0 leaves it out.',
      'de-CH': 'Gewicht der Preisabweichung zwischen Bestellung und Rechnung in der Gesamtnote. 25 (Standard). 0 lässt es weg.',
    },
  },
  {
    key: 'supplier_performance.weight_override',
    schema: { type: 'integer', min: 0, max: 100, unit: 'percent' },
    default: 15,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Weight of overridden matches', 'de-CH': 'Gewicht der übersteuerten Abgleiche' },
    description: {
      en: 'Weight of the share of matches accepted outside the tolerance in the overall supplier score. 15 (default). 0 leaves it out.',
      'de-CH': 'Gewicht des Anteils der ausserhalb der Toleranz akzeptierten Abgleiche in der Gesamtnote. 15 (Standard). 0 lässt es weg.',
    },
  },
  {
    key: 'supplier_performance.weight_rejection',
    schema: { type: 'integer', min: 0, max: 100, unit: 'percent' },
    default: 10,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Weight of rejected goods', 'de-CH': 'Gewicht der zurückgewiesenen Ware' },
    description: {
      en: 'Weight of the share of receipt lines rejected at inspection in the overall supplier score. 10 (default). 0 leaves it out.',
      'de-CH': 'Gewicht des Anteils der bei der Prüfung zurückgewiesenen Eingangspositionen in der Gesamtnote. 10 (Standard). 0 lässt es weg.',
    },
  },
  {
    key: 'supplier_performance.weight_delay',
    schema: { type: 'integer', min: 0, max: 100, unit: 'percent' },
    default: 10,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Weight of the average delay', 'de-CH': 'Gewicht der durchschnittlichen Verspätung' },
    description: {
      en: 'Weight of the average delay in days in the overall supplier score. 10 (default). 0 leaves it out.',
      'de-CH': 'Gewicht der durchschnittlichen Verspätung in Tagen in der Gesamtnote. 10 (Standard). 0 lässt es weg.',
    },
  },
  {
    key: 'supplier_performance.alert_score',
    schema: { type: 'integer', min: 0, max: 100 },
    default: 70,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Warn below this supplier score', 'de-CH': 'Warnen unter dieser Lieferantennote' },
    description: {
      en: 'A supplier whose overall score falls below this value shows a warning. 70 (default). 0: no warning.',
      'de-CH': 'Ein Lieferant mit einer Gesamtnote unter diesem Wert zeigt eine Warnung. 70 (Standard). 0: keine Warnung.',
    },
  },
  {
    key: 'supplier_performance.alert_otif',
    schema: { type: 'integer', min: 0, max: 100, unit: 'percent' },
    default: 85,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Warn below this share on time and in full', 'de-CH': 'Warnen unter diesem Anteil pünktlich und vollständig' },
    description: {
      en: 'A supplier whose on time and in full share falls below this percent shows a warning. 85 (default). 0: no warning.',
      'de-CH': 'Ein Lieferant mit einem Anteil pünktlich und vollständig unter diesem Prozentwert zeigt eine Warnung. 85 (Standard). 0: keine Warnung.',
    },
  },
  // ek-ana-thresholds: the procurement analytics thresholds, today's constants as defaults. Reads only.
  {
    key: 'procurement_analytics.stall_days',
    schema: { type: 'integer', min: 1, max: 365, unit: 'days' },
    default: 14,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Days until a requisition counts as stalled', 'de-CH': 'Tage, bis eine Bestellanforderung als stehend gilt' },
    description: {
      en: 'A requisition waiting longer than this in one status is flagged as stalled in the purchasing analysis. 14 (default).',
      'de-CH': 'Eine Bestellanforderung, die länger in einem Status wartet, wird in der Einkaufsauswertung als stehend markiert. 14 (Standard).',
    },
  },
  {
    key: 'procurement_analytics.anomaly_days',
    schema: { type: 'integer', min: 1, max: 365, unit: 'days' },
    default: 30,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Days the anomaly list looks back', 'de-CH': 'Tage, die die Auffälligkeiten zurückschauen' },
    description: {
      en: 'How many days back the purchasing anomalies are searched. 30 (default).',
      'de-CH': 'Wie viele Tage zurück die Auffälligkeiten im Einkauf gesucht werden. 30 (Standard).',
    },
  },
  {
    key: 'procurement_analytics.anomaly_price_pct',
    schema: { type: 'integer', min: 0, max: 100, unit: 'percent' },
    default: 5,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Price variance that counts as large', 'de-CH': 'Preisabweichung, die als gross gilt' },
    description: {
      en: 'A bill price above the order price by more than this percent shows as an anomaly. 5 (default).',
      'de-CH': 'Ein Rechnungspreis, der mehr als diesen Prozentsatz über dem Bestellpreis liegt, erscheint als Auffälligkeit. 5 (Standard).',
    },
  },
  {
    key: 'procurement_analytics.anomaly_commitment_chf',
    schema: { type: 'integer', min: 0, max: 10000000 },
    default: 1000,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Old open orders from this amount (CHF)', 'de-CH': 'Alte offene Bestellungen ab diesem Betrag (CHF)' },
    description: {
      en: 'Open order value older than 90 days above this amount in CHF shows as an anomaly. 1000 (default).',
      'de-CH': 'Offener Bestellwert, älter als 90 Tage und über diesem Betrag in CHF, erscheint als Auffälligkeit. 1000 (Standard).',
    },
  },
  {
    key: 'procurement_analytics.anomaly_grir_chf',
    schema: { type: 'integer', min: 0, max: 10000000 },
    default: 1000,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Received but not billed from this amount (CHF)', 'de-CH': 'Erhalten, nicht verrechnet ab diesem Betrag (CHF)' },
    description: {
      en: 'Goods received but not billed above this amount in CHF show as an anomaly. 1000 (default).',
      'de-CH': 'Erhaltene, nicht verrechnete Ware über diesem Betrag in CHF erscheint als Auffälligkeit. 1000 (Standard).',
    },
  },
  // ek-ana-liquidity: open order commitments as an outflow in the liquidity plan. `off` (default, today).
  // D254 item 4: money path and human only, as every forecast key: a forecast drives payment decisions, so a person
  // sets it and an agent only proposes. The default does not move.
  {
    key: 'purchasing.in_liquidity',
    schema: { type: 'enum', values: ['off', 'open_commitments'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Open orders in the liquidity plan', 'de-CH': 'Offene Bestellungen im Liquiditätsplan' },
    description: {
      en: 'off (default): the liquidity plan shows no purchase orders. open_commitments: the open value of sent orders shows as an outflow on its expected date.',
      'de-CH': 'off (Standard): Der Liquiditätsplan zeigt keine Bestellungen. open_commitments: Der offene Wert gesendeter Bestellungen erscheint als Abfluss an ihrem erwarteten Datum.',
    },
  },
  // D251 item 4 (A40 x D250): on a forecast for chosen accounts, a customer payment whose account the books cannot
  // pin down (an old or migrated invoice with no snapshot, a frozen account archived since). `unknown` (default): counted on
  // the chosen accounts and marked, A40's rule. `current`: today's account. A resolve that refuses and an IBAN that
  // cannot carry the bill are marked under both. The full forecast never reads it. No pin (D251).
  // D254 items 1 and 2: a frozen account whose IBAN was edited since and an invoice issued without a payment part are
  // unpinned too.
  {
    key: 'liquidity.unpinned_receipt_account',
    schema: { type: 'enum', values: ['unknown', 'current'] },
    default: 'unknown',
    owningCapability: 'manage_settings',
    dialCapability: 'pay',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'A40', label: { en: 'Payment timing', 'de-CH': 'Zahlungsplanung' } },
    label: { en: 'Customer payments without a known account', 'de-CH': 'Kundenzahlungen ohne bekanntes Konto' },
    description: {
      en: 'unknown (default): on a forecast for some accounts, a customer payment whose account the books cannot tell is counted there and marked as account unknown. current: it goes to the account an invoice issued today would name, else it stays marked.',
      'de-CH': 'unknown (Standard): In einer Prognose für einzelne Konten zählt eine Kundenzahlung, deren Konto die Buchhaltung nicht kennt, auf diesen Konten und ist als Konto unbekannt markiert. current: Sie zählt auf dem Konto, das eine heute ausgestellte Rechnung nennen würde, sonst bleibt sie markiert.',
    },
  },
  // D254 item 3 (A40 x D251): on a forecast for chosen accounts, the account a dunned invoice's receipt lands on.
  // `latest_reminder` (default): the account its latest SENT reminder named (`dunning_item.reminder_account`), else
  // the invoice's own. `invoice`: the invoice's own account, the behaviour before D254. The full forecast never reads it.
  {
    key: 'liquidity.dunned_receipt_account',
    schema: { type: 'enum', values: ['latest_reminder', 'invoice'] },
    default: 'latest_reminder',
    owningCapability: 'manage_settings',
    dialCapability: 'pay',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'A40', label: { en: 'Payment timing', 'de-CH': 'Zahlungsplanung' } },
    label: { en: 'Account of a reminded customer payment', 'de-CH': 'Konto einer gemahnten Kundenzahlung' },
    description: {
      en: "latest_reminder (default): on a forecast for some accounts, a reminded invoice's payment counts on the account its latest sent reminder named, else on the invoice's own; a reminder account archived or edited since follows liquidity.unpinned_receipt_account. invoice: always on the invoice's own account.",
      'de-CH': 'latest_reminder (Standard): In einer Prognose für einzelne Konten zählt die Zahlung einer gemahnten Rechnung auf dem Konto, das die letzte versandte Mahnung nannte, sonst auf dem der Rechnung; ein seither archiviertes oder geändertes Konto der Mahnung folgt liquidity.unpinned_receipt_account. invoice: immer auf dem Konto der Rechnung.',
    },
  },
  // D254 item 5 (A40 x A15): which reminder letters count for `liquidity.dunned_receipt_account`. `sent_or_posted`
  // (default): emailed, or marked posted by a person (`mark_dunning_letter_posted`). `issued`: every issued letter.
  // `emailed_only`: a letter whose email was delivered only (critic r2 MAJOR: a posted letter the relay then confirmed
  // counts by that email; one whose email was on the wire follows liquidity.unconfirmed_reminder). The full forecast never
  // reads it. No pin (D254).
  {
    key: 'liquidity.reminder_counts_when',
    schema: { type: 'enum', values: ['sent_or_posted', 'issued', 'emailed_only'] },
    default: 'sent_or_posted',
    owningCapability: 'manage_settings',
    dialCapability: 'pay',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'A40', label: { en: 'Payment timing', 'de-CH': 'Zahlungsplanung' } },
    label: { en: 'Which reminders count', 'de-CH': 'Welche Mahnungen zählen' },
    description: {
      en: 'sent_or_posted (default): on a forecast for some accounts, a reminder counts once it was emailed or marked as sent by post. issued: every issued reminder counts. emailed_only: only a reminder whose email was delivered counts, also one marked as sent by post.',
      'de-CH': 'sent_or_posted (Standard): In einer Prognose für einzelne Konten zählt eine Mahnung, sobald sie per E-Mail versandt oder als per Post versandt markiert ist. issued: Jede ausgestellte Mahnung zählt. emailed_only: Nur eine Mahnung, deren E-Mail zugestellt wurde, zählt, auch eine als per Post versandt markierte.',
    },
  },
  // D254 item 6 (A40 x A15): a reminder whose email outcome is unknown (`dispatching`). `unknown` (default): where it
  // names another account than the receipt lands on without it, counted and tagged account_unknown. `sent`: counted as
  // sent, as the dunning module treats it. `ignore`: never counted (D254 items 1 to 4). The full forecast never reads it.
  {
    key: 'liquidity.unconfirmed_reminder',
    schema: { type: 'enum', values: ['unknown', 'sent', 'ignore'] },
    default: 'unknown',
    owningCapability: 'manage_settings',
    dialCapability: 'pay',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'A40', label: { en: 'Payment timing', 'de-CH': 'Zahlungsplanung' } },
    label: { en: 'Reminder with an unknown send outcome', 'de-CH': 'Mahnung mit unklarem Versand' },
    description: {
      en: "unknown (default): on a forecast for some accounts, a reminder whose email outcome is unknown and that names another account marks the payment as account unknown. sent: it counts as sent. ignore: it does not count.",
      'de-CH': 'unknown (Standard): In einer Prognose für einzelne Konten markiert eine Mahnung, deren E-Mail-Versand unklar ist und die ein anderes Konto nennt, die Zahlung als Konto unbekannt. sent: Sie zählt als versandt. ignore: Sie zählt nicht.',
    },
  },
  // D254 item 7 (A40 x A15): which counted reminder is the latest. `sent_at` (default): the one the customer received
  // last, by the day it was emailed or posted (a D174 re-dated letter by when it went out). `run_date`: the latest run
  // date (D254 items 1 to 4). The full forecast never reads it.
  {
    key: 'liquidity.latest_reminder_by',
    schema: { type: 'enum', values: ['sent_at', 'run_date'] },
    default: 'sent_at',
    owningCapability: 'manage_settings',
    dialCapability: 'pay',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'A40', label: { en: 'Payment timing', 'de-CH': 'Zahlungsplanung' } },
    label: { en: 'Latest reminder', 'de-CH': 'Letzte Mahnung' },
    description: {
      en: 'sent_at (default): the latest reminder is the one the customer received last, by the day it was emailed or posted. run_date: the one with the latest run date.',
      'de-CH': 'sent_at (Standard): Die letzte Mahnung ist die, die der Kunde zuletzt erhielt, nach dem Tag des E-Mail- oder Postversands. run_date: die mit dem jüngsten Laufdatum.',
    },
  },
  // D254 item 8 (A40): a payment plan for chosen accounts and the receipts it cannot place (account_unknown).
  // `exclude` (default): the plan does not rely on them; floors and refusals behave as if they were absent, and the
  // plan names their count and sum. `include`: they are counted, the behaviour before D254.
  {
    key: 'liquidity.plan_unknown_receipts',
    schema: { type: 'enum', values: ['exclude', 'include'] },
    default: 'exclude',
    owningCapability: 'manage_settings',
    dialCapability: 'pay',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'A40', label: { en: 'Payment timing', 'de-CH': 'Zahlungsplanung' } },
    label: { en: 'Payments of unknown account in the payment plan', 'de-CH': 'Zahlungen mit unbekanntem Konto im Zahlungsplan' },
    description: {
      en: 'exclude (default): a payment plan for some accounts does not count on customer payments whose account is unknown; it shows their number and sum. include: it counts them.',
      'de-CH': 'exclude (Standard): Ein Zahlungsplan für einzelne Konten rechnet nicht mit Kundenzahlungen, deren Konto unbekannt ist; er zeigt ihre Anzahl und Summe. include: Er rechnet mit ihnen.',
    },
  },
  // ek-io-import: purchase orders from a file (CSV, or the bexio export at the switch). `off` (default).
  {
    key: 'purchasing.po_import',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Import purchase orders', 'de-CH': 'Bestellungen importieren' },
    description: {
      en: 'off (default): orders are entered in TILL. on: a CSV file of orders can be checked and imported as drafts; a file already imported adds nothing.',
      'de-CH': 'off (Standard): Bestellungen werden in TILL erfasst. on: Eine CSV-Datei mit Bestellungen kann geprüft und als Entwürfe importiert werden; eine schon importierte Datei ergibt nichts Neues.',
    },
  },
  // --- D236 Einkauf: requisitions, reorder and requests for quotation (REQ) ---
  // ek-req-fraction (decision e12): a requisition line in a fraction of a unit (2.5 m) while a PO orders whole
  // units. `refuse` (default): refused at submit with qty_not_convertible, so nothing is approved that cannot be
  // ordered in full. `round_up`: the order carries the next whole unit and the whole request converts.
  {
    key: 'requisitions.fractional_qty',
    schema: { type: 'enum', values: ['refuse', 'round_up'] },
    default: 'refuse',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Requisition in part of a unit', 'de-CH': 'Anforderung in Teilen einer Einheit' },
    description: {
      en: 'refuse (default): a requisition for 2.5 units is refused when you submit it, because an order takes whole units. round_up: the order takes the next whole unit (3).',
      'de-CH': 'refuse (Standard): Eine Anforderung über 2,5 Einheiten wird beim Einreichen abgelehnt, weil eine Bestellung ganze Einheiten nimmt. round_up: Die Bestellung nimmt die nächste ganze Einheit (3).',
    },
  },
  // ek-req-threshold (decisions e9, e17): approval only from this estimated amount on, whole Rappen, net, CHF.
  // 1 (default) is today's rule: every request above CHF 0.00 needs one approval. 0: no approval at all.
  {
    key: 'requisitions.approval_threshold_rappen',
    schema: { type: 'integer', min: 0, max: 100_000_000_000 },
    default: 1,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    humanOnly: true,
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Approval from this amount', 'de-CH': 'Freigabe ab diesem Betrag' },
    description: {
      en: 'In Rappen, net, CHF. A requisition estimated below it is approved when submitted. 1 (default): every request above CHF 0.00 needs approval. 0: no request needs approval.',
      'de-CH': 'In Rappen, netto, CHF. Eine Anforderung darunter ist mit dem Einreichen freigegeben. 1 (Standard): Jede Anforderung über CHF 0.00 braucht eine Freigabe. 0: Keine Anforderung braucht eine Freigabe.',
    },
  },
  // ek-req-approver: who may approve. `writers` (default): anyone who may edit master data (today). Otherwise a
  // comma-separated list of member ids; A24 stays the gate underneath.
  {
    key: 'requisitions.approvers',
    schema: { type: 'string', maxLength: 2000 },
    default: 'writers',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    humanOnly: true,
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Who approves requisitions', 'de-CH': 'Wer Anforderungen freigibt' },
    description: {
      en: 'writers (default): everyone who may edit master data. Or a comma-separated list of members: only they approve.',
      'de-CH': 'writers (Standard): Alle, die Stammdaten bearbeiten dürfen. Oder eine Liste von Mitgliedern, durch Kommas getrennt: nur sie geben frei.',
    },
  },
  // ek-req-self: whether a PERSON may approve their own request. The agent never may (D161.2), whatever this says.
  {
    key: 'requisitions.self_approve',
    schema: { type: 'enum', values: ['allowed', 'forbidden'] },
    default: 'allowed',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    humanOnly: true,
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Approve your own requisition', 'de-CH': 'Eigene Anforderung freigeben' },
    description: {
      en: 'allowed (default): a person may approve a request they raised. forbidden: someone else must approve it. The agent never approves its own request.',
      'de-CH': 'allowed (Standard): Eine Person darf eine eigene Anforderung freigeben. forbidden: Jemand anders muss sie freigeben. Der Agent gibt nie eine eigene Anforderung frei.',
    },
  },
  // ek-need-max: top the reorder up to the item's maximum in whole packs (order multiple). Off (default): the
  // reorder quantity is the shortfall below the reorder point, as today.
  {
    key: 'purchasing.reorder_to_max',
    schema: { type: 'boolean' },
    default: false,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Reorder up to the maximum, in whole packs', 'de-CH': 'Bis zum Höchstbestand nachbestellen, in ganzen Gebinden' },
    description: {
      en: 'Off (default): the reorder quantity fills the gap below the reorder point. On: it fills up to the maximum stock, rounded up to the order multiple.',
      'de-CH': 'Aus (Standard): Die Nachbestellung füllt die Lücke unter dem Meldebestand. Ein: Sie füllt bis zum Höchstbestand, aufgerundet auf das Bestellvielfache.',
    },
  },
  // ek-need-location: a reorder point per location. Off (default): one point per item over all locations.
  {
    key: 'purchasing.reorder_by_location',
    schema: { type: 'boolean' },
    default: false,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Reorder point per location', 'de-CH': 'Meldebestand pro Lagerort' },
    description: {
      en: 'Off (default): one reorder point per item, over all locations. On: each location can have its own point; the reorder list shows each location that is short.',
      'de-CH': 'Aus (Standard): Ein Meldebestand pro Artikel über alle Lagerorte. Ein: Jeder Lagerort kann einen eigenen haben; die Liste «Nachbestellen» zeigt jeden Lagerort, dem etwas fehlt.',
    },
  },
  // ek-need-auto: below the reorder point a draft order appears by itself (the scheduler, as the owner seat). A
  // draft is never sent without a person (P8). Off (default).
  {
    key: 'purchasing.reorder_auto',
    schema: { type: 'enum', values: ['off', 'draft'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Draft an order below the reorder point', 'de-CH': 'Unter dem Meldebestand eine Bestellung entwerfen' },
    description: {
      en: 'off (default): nothing happens by itself; the reorder list shows what to order. draft: TILL drafts one order per supplier by itself and never sends it.',
      'de-CH': 'off (Standard): Nichts geschieht von selbst; die Liste «Nachbestellen» zeigt, was zu bestellen ist. draft: TILL entwirft selbst eine Bestellung pro Lieferant und sendet sie nie.',
    },
  },
  // ek-need-notify: below the reorder point a Pendenz appears instead. Off (default).
  {
    key: 'purchasing.reorder_notify',
    schema: { type: 'boolean' },
    default: false,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Pendenz below the reorder point', 'de-CH': 'Pendenz unter dem Meldebestand' },
    description: {
      en: 'Off (default): no Pendenz. On: an item below its reorder point, not yet on order, shows under Pendenzen.',
      'de-CH': 'Aus (Standard): Keine Pendenz. Ein: Ein Artikel unter dem Meldebestand, der noch nicht bestellt ist, erscheint unter Pendenzen.',
    },
  },
  // ek-need-mto: items marked "bought for each order" are ordered per sales order, never from the reorder list.
  {
    key: 'purchasing.buy_on_order',
    schema: { type: 'boolean' },
    default: false,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Items bought for each order', 'de-CH': 'Artikel pro Auftrag einkaufen' },
    description: {
      en: 'Off (default): every item is reordered from stock. On: an item marked so is bought for each sales order: a confirmed order raises a requisition for it, and it never shows on the reorder list.',
      'de-CH': 'Aus (Standard): Jeder Artikel wird ab Lager nachbestellt. Ein: Ein so markierter Artikel wird pro Auftrag eingekauft: Ein bestätigter Auftrag löst eine Anforderung aus, und er erscheint nie in «Nachbestellen».',
    },
  },
  // ek-use-backorder: a sales order's backorder (ordered, not deliverable from stock) raises a requisition for
  // the missing quantity. Off (default).
  {
    key: 'purchasing.backorder_requisition',
    schema: { type: 'boolean' },
    default: false,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Requisition from a backorder', 'de-CH': 'Anforderung aus einem Lieferrückstand' },
    description: {
      en: 'Off (default): a backorder waits for you. On: for a confirmed sales order whose stock is short, TILL raises a draft requisition for the missing quantity.',
      'de-CH': 'Aus (Standard): Ein Lieferrückstand wartet auf dich. Ein: Fehlt für einen bestätigten Auftrag Ware, entwirft TILL eine Anforderung über die fehlende Menge.',
    },
  },
  // ek-rfq-print: a draft order prints and mails as "Anfrage", never as "Bestellung". Off (default).
  {
    key: 'purchasing.rfq_documents',
    schema: { type: 'boolean' },
    default: false,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Draft as request for quotation', 'de-CH': 'Entwurf als Anfrage' },
    description: {
      en: 'Off (default): a draft order has no document. On: a draft can be printed or mailed, titled "Anfrage", without ordering anything.',
      'de-CH': 'Aus (Standard): Ein Bestellentwurf hat kein Dokument. Ein: Ein Entwurf lässt sich als «Anfrage» drucken oder mailen, ohne etwas zu bestellen.',
    },
  },
  // ek-rfq-alternatives, ek-rfq-compare: ask other suppliers for the same lines and compare line by line. Off.
  {
    key: 'purchasing.alternatives',
    schema: { type: 'boolean' },
    default: false,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Ask several suppliers', 'de-CH': 'Mehrere Lieferanten anfragen' },
    description: {
      en: 'Off (default): one draft, one supplier. On: copy a draft to other suppliers, compare their prices line by line and order where it is cheapest.',
      'de-CH': 'Aus (Standard): Ein Entwurf, ein Lieferant. Ein: Einen Entwurf an weitere Lieferanten kopieren, die Preise Zeile für Zeile vergleichen und dort bestellen, wo es am günstigsten ist.',
    },
  },
  // ek-rfq-close-others: what ordering one alternative does to the others. cancel (default) or keep.
  {
    key: 'purchasing.alternatives_on_order',
    schema: { type: 'enum', values: ['cancel', 'keep'] },
    default: 'cancel',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'The other requests when you order one', 'de-CH': 'Die anderen Anfragen beim Bestellen' },
    description: {
      en: 'cancel (default): ordering one alternative cancels the other drafts. keep: they stay open.',
      'de-CH': 'cancel (Standard): Bestellst du eine Alternative, werden die anderen Entwürfe storniert. keep: Sie bleiben offen.',
    },
  },
  // --- D236 Einkauf: the three-way match (I04 engine, D02 match_bill its facade) ---
  // ek-match-tolerance (decision e2): ONE tolerance pair for both match verbs. A new book: 2 %, at least CHF 1.00.
  // A book that already holds `three_way_match` rows keeps the I04 pair (2 %, CHF 10.00) as stored rows
  // (`pinMatchToleranceI04`, generation 29). Money path, human only (D202).
  {
    key: 'purchasing.match_tolerance_bp',
    schema: { type: 'integer', min: 0, max: 10000 },
    default: 200,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Match tolerance (basis points)', 'de-CH': 'Toleranz im Abgleich (Basispunkte)' },
    description: {
      en: 'How far a supplier bill may differ from the value received at the order price, in basis points of that value (200 = 2 %). The larger of this and the floor applies.',
      'de-CH': 'Wie weit eine Lieferantenrechnung vom Wert des Eingangs zum Bestellpreis abweichen darf, in Basispunkten dieses Werts (200 = 2 %). Es gilt der grössere Wert von diesem und dem Minimum.',
    },
  },
  {
    key: 'purchasing.match_tolerance_floor_rappen',
    schema: { type: 'integer', min: 0, max: 100000000 },
    default: 100,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Match tolerance, at least (Rappen)', 'de-CH': 'Toleranz im Abgleich, mindestens (Rappen)' },
    description: {
      en: 'The smallest difference a match always accepts, in Rappen (100 = CHF 1.00), so a small order is not refused over a few Rappen.',
      'de-CH': 'Die kleinste Abweichung, die ein Abgleich immer annimmt, in Rappen (100 = CHF 1.00), damit eine kleine Bestellung nicht an ein paar Rappen scheitert.',
    },
  },
  // ek-match-fx (decision e14, N24): a foreign order is matched in its own currency, so a rate move between
  // order and bill is never read as a price variance. Existing books keep `base` as a stored row
  // (`pinMatchCurrencyBase`, generation 29). Money path, human only.
  {
    key: 'purchasing.match_currency',
    schema: { type: 'enum', values: ['document', 'base'] },
    default: 'document',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Currency of the match', 'de-CH': 'Währung im Abgleich' },
    description: {
      en: 'document (default): an order and its bill in the same foreign currency are compared in that currency. base: always in CHF at the booked rates.',
      'de-CH': 'document (Standard): Bestellung und Rechnung in derselben Fremdwährung werden in dieser Währung verglichen. base: immer in CHF zu den gebuchten Kursen.',
    },
  },
  // ek-use-pay-gate (decision e3): the match state on the bill and in the payment run. `show` never blocks;
  // `hold` makes a bill with an order and an unresolved price variance wait for an override (D100: the
  // quantity leg never holds). No stored use before this key, so the default is free (U3).
  {
    key: 'purchasing.match_pay_gate',
    schema: { type: 'enum', values: ['show', 'hold'] },
    default: 'show',
    owningCapability: 'manage_settings',
    dialCapability: 'pay',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Match before payment', 'de-CH': 'Abgleich vor der Zahlung' },
    description: {
      en: 'show (default): the bill and the payment run show the match state and never stop a payment. hold: a bill with an order and an open price variance waits until someone overrides or fixes it.',
      'de-CH': 'show (Standard): Rechnung und Zahllauf zeigen den Abgleich und halten keine Zahlung an. hold: Eine Rechnung mit Bestellung und offener Preisabweichung wartet, bis jemand sie freigibt oder korrigiert.',
    },
  },
  // ek-match-policy (decision e4): bill what was received (today) or what was ordered (services without a receipt).
  {
    key: 'purchasing.bill_control',
    schema: { type: 'enum', values: ['received', 'ordered'] },
    default: 'received',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    moneyPath: true,
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Bill against', 'de-CH': 'Verrechnen nach' },
    description: {
      en: 'received (default): a bill is matched against the quantity received and not yet billed. ordered: against the quantity ordered and not yet billed, for services without a receipt.',
      'de-CH': 'received (Standard): Eine Rechnung wird gegen die erhaltene, noch nicht verrechnete Menge abgeglichen. ordered: gegen die bestellte, noch nicht verrechnete Menge, für Dienstleistungen ohne Wareneingang.',
    },
  },
  // ek-match-vat (N25): the bill's VAT code against the order (or receipt) line code. A flag, never a hold.
  {
    key: 'purchasing.match_vat_check',
    schema: { type: 'enum', values: ['flag', 'off'] },
    default: 'flag',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Check the VAT code in the match', 'de-CH': 'MWST-Code im Abgleich prüfen' },
    description: {
      en: 'flag (default): the match marks a bill whose VAT code differs from the order line. off: no check.',
      'de-CH': 'flag (Standard): Der Abgleich markiert eine Rechnung, deren MWST-Code von der Bestellposition abweicht. off: keine Prüfung.',
    },
  },
  // ek-match-charges (N26): freight or a surcharge on the bill. `variance` (default, today) leaves it in the
  // variance; `split` takes it out before the comparison; `landed_cost` also proposes it as Bezugskosten.
  {
    key: 'purchasing.bill_charges',
    schema: { type: 'enum', values: ['variance', 'split', 'landed_cost'] },
    default: 'variance',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    moneyPath: true,
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Freight and surcharges on a bill', 'de-CH': 'Fracht und Zuschläge auf der Rechnung' },
    description: {
      en: 'variance (default): they count as a difference to the order. split: they are set apart before the match. landed_cost: set apart and proposed as landed costs.',
      'de-CH': 'variance (Standard): Sie zählen als Abweichung zur Bestellung. split: Sie werden vor dem Abgleich abgezogen. landed_cost: abgezogen und als Bezugskosten vorgeschlagen.',
    },
  },
  // ek-use-match-price: the price a received quantity is valued at in the match.
  {
    key: 'purchasing.match_price_basis',
    schema: { type: 'enum', values: ['order', 'receipt'] },
    default: 'order',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    moneyPath: true,
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Price in the match', 'de-CH': 'Preis im Abgleich' },
    description: {
      en: 'order (default): the current order price. receipt: the price frozen on the receipt, so an amendment changes only what arrives after it.',
      'de-CH': 'order (Standard): der aktuelle Bestellpreis. receipt: der beim Wareneingang festgehaltene Preis, damit eine Änderung nur nachher Eintreffendes betrifft.',
    },
  },
  // ek-match-capture: a captured bill proposes its order (supplier, reference, amount). A proposal, never a match.
  {
    key: 'purchasing.capture_proposes_po',
    schema: { type: 'boolean' },
    default: false,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Propose the order for a captured bill', 'de-CH': 'Bestellung zu einer erfassten Rechnung vorschlagen' },
    description: {
      en: 'Off (default): a bill is matched to the order you pick. On: TILL proposes the order by supplier, reference and amount; you still confirm the match.',
      'de-CH': 'Aus (Standard): Eine Rechnung wird gegen die Bestellung abgeglichen, die du wählst. Ein: TILL schlägt die Bestellung nach Lieferant, Referenz und Betrag vor; du bestätigst den Abgleich.',
    },
  },
  // --- D236 Einkauf: Bezugskosten (slice LC) ---
  // ek-lc-variance: the account a voucher's non-capitalizable share books to when the voucher names none
  // (issued units, a standard-cost item). Empty (default): no fallback, a voucher that needs one is refused
  // `variance_account_required` as today. An account NUMBER, resolved in the workspace chart. Money path.
  {
    key: 'landed_costs.variance_account',
    schema: { type: 'string', maxLength: 20 },
    default: '',
    owningCapability: 'procurement.landed_cost',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Variance account for landed costs', 'de-CH': 'Abweichungskonto für Bezugskosten' },
    description: {
      en: 'The account number the share of a landed cost that cannot go into stock is booked to (goods already sold, standard-cost items), when the voucher names none. Empty (default): the voucher must name one.',
      'de-CH': 'Die Kontonummer, auf die der Teil der Bezugskosten gebucht wird, der nicht in den Bestand kann (bereits verkaufte Ware, Artikel zu Standardkosten), wenn der Beleg keines nennt. Leer (Standard): Der Beleg muss eines nennen.',
    },
  },
  // ek-lc-estimate: an estimated landed cost at receipt, cleared later with the bill. `off` (default, today):
  // the estimated flag is stored only and no voucher may clear another. `on`: a voucher may name the
  // estimated voucher it clears (`trueUpOfVoucherId`); its confirm reverses the estimate and books the
  // actual in one transaction. Money path.
  {
    key: 'landed_costs.estimates',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'procurement.landed_cost',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Estimated landed costs', 'de-CH': 'Geschätzte Bezugskosten' },
    description: {
      en: 'off (default): an estimate is only a mark on the voucher. on: a later voucher with the actual costs clears the estimate; confirming it reverses the estimate and books the actual figures.',
      'de-CH': 'off (Standard): Eine Schätzung ist nur ein Vermerk auf dem Beleg. on: Ein späterer Beleg mit den effektiven Kosten bereinigt die Schätzung; seine Bestätigung storniert die Schätzung und bucht die effektiven Beträge.',
    },
  },
  // ek-lc-default-method: the split a new voucher takes when it names none and all its cost lines are of
  // this type. by_value (default) is today's split for every type.
  {
    key: 'landed_costs.default_method.freight',
    schema: { type: 'enum', values: ['by_value', 'by_qty', 'by_weight', 'by_volume', 'equal'] },
    default: 'by_value',
    owningCapability: 'procurement.landed_cost',
    dialCapability: 'customize',
    moneyPath: true,
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Default split for freight', 'de-CH': 'Standard-Verteilschlüssel für Fracht' },
    description: {
      en: 'How a new voucher whose cost lines are all freight spreads them over the goods, unless the voucher says otherwise. by_value (default), by_qty, by_weight, by_volume (only where every item has the measure), equal.',
      'de-CH': 'Wie ein neuer Beleg, dessen Kostenzeilen alle Fracht sind, sie auf die Ware verteilt, wenn der Beleg nichts anderes sagt. by_value (Standard), by_qty, by_weight, by_volume (nur wenn jeder Artikel das Mass hat), equal.',
    },
  },
  {
    key: 'landed_costs.default_method.duty',
    schema: { type: 'enum', values: ['by_value', 'by_qty', 'by_weight', 'by_volume', 'equal'] },
    default: 'by_value',
    owningCapability: 'procurement.landed_cost',
    dialCapability: 'customize',
    moneyPath: true,
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Default split for customs duty', 'de-CH': 'Standard-Verteilschlüssel für Zoll' },
    description: {
      en: 'How a new voucher whose cost lines are all customs duty spreads them over the goods, unless the voucher says otherwise. by_value (default), by_qty, by_weight, by_volume (only where every item has the measure), equal.',
      'de-CH': 'Wie ein neuer Beleg, dessen Kostenzeilen alle Zoll sind, sie auf die Ware verteilt, wenn der Beleg nichts anderes sagt. by_value (Standard), by_qty, by_weight, by_volume (nur wenn jeder Artikel das Mass hat), equal.',
    },
  },
  {
    key: 'landed_costs.default_method.insurance',
    schema: { type: 'enum', values: ['by_value', 'by_qty', 'by_weight', 'by_volume', 'equal'] },
    default: 'by_value',
    owningCapability: 'procurement.landed_cost',
    dialCapability: 'customize',
    moneyPath: true,
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Default split for insurance', 'de-CH': 'Standard-Verteilschlüssel für Versicherung' },
    description: {
      en: 'How a new voucher whose cost lines are all insurance spreads them over the goods, unless the voucher says otherwise. by_value (default), by_qty, by_weight, by_volume (only where every item has the measure), equal.',
      'de-CH': 'Wie ein neuer Beleg, dessen Kostenzeilen alle Versicherung sind, sie auf die Ware verteilt, wenn der Beleg nichts anderes sagt. by_value (Standard), by_qty, by_weight, by_volume (nur wenn jeder Artikel das Mass hat), equal.',
    },
  },
  {
    key: 'landed_costs.default_method.handling',
    schema: { type: 'enum', values: ['by_value', 'by_qty', 'by_weight', 'by_volume', 'equal'] },
    default: 'by_value',
    owningCapability: 'procurement.landed_cost',
    dialCapability: 'customize',
    moneyPath: true,
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Default split for handling', 'de-CH': 'Standard-Verteilschlüssel für Handling' },
    description: {
      en: 'How a new voucher whose cost lines are all handling spreads them over the goods, unless the voucher says otherwise. by_value (default), by_qty, by_weight, by_volume (only where every item has the measure), equal.',
      'de-CH': 'Wie ein neuer Beleg, dessen Kostenzeilen alle Handling sind, sie auf die Ware verteilt, wenn der Beleg nichts anderes sagt. by_value (Standard), by_qty, by_weight, by_volume (nur wenn jeder Artikel das Mass hat), equal.',
    },
  },
  {
    key: 'landed_costs.default_method.brokerage',
    schema: { type: 'enum', values: ['by_value', 'by_qty', 'by_weight', 'by_volume', 'equal'] },
    default: 'by_value',
    owningCapability: 'procurement.landed_cost',
    dialCapability: 'customize',
    moneyPath: true,
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Default split for forwarder fees', 'de-CH': 'Standard-Verteilschlüssel für Speditionsgebühr' },
    description: {
      en: 'How a new voucher whose cost lines are all forwarder fees spreads them over the goods, unless the voucher says otherwise. by_value (default), by_qty, by_weight, by_volume (only where every item has the measure), equal.',
      'de-CH': 'Wie ein neuer Beleg, dessen Kostenzeilen alle Speditionsgebühr sind, sie auf die Ware verteilt, wenn der Beleg nichts anderes sagt. by_value (Standard), by_qty, by_weight, by_volume (nur wenn jeder Artikel das Mass hat), equal.',
    },
  },
  {
    key: 'landed_costs.default_method.import_vat',
    schema: { type: 'enum', values: ['by_value', 'by_qty', 'by_weight', 'by_volume', 'equal'] },
    default: 'by_value',
    owningCapability: 'procurement.landed_cost',
    dialCapability: 'customize',
    moneyPath: true,
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Default split for non-deductible import VAT', 'de-CH': 'Standard-Verteilschlüssel für nicht abziehbare Einfuhrsteuer' },
    description: {
      en: 'How a new voucher whose cost lines are all non-deductible import VAT spreads them over the goods, unless the voucher says otherwise. by_value (default), by_qty, by_weight, by_volume (only where every item has the measure), equal.',
      'de-CH': 'Wie ein neuer Beleg, dessen Kostenzeilen alle nicht abziehbare Einfuhrsteuer sind, sie auf die Ware verteilt, wenn der Beleg nichts anderes sagt. by_value (Standard), by_qty, by_weight, by_volume (nur wenn jeder Artikel das Mass hat), equal.',
    },
  },
  {
    key: 'landed_costs.default_method.other',
    schema: { type: 'enum', values: ['by_value', 'by_qty', 'by_weight', 'by_volume', 'equal'] },
    default: 'by_value',
    owningCapability: 'procurement.landed_cost',
    dialCapability: 'customize',
    moneyPath: true,
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Default split for other costs', 'de-CH': 'Standard-Verteilschlüssel für übrige Kosten' },
    description: {
      en: 'How a new voucher whose cost lines are all other costs spreads them over the goods, unless the voucher says otherwise. by_value (default), by_qty, by_weight, by_volume (only where every item has the measure), equal.',
      'de-CH': 'Wie ein neuer Beleg, dessen Kostenzeilen alle übrige Kosten sind, sie auf die Ware verteilt, wenn der Beleg nichts anderes sagt. by_value (Standard), by_qty, by_weight, by_volume (nur wenn jeder Artikel das Mass hat), equal.',
    },
  },
  // ek-use-reverse-lc: what a goods-receipt reversal does with the landed cost allocated to its lines.
  // `reverse` (default, the owner's pick): the voucher goes back with it by its exact-mirror reversing entry, a
  // draft naming the receipt is discarded. `refuse`: the receipt reversal is refused (`has_landed_cost`) until the
  // voucher is reversed by hand. No stored use before this key, so the default is free (U3). Money path.
  {
    key: 'landed_costs.receipt_reversal',
    schema: { type: 'enum', values: ['reverse', 'refuse'] },
    default: 'reverse',
    owningCapability: 'procurement.landed_cost',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Landed cost when a goods receipt is reversed', 'de-CH': 'Bezugskosten beim Storno eines Wareneingangs' },
    description: {
      en: 'reverse (default): the landed cost of the receipt is reversed with it. refuse: the receipt can only be reversed once its landed cost has been reversed.',
      'de-CH': 'reverse (Standard): Die Bezugskosten des Wareneingangs werden mit ihm storniert. refuse: Der Wareneingang lässt sich erst stornieren, wenn seine Bezugskosten storniert sind.',
    },
  },
  // ek-ch-evv: the BAZG Veranlagungsverfügung as the proof of the Einfuhrsteuer. `off` (default, today): no
  // check. `warn`: a landed-cost voucher with an Einfuhrsteuer line and no Veranlagungsverfügung shows as a
  // Pendenz until one is filed (`landed_cost_set_evv`). A read only: it never changes what a voucher books.
  {
    key: 'purchasing.evv_check',
    schema: { type: 'enum', values: ['off', 'warn'] },
    default: 'off',
    owningCapability: 'procurement.landed_cost',
    dialCapability: 'customize',
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Customs assessment as proof of import VAT', 'de-CH': 'Veranlagungsverfügung als Beleg der Einfuhrsteuer' },
    description: {
      en: 'off (default): no check. warn: a landed-cost voucher with import VAT and no customs assessment (Veranlagungsverfügung) shows under Pendenzen until you file one.',
      'de-CH': 'off (Standard): keine Prüfung. warn: Ein Bezugskosten-Beleg mit Einfuhrsteuer ohne Veranlagungsverfügung erscheint unter Pendenzen, bis du eine ablegst.',
    },
  },
  // --- D236 Einkauf: PO (the purchase order, D02 + I01) ---
  // What an item fills on a purchase-order line (`src/core/purchase/poTaxCode.ts`). D228's name. `all` (default): the
  // item's purchase VAT code (never its sales code), its text and the supplier's article number. `account_and_vat`:
  // the VAT code only, the text stays as typed. `none`: nothing; a VAT-registered book then needs the code on the line
  // (`tax_code_required`). Money path: it decides the expected Vorsteuer code.
  {
    key: 'items.purchase_line.fill',
    schema: { type: 'enum', values: ['all', 'account_and_vat', 'none'] },
    default: 'all',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'What picking an item fills on an order line', 'de-CH': 'Was die Artikelwahl in der Bestellung ausfüllt' },
    description: {
      en: 'all (default): the purchase VAT code, the text and the supplier article number come from the item. account_and_vat: only the VAT code. none: nothing; you state the VAT code yourself.',
      'de-CH': 'all (Standard): Vorsteuer-Code, Text und Artikelnummer des Lieferanten kommen vom Artikel. account_and_vat: nur der MWST-Code. none: nichts; den MWST-Code gibst du selbst an.',
    },
  },
  // ek-ch-bezugsteuer (N10): a service line of a supplier without a Swiss MWST number prefills the Bezugsteuer code.
  // `foreign_services` for a new book; every existing book keeps `off` as a stored row (U3, `pinPoD236Defaults`).
  {
    key: 'purchasing.reverse_charge_default',
    schema: { type: 'enum', values: ['foreign_services', 'off'] },
    default: 'foreign_services',
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Bezugsteuer on services from abroad', 'de-CH': 'Bezugsteuer auf Dienstleistungen aus dem Ausland' },
    description: {
      en: 'foreign_services (default): a service ordered from a supplier without a Swiss MWST number gets the Bezugsteuer code. off: it gets the ordinary input code.',
      'de-CH': 'foreign_services (Standard): Eine Dienstleistung von einem Lieferanten ohne Schweizer MWST-Nummer erhält den Bezugsteuer-Code. off: Sie erhält den gewöhnlichen Vorsteuer-Code.',
    },
  },
  // ek-price-currency (decision e7): a supplier price in another currency than the order. `supplier` (default): a new
  // order without a stated currency takes the currency of its supplier prices; a later difference converts at the
  // order's rate. `convert`: always the order's currency, converted. `refuse`: a difference is `currency_mismatch`.
  {
    key: 'purchasing.price_currency',
    schema: { type: 'enum', values: ['supplier', 'convert', 'refuse'] },
    default: 'supplier',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Supplier price in another currency', 'de-CH': 'Lieferantenpreis in anderer Währung' },
    description: {
      en: 'supplier (default): a new order takes the currency of the supplier price. convert: the price is converted at the order rate. refuse: the line is refused.',
      'de-CH': 'supplier (Standard): Eine neue Bestellung übernimmt die Währung des Lieferantenpreises. convert: Der Preis wird zum Bestellkurs umgerechnet. refuse: Die Position wird abgelehnt.',
    },
  },
  // ek-amd-fx: the rate of an amended order. `order_rate` (default): changed and added lines convert at the order's
  // own rate. `today`: today's rate, and the header rate follows.
  {
    key: 'purchasing.amendment_fx',
    schema: { type: 'enum', values: ['order_rate', 'today'] },
    default: 'order_rate',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Rate of an order change', 'de-CH': 'Kurs einer Bestelländerung' },
    description: {
      en: 'order_rate (default): a change keeps the rate of the order. today: the change and the whole order take today\'s rate.',
      'de-CH': 'order_rate (Standard): Eine Änderung behält den Kurs der Bestellung. today: Die Änderung und die ganze Bestellung nehmen den heutigen Kurs.',
    },
  },
  // ek-line-price-unit (N23): a price per 100 or 1000 pieces on the order form. Off (default): the form hides it.
  {
    key: 'purchasing.price_units',
    schema: { type: 'boolean' },
    default: false,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Price per 100 or 1000 pieces', 'de-CH': 'Preis pro 100 oder 1000 Stück' },
    description: {
      en: 'On: an order line takes a price unit (1, 100, 1000). Off (default): every price is per piece.',
      'de-CH': 'Ein: Eine Bestellposition nimmt eine Preiseinheit (1, 100, 1000). Aus (Standard): Jeder Preis gilt pro Stück.',
    },
  },
  // ek-po-approval (e9, e17): an order whose net CHF base total reaches this many Rappen waits for approval before it
  // can be sent. 0 (default): no approval.
  {
    key: 'purchasing.approval_threshold_rappen',
    schema: { type: 'integer', min: 0, max: 100_000_000_000 },
    default: 0,
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Approve orders from (Rappen, net CHF)', 'de-CH': 'Bestellungen freigeben ab (Rappen, netto CHF)' },
    description: {
      en: '0 (default): no approval. Otherwise an order of at least this net amount in CHF waits for an approval before it is sent.',
      'de-CH': '0 (Standard): keine Freigabe. Sonst wartet eine Bestellung ab diesem Nettobetrag in CHF auf eine Freigabe, bevor sie gesendet wird.',
    },
  },
  // ek-amd-approval: an amendment whose committed-value delta (net, CHF base) reaches this many Rappen waits for
  // approval before it applies. 0 (default): no approval.
  {
    key: 'purchasing.amendment_approval_rappen',
    schema: { type: 'integer', min: 0, max: 100_000_000_000 },
    default: 0,
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Approve order changes from (Rappen, net CHF)', 'de-CH': 'Bestelländerungen freigeben ab (Rappen, netto CHF)' },
    description: {
      en: '0 (default): no approval. Otherwise a change that moves the order value by at least this amount waits for an approval.',
      'de-CH': '0 (Standard): keine Freigabe. Sonst wartet eine Änderung, die den Bestellwert um mindestens diesen Betrag verschiebt, auf eine Freigabe.',
    },
  },
  // ek-list-delete: a draft order without any link may be deleted. Off (default): cancel keeps the row and its number.
  {
    key: 'purchasing.allow_delete_draft',
    schema: { type: 'boolean' },
    default: false,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Delete draft orders', 'de-CH': 'Bestellentwürfe löschen' },
    description: {
      en: 'On: a draft order that nothing refers to can be deleted. Off (default): it can only be cancelled.',
      'de-CH': 'Ein: Ein Bestellentwurf, auf den nichts verweist, lässt sich löschen. Aus (Standard): Er lässt sich nur stornieren.',
    },
  },
  // ek-po-reopen (N36): a closed order may be reopened to sent with a reason. Off (default).
  {
    key: 'purchasing.allow_reopen',
    schema: { type: 'boolean' },
    default: false,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Reopen closed orders', 'de-CH': 'Abgeschlossene Bestellungen wieder öffnen' },
    description: {
      en: 'On: a closed order can be reopened when a late delivery arrives. Off (default).',
      'de-CH': 'Ein: Eine abgeschlossene Bestellung lässt sich wieder öffnen, wenn doch noch etwas kommt. Aus (Standard).',
    },
  },
  // ek-po-shipvia: the workspace list of shipping methods offered on the order (comma separated). Empty (default).
  {
    key: 'purchasing.ship_methods',
    schema: { type: 'string', maxLength: 500 },
    default: '',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Shipping methods', 'de-CH': 'Versandarten' },
    description: {
      en: 'The shipping methods an order offers, separated by commas. Empty (default): the field is free text.',
      'de-CH': 'Die Versandarten, die eine Bestellung anbietet, durch Kommas getrennt. Leer (Standard): Das Feld ist frei.',
    },
  },
  // ek-po-number: the number of a new order. `count` (default for existing books, today): PO-0001. `year`: BE-YYYY-NNNN,
  // gap-free per year. A new book numbers by year; every existing book keeps `count` as a stored row (U3).
  {
    key: 'purchasing.number_scheme',
    schema: { type: 'enum', values: ['year', 'count'] },
    default: 'year',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Order numbers', 'de-CH': 'Bestellnummern' },
    description: {
      en: 'year (default): BE-2026-0001, gap-free per year. count: PO-0001 across the years.',
      'de-CH': 'year (Standard): BE-2026-0001, lückenlos pro Jahr. count: PO-0001 über alle Jahre.',
    },
  },
  // ek-send-reminder: an order whose expected date has passed raises `po.overdue` once (the scheduler's daily step runs
  // the scan) and shows under Pendenzen (`po_overdue`, slice C2). Off (default).
  {
    key: 'purchasing.overdue_event',
    schema: { type: 'boolean' },
    default: false,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Report overdue deliveries', 'de-CH': 'Überfällige Lieferungen melden' },
    description: {
      en: 'On: the daily check reports an order whose delivery date has passed once and shows it under Pendenzen. Off (default).',
      'de-CH': 'Ein: Die tägliche Prüfung meldet eine Bestellung, deren Liefertermin vorbei ist, einmal und zeigt sie unter Pendenzen. Aus (Standard).',
    },
  },
  // --- D236 Einkauf (slice C2: the Swiss forms, the scheduler step, navigation) ---
  // ek-ch-margin (US-D02.80): an item flagged a Sammlerstück (MWSTG Art. 24a, MWSTV Art. 48a) bought from a supplier
  // without a Swiss MWST number fills `none` and refuses a Vorsteuer code (`tax_code_margin_scheme`), through THE
  // chokepoint (`marginSchemeLine`). Off (default): the flag is never read and cannot be set. Money path: it decides
  // the Vorsteuer of a purchase line.
  {
    key: 'purchasing.margin_scheme',
    schema: { type: 'boolean' },
    default: false,
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Margin scheme for collectors items', 'de-CH': 'Margenbesteuerung für Sammlerstücke' },
    description: {
      en: 'On: an item flagged for the margin scheme, bought from a seller without a Swiss MWST number, carries no input tax. Off (default).',
      'de-CH': 'Ein: Ein Artikel mit Margenbesteuerung, gekauft von jemandem ohne Schweizer MWST-Nummer, trägt keine Vorsteuer. Aus (Standard).',
    },
  },
  // ek-ch-bezug-threshold (US-D02.79): a book NOT registered for MWST owes the Bezugsteuer once its services from
  // abroad exceed CHF 10'000 in a calendar year (Art. 45 Abs. 2 lit. b). `warn`: a Pendenz for the year. A hint only.
  {
    key: 'purchasing.bezug_threshold_check',
    schema: { type: 'enum', values: ['off', 'warn'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Bezugsteuer threshold', 'de-CH': 'Bezugsteuer-Schwelle' },
    description: {
      en: 'off (default): no check. warn: a book not registered for VAT shows a Pendenz once its services from abroad exceed CHF 10,000 in a year.',
      'de-CH': "off (Standard): keine Prüfung. warn: Ein nicht eingetragenes Buch zeigt eine Pendenz, sobald die Dienstleistungen aus dem Ausland CHF 10'000 im Jahr übersteigen.",
    },
  },
  // ek-ch-import-goods (US-D02.78): goods received from a supplier without a Swiss MWST number, the Incoterm not DDP,
  // wait for their Einfuhrsteuer proof. `warn`: a Pendenz per order until a Veranlagungsverfügung or an import booking.
  {
    key: 'purchasing.import_vat_reminder',
    schema: { type: 'enum', values: ['off', 'warn'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Remind of the import VAT', 'de-CH': 'An die Einfuhrsteuer erinnern' },
    description: {
      en: 'off (default): no reminder. warn: goods received from abroad (not DDP) show a Pendenz until the customs assessment or the import VAT booking is there.',
      'de-CH': 'off (Standard): keine Erinnerung. warn: Ware aus dem Ausland (nicht DDP) zeigt eine Pendenz, bis die Veranlagungsverfügung oder die Einfuhrsteuer erfasst ist.',
    },
  },
  // ek-list-nav (US-D02.73): the Einkauf routes read as one area, a tab strip at the top of each. On (default).
  {
    key: 'purchasing.area_tabs',
    schema: { type: 'boolean' },
    default: true,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Purchasing tabs', 'de-CH': 'Einkauf-Reiter' },
    description: {
      en: 'On (default): every purchasing page shows the tabs of the area at the top. Off: the menu only.',
      'de-CH': 'Ein (Standard): Jede Einkauf-Seite zeigt oben die Reiter des Bereichs. Aus: nur das Menü.',
    },
  },
  // --- D236 Einkauf (W3PO): blanket orders, drop shipment, purchase units, the bill per project, the list ---
  // ek-blanket (decision e10): a Rahmenvertrag is a PO of kind `blanket` with a term; call-offs take its price. Off
  // (default): no blanket can be made and no order calls one off. Money path: the call-off price is what the match
  // compares.
  {
    key: 'purchasing.blankets',
    schema: { type: 'boolean' },
    default: false,
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Blanket orders', 'de-CH': 'Rahmenbestellungen' },
    description: {
      en: 'On: a blanket order with agreed quantities, prices and a term; a call-off takes its price and counts against it. Off (default).',
      'de-CH': 'Ein: Eine Rahmenbestellung mit vereinbarten Mengen, Preisen und Laufzeit; ein Abruf übernimmt ihren Preis und zählt gegen sie. Aus (Standard).',
    },
  },
  // ek-drop-order, ek-drop-deliver: an order drafted from a sales order is delivered by the supplier to the customer.
  // Its receipt moves no stock and marks the sales order line delivered. Off (default).
  {
    key: 'purchasing.dropship',
    schema: { type: 'boolean' },
    default: false,
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Drop shipment', 'de-CH': 'Streckengeschäft' },
    description: {
      en: 'On: an order drafted from a sales order goes straight to the customer; its receipt moves no stock and marks the sales line delivered. Off (default).',
      'de-CH': 'Ein: Eine Bestellung aus einem Auftrag geht direkt zum Kunden; ihr Wareneingang bewegt keinen Bestand und meldet die Auftragsposition als geliefert. Aus (Standard).',
    },
  },
  // ek-line-unit: a supplier price and an order line in a purchase unit (Karton) with a factor in stock units; the
  // receipt books stock in the stock unit. Off (default): every order counts in the stock unit.
  {
    key: 'purchasing.purchase_units',
    schema: { type: 'boolean' },
    default: false,
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Purchase units', 'de-CH': 'Einkaufseinheiten' },
    description: {
      en: 'On: you order in the supplier\'s unit (a carton of 12) and the receipt books 12 pieces per carton. Off (default): orders count in the stock unit.',
      'de-CH': 'Ein: Du bestellst in der Einheit des Lieferanten (ein Karton zu 12) und der Wareneingang bucht 12 Stück pro Karton. Aus (Standard): Bestellungen zählen in der Lagereinheit.',
    },
  },
  // ek-use-project: the supplier bill drafted from an order (`po_bill_draft`). `split` (default for a new book): one
  // draft per VAT code and project, so every project's purchase lands on it. `common`: one draft per VAT code, with the
  // project only when all its lines agree (every existing book keeps it as a stored row, U3, `pinPoW3Defaults`).
  {
    key: 'purchasing.bill_project_split',
    schema: { type: 'enum', values: ['split', 'common'] },
    default: 'split',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Bill from an order with several projects', 'de-CH': 'Rechnung aus einer Bestellung mit mehreren Projekten' },
    description: {
      en: 'split (default): one draft bill per VAT code and project. common: one per VAT code, with a project only when all lines share it.',
      'de-CH': 'split (Standard): ein Rechnungsentwurf pro MWST-Code und Projekt. common: einer pro MWST-Code, mit Projekt nur wenn alle Positionen es teilen.',
    },
  },
  // ek-use-bill-fx (critic 25.11.2026): the rate of a supplier bill drafted from a foreign order (`po_bill_draft`).
  // `bill_date` (default): the rate of the bill date, as every bill (MWSTV Art. 45, A17 resolves it). `order_rate`:
  // the order's stored rate (the behaviour before this key).
  {
    key: 'purchasing.bill_fx_rate',
    schema: { type: 'enum', values: ['bill_date', 'order_rate'] },
    default: 'bill_date',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Rate of a bill from a foreign order', 'de-CH': 'Kurs einer Rechnung aus einer Fremdwährungsbestellung' },
    description: {
      en: 'bill_date (default): a bill drafted from an order in a foreign currency takes the rate of the bill date. order_rate: it takes the rate the order was placed at.',
      'de-CH': 'bill_date (Standard): Eine Rechnung aus einer Bestellung in Fremdwährung nimmt den Kurs des Rechnungsdatums. order_rate: Sie nimmt den Kurs der Bestellung.',
    },
  },
  // ek-line-catalog: the order of the item picker on an order line. `all` (default): every item by name.
  // `supplier_first`: the items this supplier has a price for come first.
  {
    key: 'purchasing.item_picker',
    schema: { type: 'enum', values: ['all', 'supplier_first'] },
    default: 'all',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Item picker on an order line', 'de-CH': 'Artikelwahl in der Bestellposition' },
    description: {
      en: 'all (default): every item by name. supplier_first: the items the supplier has a price for come first.',
      'de-CH': 'all (Standard): alle Artikel nach Name. supplier_first: Die Artikel mit einem Preis dieses Lieferanten kommen zuerst.',
    },
  },
  // ek-line-date: a delivery date per order line (`po.lines.more.expectedOn`). Off (default): the form shows the
  // order's date only; the engine keeps a line date it is given either way.
  {
    key: 'purchasing.line_dates',
    schema: { type: 'boolean' },
    default: false,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Delivery date per line', 'de-CH': 'Liefertermin pro Position' },
    description: {
      en: 'On: each order line can carry its own delivery date. Off (default): the order has one date.',
      'de-CH': 'Ein: Jede Bestellposition kann einen eigenen Liefertermin haben. Aus (Standard): Die Bestellung hat einen Termin.',
    },
  },
  // ek-list-bulk: row selection in the order list to send, print or cancel several orders at once. Off (default).
  {
    key: 'purchasing.bulk_actions',
    schema: { type: 'boolean' },
    default: false,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Act on several orders', 'de-CH': 'Mehrere Bestellungen auf einmal' },
    description: {
      en: 'On: the order list gets a selection to send, print or cancel several orders at once. Off (default).',
      'de-CH': 'Ein: Die Bestellliste erhält eine Auswahl, um mehrere Bestellungen auf einmal zu senden, zu drucken oder zu stornieren. Aus (Standard).',
    },
  },
  // --- D236 Einkauf (A55 supplier returns) ---
  // ek-ret-replace: what a sent supplier return does with the order. `reopen` (default): the returned quantity is open
  // on the order again, so the replacement is received like any delivery. `close`: the order stays as received and the
  // credit settles the difference. No book returns anything before A55, so the default is free (U3). It moves the open
  // and billable order quantity, so it is money path and human only (D202).
  {
    key: 'supplier_returns.reopen_on_return',
    schema: { type: 'enum', values: ['reopen', 'close'] },
    default: 'reopen',
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Returned quantity on the order', 'de-CH': 'Zurückgesandte Menge auf der Bestellung' },
    description: {
      en: 'reopen (default): the returned quantity is open again for a replacement delivery. close: the order stays as received.',
      'de-CH': 'reopen (Standard): Die zurückgesandte Menge ist für eine Ersatzlieferung wieder offen. close: Die Bestellung bleibt wie erhalten.',
    },
  },
  // ek-ret-credit: whether a sent goods return waits for the supplier's credit note. `always` (default): it stays
  // "Gutschrift ausstehend" until a linked credit covers it. `none`: it expects no credit and closes at send (a pure
  // replacement). It decides what the books expect from the supplier, so money path and human only.
  {
    key: 'supplier_returns.request_credit',
    schema: { type: 'enum', values: ['always', 'none'] },
    default: 'always',
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Credit note for a return', 'de-CH': 'Gutschrift zur Rücksendung' },
    description: {
      en: 'always (default): a return waits for the supplier credit note. none: a return expects no credit and closes when sent.',
      'de-CH': 'always (Standard): Eine Rücksendung wartet auf die Gutschrift des Lieferanten. none: Eine Rücksendung erwartet keine Gutschrift und ist mit dem Senden erledigt.',
    },
  },
  // ek-ret-reasons: the workspace list of return reasons, separated by commas. A given reason must be on it.
  {
    key: 'supplier_returns.reasons',
    schema: { type: 'string', maxLength: 500 },
    default: 'defective, wrong_item, excess, quality',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Return reasons', 'de-CH': 'Rücksendegründe' },
    description: {
      en: 'The reasons a return offers, separated by commas. Default: defective, wrong_item, excess, quality.',
      'de-CH': 'Die Gründe, die eine Rücksendung anbietet, durch Kommas getrennt. Standard: defective, wrong_item, excess, quality.',
    },
  },
  // ek-ret-doc: the number of a new return. `year` (default): RS-YYYY-NNNN, gap-free per year. `count`: RS-NNNN.
  {
    key: 'supplier_returns.number_scheme',
    schema: { type: 'enum', values: ['year', 'count'] },
    default: 'year',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Return numbers', 'de-CH': 'Rücksendenummern' },
    description: {
      en: 'year (default): RS-2026-0001, gap-free per year. count: RS-0001 across the years.',
      'de-CH': 'year (Standard): RS-2026-0001, lückenlos pro Jahr. count: RS-0001 über alle Jahre.',
    },
  },
  // --- D236 Einkauf (slice D), ek-po-texts: the standing texts a new order starts with (empty: none). ---
  {
    key: 'purchasing.header_text',
    schema: { type: 'string', maxLength: 5000 },
    default: '',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Order header text', 'de-CH': 'Kopftext der Bestellung' },
    description: {
      en: 'The text a new purchase order starts with above its lines, editable on each order. Empty (default): none.',
      'de-CH': 'Der Text, mit dem eine neue Bestellung über den Positionen beginnt, auf jeder Bestellung änderbar. Leer (Standard): keiner.',
    },
  },
  {
    key: 'purchasing.footer_text',
    schema: { type: 'string', maxLength: 5000 },
    default: '',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Order footer text', 'de-CH': 'Fusstext der Bestellung' },
    description: {
      en: 'The standing terms a new purchase order prints below its totals, editable on each order. Empty (default): none.',
      'de-CH': 'Die stehenden Bedingungen, die eine neue Bestellung unter dem Total druckt, auf jeder Bestellung änderbar. Leer (Standard): keine.',
    },
  },
  // D258 (owner, 30.11.2026): THE MASKED ENVIRONMENT COPIES STAY HIDDEN FOR THE BETA. The two masked
  // levels of `env_copy` (pseudonymize, structure_synthetic) still carry real data (D253: free text,
  // stored files, camt.053 payer names and amounts in derived keys, raw file pages), so a copy that
  // claims to be masked is not. `off` (default) refuses every masked copy path at the one engine gate
  // (`copyLevelRefusal`, `core/landscape/copy.ts`), plan and confirmed alike; `on` brings them back for
  // a person who knows what they carry. Human-only and money-path adjacent: it decides what real client
  // data leaves the books, so a governed seat only proposes it. The default returns to a question with
  // the D253 rebuild.
  {
    key: 'environments.masked_copies',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'landscape.manage',
    dialCapability: 'customize',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'N00', label: { en: 'Environments', 'de-CH': 'Umgebungen' } },
    label: { en: 'Masked environment copies', 'de-CH': 'Maskierte Kopien von Umgebungen' },
    description: {
      en: 'off (default): a copy into another environment is raw only (a verbatim copy, made by a person); pseudonymized and synthetic copies are refused, because they can still carry real data until the masking is rebuilt (D253). on: they are offered again. Only a person can change this.',
      'de-CH': 'off (Standard): Eine Kopie in eine andere Umgebung ist nur roh (1:1, durch eine Person); pseudonymisierte und synthetische Kopien werden abgelehnt, weil sie bis zum Neubau der Maskierung (D253) noch echte Daten enthalten können. on: Sie sind wieder verfügbar. Nur eine Person kann das ändern.',
    },
  },
  // D253 (owner, 26.11 and 27.11.2026; rebuilt 01.12.2026, D259): HOW A MASKED ENVIRONMENT COPY MASKS
  // (`landscape/maskPolicy.ts`, `landscape/maskShape.ts`). Read from each copied book's own settings in the SOURCE
  // ledger, the most protective value winning across books; a person may override one per copy with an audited
  // reason; a governed seat always copies with the most protective of the default and the book's setting. Human-only
  // and money-path adjacent: what real data leaves a book into a copy is the owner's decision, so each is owned by the
  // owner-only `landscape.retain_secrets` (security review: a member who may not override a copy's masking must not
  // loosen the setting the copy reads either).
  {
    key: 'copies.mask_scope',
    schema: { type: 'enum', values: ['all_text', 'name_patterns'] },
    default: 'all_text',
    owningCapability: 'landscape.retain_secrets',
    dialCapability: 'customize',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'N00', label: { en: 'Environments', 'de-CH': 'Umgebungen' } },
    label: { en: 'What a masked copy masks', 'de-CH': 'Was eine maskierte Kopie maskiert' },
    description: {
      en: 'all_text (default): a masked copy keeps a value only when it has the shape its column declares (an id, a date, an amount, a word TILL itself uses) and replaces every other text, also inside JSON and inside keys and references derived from it; a new column is masked too. name_patterns: only the known person columns and the free-text columns named note, memo, description and the like, as before. Only a person can change this.',
      'de-CH': 'all_text (Standard): Eine maskierte Kopie behält einen Wert nur, wenn er die Form hat, die seine Spalte festlegt (eine ID, ein Datum, ein Betrag, ein Wort, das TILL selbst verwendet), und ersetzt jeden anderen Text, auch in JSON und in Schlüsseln und Referenzen, die daraus abgeleitet sind; auch eine neue Spalte wird maskiert. name_patterns: Nur die bekannten Personenspalten und die Freitextspalten wie Notiz, Memo und Beschreibung, wie bisher. Nur eine Person kann das ändern.',
    },
  },
  {
    key: 'copies.stored_files',
    schema: { type: 'enum', values: ['drop', 'keep_pseudonymize', 'keep'] },
    default: 'drop',
    owningCapability: 'landscape.retain_secrets',
    dialCapability: 'customize',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'N00', label: { en: 'Environments', 'de-CH': 'Umgebungen' } },
    label: { en: 'Stored files in a masked copy', 'de-CH': 'Abgelegte Dateien in einer maskierten Kopie' },
    description: {
      en: 'drop (default): a masked copy keeps no file content (receipts, ID copies, payroll exports, payment files, archived PDFs) and gives every file a neutral name. keep_pseudonymize: a pseudonymised copy keeps the files, a synthetic copy drops them. keep: every masked copy keeps the files as they are, with the real data in them. Only a person can change this.',
      'de-CH': 'drop (Standard): Eine maskierte Kopie behält keinen Dateiinhalt (Belege, Ausweiskopien, Lohnexporte, Zahlungsdateien, archivierte PDF) und gibt jeder Datei einen neutralen Namen. keep_pseudonymize: Eine pseudonymisierte Kopie behält die Dateien, eine synthetische nicht. keep: Jede maskierte Kopie behält die Dateien unverändert, mit den echten Daten darin. Nur eine Person kann das ändern.',
    },
  },
  {
    key: 'copies.pseudonym_key',
    schema: { type: 'enum', values: ['value', 'row'] },
    default: 'value',
    owningCapability: 'landscape.retain_secrets',
    dialCapability: 'customize',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'N00', label: { en: 'Environments', 'de-CH': 'Umgebungen' } },
    label: { en: 'How fake values are chosen', 'de-CH': 'Wie Ersatzwerte gewählt werden' },
    description: {
      en: 'value (default): in one copy the same real value always gets the same fake value (an IBAN, a name), drawn with a secret key made for that copy and never stored, so links between records still hold. row: every row gets its own fake value, drawn with the same secret key; two records with the same IBAN then show two different ones. Only a person can change this.',
      'de-CH': 'value (Standard): In einer Kopie erhält derselbe echte Wert immer denselben Ersatzwert (eine IBAN, ein Name), gezogen mit einem geheimen Schlüssel, der nur für diese Kopie entsteht und nie gespeichert wird; Verknüpfungen zwischen Datensätzen bleiben so erhalten. row: Jede Zeile erhält ihren eigenen Ersatzwert, gezogen mit demselben geheimen Schlüssel; zwei Datensätze mit derselben IBAN zeigen dann zwei verschiedene. Nur eine Person kann das ändern.',
    },
  },
  {
    key: 'copies.ahv_numbers',
    schema: { type: 'enum', values: ['blank', 'synthetic'] },
    default: 'blank',
    owningCapability: 'landscape.retain_secrets',
    dialCapability: 'customize',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'N00', label: { en: 'Environments', 'de-CH': 'Umgebungen' } },
    label: { en: 'AHV numbers in a masked copy', 'de-CH': 'AHV-Nummern in einer maskierten Kopie' },
    description: {
      en: 'blank (default): a masked copy holds no AHV number. synthetic: every AHV number becomes a made-up number with a valid check digit; there is no test range, so a made-up number may belong to a real person. UID numbers always get a valid check digit. Only a person can change this.',
      'de-CH': 'blank (Standard): Eine maskierte Kopie enthält keine AHV-Nummer. synthetic: Jede AHV-Nummer wird durch eine erfundene Nummer mit gültiger Prüfziffer ersetzt; es gibt keinen Testbereich, eine erfundene Nummer kann also einer echten Person gehören. UID-Nummern erhalten immer eine gültige Prüfziffer. Nur eine Person kann das ändern.',
    },
  },
  // D237 (area 07 Kreditoren und Zahlungen): the bill, supplier and payment-run keys, one module.
  ...KREDITOREN_SETTINGS,
  // D257 item 1 (owner, 30.11.2026): the book's areas of the menu, chosen on "Anlegen" by the Betriebsart.
  ...BOOK_AREA_SETTINGS,
  // A04 (owner, 02.12.2026): the opening-balance step's difference account.
  ...OPENING_SETTINGS,
  // The Einrichten hub (owner pick 02.12.2026): the business questions of "Dein Betrieb" and the hub's own keys.
  ...SETUP_SETTINGS,
];

const KEY_SHAPE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;

/** Whether `value` satisfies `schema` exactly (no coercion: `'14'` is not the integer 14). */
export function valueFitsSchema(schema: SettingSchema, value: unknown): value is SettingValue {
  switch (schema.type) {
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value) && value >= schema.min && value <= schema.max;
    case 'number':
      return typeof value === 'number' && Number.isFinite(value) && value >= schema.min && value <= schema.max;
    case 'boolean':
      return typeof value === 'boolean';
    case 'string':
      return typeof value === 'string' && value.length <= schema.maxLength;
    case 'enum':
      return typeof value === 'string' && schema.values.includes(value);
  }
}

/** Throws on a malformed registry; runs at module load and is exported for the guard suite. */
export function assertSettingsRegistry(rows: readonly SettingDef[]): void {
  const seen = new Set<string>();
  for (const s of rows) {
    if (!KEY_SHAPE.test(s.key)) throw new Error(`settings registry: key '${s.key}' is not <area>.<name> in lower case`);
    if (seen.has(s.key)) throw new Error(`settings registry: key '${s.key}' is registered twice`);
    seen.add(s.key);
    if (!valueFitsSchema(s.schema, s.default)) {
      throw new Error(`settings registry: the default of '${s.key}' (${JSON.stringify(s.default)}) does not fit its schema`);
    }
    if (!isCapability(s.owningCapability)) throw new Error(`settings registry: '${s.key}' names the unknown capability '${String(s.owningCapability)}'`);
    if (!(SETTING_DIAL_CAPABILITIES as readonly string[]).includes(s.dialCapability)) {
      throw new Error(`settings registry: '${s.key}' names the unknown dial family '${String(s.dialCapability)}'`);
    }
    if (s.askFirst === true && s.humanOnly !== true) {
      throw new Error(`settings registry: the ask-first setting '${s.key}' must be humanOnly (only a person answers it)`);
    }
    if (s.schema.type === 'enum' && s.schema.values.length < 2) {
      throw new Error(`settings registry: the enum '${s.key}' needs at least two values (one value is not a choice)`);
    }
    for (const text of [s.label, s.description, s.area.label]) {
      if (text.en.trim() === '' || text['de-CH'].trim() === '') throw new Error(`settings registry: '${s.key}' lacks an en or de-CH text`);
    }
  }
}

assertSettingsRegistry(SETTINGS);

const BY_KEY: ReadonlyMap<string, SettingDef> = new Map(SETTINGS.map((s) => [s.key, s]));

/** The registry row for `key`, or undefined for a key this build does not know. */
export function settingDef(key: unknown): SettingDef | undefined {
  return typeof key === 'string' ? BY_KEY.get(key) : undefined;
}

/** The A24 capability a CHANGE to `key` requires; an unknown key falls back to `manage_settings`. */
export function owningCapabilityFor(key: unknown): Capability {
  return settingDef(key)?.owningCapability ?? 'manage_settings';
}

/** The dial family a governed change to `key` drafts under; an unknown key falls back to `customize`. */
export function dialCapabilityForSetting(key: unknown): SettingDialCapability {
  return settingDef(key)?.dialCapability ?? 'customize';
}

// --- G23 (D230), the continuous-update contract: U2 retirements, U3 default changes --------------------------

/**
 * U2: A SETTING KEY IS FOREVER. A retired key stays listed here with its successor (or `null`), so an old
 * package keeps importing (renamed through `mapValue`, or listed as retired and dropped) and `settings_get`
 * answers the successor with `aliasOf`. A key retired WITH a successor names `renameGeneration`: the DATA
 * migration that moves its stored rows (`u2-rename-<key>` in `../store/migrations.ts`). Append only.
 */
export interface RetiredSetting {
  readonly key: string;
  readonly successor: string | null;
  /** For an enum: retired value -> the successor's value. Any other value carries over unchanged. */
  readonly mapValue?: Readonly<Record<string, SettingValue>>;
  readonly decision: string;
  readonly renameGeneration?: number;
}

export const RETIRED_SETTINGS: readonly RetiredSetting[] = [
  // D204 (16.11.2026): no run is refused for a missing reason (A03 §11), so the key gated nothing.
  { key: 'payroll.nonregular_reason', successor: null, decision: 'D204' },
];

/** U2 for a VALUE: an enum value or list member a build retires on a live key, and what it becomes. Append only. */
export interface RetiredValue {
  readonly key: string;
  readonly value: SettingValue;
  readonly successor: SettingValue;
  readonly decision: string;
  readonly renameGeneration: number;
}

export const RETIRED_VALUES: readonly RetiredValue[] = [];

/**
 * U3: MONEY DEFAULTS NEVER MOVE UNDER A RUNNING BOOK. A change of a money-path key's default is recorded here
 * and ships with a DATA migration at `generation` named `u3-default-pin-<key>` that calls
 * `pinPreviousDefault` (`./pin.ts`): every workspace that followed the old default keeps it as an explicit row.
 * An ask-first key's suggestion may move with an entry and no migration (a row would answer the question).
 * Guarded by `test/settings/money-defaults-u3.test.mjs`. Append only.
 */
export interface SettingDefaultChange {
  readonly key: string;
  readonly from: SettingValue;
  readonly to: SettingValue;
  readonly decision: string;
  readonly generation: number;
}

export const SETTING_DEFAULT_CHANGES: readonly SettingDefaultChange[] = [
  // Verkauf S1a (D232): today an invoice issues without a payment part and a reminder of it asks for today's
  // account; a new workspace refuses the first and gives the second no payment part.
  { key: 'invoices.issue_without_payment_part', from: 'allow', to: 'refuse', decision: 'D232', generation: 21 },
  { key: 'dunning.frozen_null_account', from: 'current', to: 'none', decision: 'D232', generation: 22 },
  // D237: today a changed supplier IBAN pays at once; a new workspace waits for a person's confirmation.
  { key: 'vendors.iban_change_confirm', from: 'direct', to: 'confirm', decision: 'D237', generation: 30 },
  // D253 item 5: today a payroll hand-off goes out with an empty AHV number; a new book refuses it and names the person.
  { key: 'payroll.export_missing_ahv', from: 'allow', to: 'refuse', decision: 'D253', generation: 32 },
  // D273: today the pay day moves off weekends and the workspace's own list only; a new book also skips SIC closing days.
  { key: 'payroll.pay_day_calendar', from: 'own_list', to: 'sic', decision: 'D273', generation: 33 },
];

/** Throws on a malformed U2/U3 ledger; runs at module load and is exported for the guard suites. */
export function assertRetirementLedgers(
  live: readonly SettingDef[],
  retired: readonly RetiredSetting[],
  values: readonly RetiredValue[],
  changes: readonly SettingDefaultChange[],
): void {
  const byKey = new Map(live.map((s) => [s.key, s]));
  const seen = new Set<string>();
  for (const r of retired) {
    if (byKey.has(r.key)) throw new Error(`settings registry: the retired key '${r.key}' is live again (U2: never reuse a key)`);
    if (seen.has(r.key)) throw new Error(`settings registry: '${r.key}' is retired twice`);
    seen.add(r.key);
    if (r.successor !== null) {
      const next = byKey.get(r.successor);
      if (next === undefined) throw new Error(`settings registry: the successor '${r.successor}' of '${r.key}' is not live`);
      if (r.renameGeneration === undefined) throw new Error(`settings registry: '${r.key}' has a successor but no renameGeneration (U2/U4)`);
      for (const v of Object.values(r.mapValue ?? {})) {
        if (!valueFitsSchema(next.schema, v)) throw new Error(`settings registry: a mapValue of '${r.key}' does not fit '${r.successor}'`);
      }
    }
  }
  for (const v of values) {
    const def = byKey.get(v.key);
    if (def === undefined) throw new Error(`settings registry: a retired value names the unknown key '${v.key}'`);
    if (!valueFitsSchema(def.schema, v.successor)) throw new Error(`settings registry: the successor value of '${v.key}'=${JSON.stringify(v.value)} does not fit`);
  }
  for (const c of changes) {
    const def = byKey.get(c.key);
    if (def === undefined) throw new Error(`settings registry: a default change names the unknown key '${c.key}'`);
    if (!valueFitsSchema(def.schema, c.from) || !valueFitsSchema(def.schema, c.to)) {
      throw new Error(`settings registry: the default change of '${c.key}' names a value outside its schema`);
    }
  }
}

assertRetirementLedgers(SETTINGS, RETIRED_SETTINGS, RETIRED_VALUES, SETTING_DEFAULT_CHANGES);

/** The retirement row of `key`, or undefined for a key that was never retired. */
export function retiredSetting(key: unknown): RetiredSetting | undefined {
  return typeof key === 'string' ? RETIRED_SETTINGS.find((r) => r.key === key) : undefined;
}
