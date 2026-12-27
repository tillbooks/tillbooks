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
import { RECEIVABLE_SETTINGS } from './receivableSettings.js';
import { PAYMENT_CHECK_SETTINGS } from './paymentCheckSettings.js';
import { OPEN_ITEMS_SETTINGS } from './openItemsSettings.js';
import { KOSTENRECHNUNG_SETTINGS } from './kostenrechnungSettings.js';
import { GROUP_COMPANY_SETTINGS, GROUP_HOLDER_SETTINGS } from './groupSettings.js';
// D257 item 1: the book's areas of the menu, one boolean per optional area.
import { JOURNAL_SETTINGS } from './journalSettings.js';
import { BOOK_AREA_SETTINGS } from './bookAreaSettings.js';
import { MENU_SETTINGS } from './menuSettings.js';
// A04 (the opening-balance step, 02.12.2026): the account an opening difference is suggested to.
import { OPENING_SETTINGS } from '../ledger/openingSettings.js';
// The Einrichten hub (owner pick 02.12.2026): the business questions, the steps set aside, the MWST hint.
import { SETUP_SETTINGS } from '../onboarding/setupSettings.js';
import { SOD_RULES_TEMPLATE } from '../access/sodTemplate.js';
// Erste Schritte (D280, pick C of 17.12.2026): the first start's two door icons and the group-profile offer.
import { FIRST_RUN_SETTINGS } from '../onboarding/firstRunSettings.js';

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
   * G24 K1 (US-G24.5, D305): a RUNTIME key. Changing it is an everyday direct act with its own audit (a start number,
   * the bank account a currency is paid to), never part of a configuration draft or package, and never restored by
   * `config_revert` (a counter never moves back). Always `portable: 'book'` too (asserted in `./settings.ts`).
   * Absent means not runtime.
   */
  readonly runtime?: true;
  /**
   * G04 item 9: a FACT OF THE BOOKS that is no counter: the value only fits the bookings it was saved with (the one stock
   * account a book can be valued on, J06 §12). An agent's restore takes it from the backup, with the books, as it does a
   * `runtime` key; a revert and a package treat it like any other setting. Absent means it is a rule, and follows the source.
   */
  readonly ofTheBooks?: true;
  /**
   * G23 (D230): the change of this setting changes what the books do although its dial family is `customize`.
   * Money path is read through `isMoneyPathSetting` (`./moneyPath.ts`): a family other than `customize`, a
   * presentation that widens what the agent may do, or this flag. Absent means "not declared".
   */
  readonly moneyPath?: true;
  /**
   * A46 K2 (§4.1): a GROUP key. Stored in `group_setting`, set only by the group verb `group_setting_set`, never by
   * `settings_set` (which refuses it, field `key`). Group keys live in `GROUP_HOLDER_SETTINGS`, outside `SETTINGS`.
   */
  readonly holder?: 'group';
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
  // --- G22 §11, the page «Abschluss» (closing-3, D311) -------------------------------------------
  // Pacing is product, not law: today's ten days stay the default, and the date is derived when read, so a change
  // moves the open month checklists too.
  {
    key: 'closing.due_days',
    schema: { type: 'integer', min: 1, max: 60, unit: 'days' },
    default: 10,
    owningCapability: 'manage_checklists',
    dialCapability: 'customize',
    area: { id: 'G22', label: { en: 'Checklists', 'de-CH': 'Checklisten' } },
    label: { en: 'Days until a month is due', 'de-CH': 'Tage bis fällig' },
    description: {
      en: 'How many days after a month ends its closing steps are due. A change moves the open months too.',
      'de-CH': 'Wie viele Tage nach Monatsende die Schritte des Monats fällig sind. Eine Änderung gilt auch für offene Monate.',
    },
  },
  {
    key: 'closing.step_review',
    schema: { type: 'enum', values: ['on', 'off'] },
    default: 'on',
    owningCapability: 'manage_checklists',
    dialCapability: 'customize',
    area: { id: 'G22', label: { en: 'Checklists', 'de-CH': 'Checklisten' } },
    label: { en: 'Review as a step of the month', 'de-CH': 'Prüfung als Schritt des Monats' },
    description: {
      en: 'on (default): a month shows how many bookings are not approved yet, and counts them as an open step. off: the month has no such step.',
      'de-CH': 'on (Standard): ein Monat zeigt, wie viele Buchungen noch nicht freigegeben sind, und zählt das als offenen Schritt. off: der Monat hat diesen Schritt nicht.',
    },
  },
  {
    key: 'closing.step_receipts',
    schema: { type: 'enum', values: ['on', 'off'] },
    default: 'on',
    owningCapability: 'manage_checklists',
    dialCapability: 'customize',
    area: { id: 'G22', label: { en: 'Checklists', 'de-CH': 'Checklisten' } },
    label: { en: 'Receipts as a step of the month', 'de-CH': 'Belege als Schritt des Monats' },
    description: {
      en: 'on (default): a month shows how many booked bank lines have no receipt yet, and counts them as an open step. off: the month has no such step.',
      'de-CH': 'on (Standard): ein Monat zeigt, wie viele gebuchte Bankzeilen noch keinen Beleg haben, und zählt das als offenen Schritt. off: der Monat hat diesen Schritt nicht.',
    },
  },
  {
    key: 'closing.keep_person',
    schema: { type: 'enum', values: ['on', 'off'] },
    default: 'on',
    owningCapability: 'manage_checklists',
    dialCapability: 'customize',
    area: { id: 'G22', label: { en: 'Checklists', 'de-CH': 'Checklisten' } },
    label: { en: 'Keep the person of a step', 'de-CH': 'Person eines Schritts behalten' },
    description: {
      en: 'on (default): whoever does a step in one month does it in the next ones too, until somebody else is named. off: every month starts without a person.',
      'de-CH': 'on (Standard): wer einen Schritt in einem Monat macht, macht ihn auch in den folgenden, bis jemand anderes eingetragen ist. off: jeder Monat beginnt ohne Person.',
    },
  },
  // Art. 957 Abs. 2 and 958 Abs. 3 OR: two facts TILL does not hold decide whether six months to submit the accounts apply.
  {
    key: 'closing.association_must_register',
    schema: { type: 'enum', values: ['unknown', 'yes', 'no'] },
    default: 'unknown',
    owningCapability: 'manage_checklists',
    dialCapability: 'customize',
    area: { id: 'G22', label: { en: 'Checklists', 'de-CH': 'Checklisten' } },
    label: { en: 'Association: must be in the commercial register', 'de-CH': 'Verein: muss ins Handelsregister' },
    description: {
      en: 'An association must be in the commercial register if it runs a commercially organised business for its purpose, needs an audit, or mainly collects or distributes assets abroad for charitable, religious, cultural, educational or social purposes (Civil Code Art. 61 para. 2; only this last case knows exceptions, Commercial Register Ordinance Art. 90 para. 2). Then it has six months after the end of the fiscal year to submit its annual accounts for approval. unknown (default): the year close shows the day with this condition. yes: it shows the day. no: it shows none.',
      'de-CH': 'Ein Verein muss ins Handelsregister, wenn er für seinen Zweck ein nach kaufmännischer Art geführtes Gewerbe betreibt, revisionspflichtig ist oder hauptsächlich Vermögenswerte im Ausland sammelt oder verteilt, die für karitative, religiöse, kulturelle, erzieherische oder soziale Zwecke bestimmt sind (ZGB Art. 61 Abs. 2; Ausnahmen gibt es nur für diesen letzten Fall, HRegV Art. 90 Abs. 2). Dann hat er nach Ende des Geschäftsjahres sechs Monate, um die Jahresrechnung zur Genehmigung vorzulegen. unknown (Standard): der Jahresabschluss zeigt den Tag mit dieser Bedingung. yes: er zeigt den Tag. no: er zeigt keinen.',
    },
  },
  {
    key: 'closing.foundation_without_auditor',
    schema: { type: 'enum', values: ['no', 'yes'] },
    default: 'no',
    owningCapability: 'manage_checklists',
    dialCapability: 'customize',
    area: { id: 'G22', label: { en: 'Checklists', 'de-CH': 'Checklisten' } },
    label: { en: 'Foundation: freed from appointing an auditor', 'de-CH': 'Stiftung: von der Revisionsstelle befreit' },
    description: {
      en: 'The supervisory authority can free a foundation from appointing an auditor (Civil Code Art. 83b para. 2). no (default): the foundation has six months after the end of the fiscal year to submit its annual accounts for approval, and the year close shows the day. yes: this term does not hold, and the year close shows none.',
      'de-CH': 'Die Aufsichtsbehörde kann eine Stiftung von der Pflicht befreien, eine Revisionsstelle zu bezeichnen (ZGB Art. 83b Abs. 2). no (Standard): die Stiftung hat nach Ende des Geschäftsjahres sechs Monate, um die Jahresrechnung zur Genehmigung vorzulegen, und der Jahresabschluss zeigt den Tag. yes: diese Frist gilt nicht, und der Jahresabschluss zeigt keinen.',
    },
  },
  // --- The owner's three answers of 22.12.2026, each a default with its alternatives (G22 §11.6, D287) ---
  // Words only: every stored kind stays `soft` or `hard`, and so does what an agent reads.
  {
    key: 'closing.lock_words',
    schema: { type: 'enum', values: ['soft_hard', 'closed_firm', 'closed_final'] },
    default: 'soft_hard',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'G22', label: { en: 'Checklists', 'de-CH': 'Checklisten' } },
    label: { en: 'Words for a closed month', 'de-CH': 'Wörter für einen geschlossenen Monat' },
    description: {
      en: 'soft_hard (default): soft and hard. closed_firm: closed and firmly closed. closed_final: closed and final. Only the words change; what the two locks allow stays the same.',
      'de-CH': 'soft_hard (Standard): weich und hart. closed_firm: geschlossen und fest abgeschlossen. closed_final: geschlossen und endgültig. Nur die Wörter ändern sich; was die beiden Sperren erlauben, bleibt gleich.',
    },
  },
  // A sealed year cannot be opened again, so what a missing closing rate does at the seal is a person's choice.
  {
    key: 'closing.year_missing_rates',
    schema: { type: 'enum', values: ['warn', 'refuse', 'off'] },
    default: 'warn',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'G22', label: { en: 'Checklists', 'de-CH': 'Checklisten' } },
    label: { en: 'Closing a year while an exchange rate is missing', 'de-CH': 'Jahr abschliessen, wenn ein Kurs fehlt' },
    description: {
      en: 'warn (default): TILL names the currencies without a rate at the year end, and the year closes once you confirm that. refuse: the year does not close; for one year a person can override it, and that is recorded. off: no check.',
      'de-CH': 'warn (Standard): TILL nennt die Währungen ohne Kurs am Jahresende, und das Jahr schliesst, wenn du das bestätigst. refuse: das Jahr schliesst nicht; für ein einzelnes Jahr kann eine Person das übersteuern, und das wird festgehalten. off: keine Prüfung.',
    },
  },
  // SA-S5 (24.12.2026): 9.32 typed for 0.932 is a valid rate. A new book is told, a book from before keeps 0 (generation 63).
  {
    key: 'fx.rate_check_percent',
    schema: { type: 'integer', min: 0, max: 1000, unit: 'percent' },
    default: 10,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    moneyPath: true,
    area: { id: 'G22', label: { en: 'Checklists', 'de-CH': 'Checklisten' } },
    label: { en: 'Warn when a new rate is that far from the last one, in percent', 'de-CH': 'Warnen, wenn ein neuer Kurs so viel Prozent vom letzten abweicht' },
    description: {
      en: 'A rate somebody enters in the rate list (the page Exchange rates, the closing, an agent) or types for the opening balance of a bank account is held against the last one of its currency. Further away than this many percent (10 is the default), TILL says so and stops nothing, so a misplaced decimal point is seen before an invoice uses the rate. A rate typed on a bill, a payment or an entry is not checked. 0: no check.',
      'de-CH': 'Ein Kurs, den jemand hinterlegt (Seite Wechselkurse, Abschluss, Agent) oder für den Eröffnungssaldo eines Bankkontos tippt, wird mit dem letzten seiner Währung verglichen. Weicht er mehr als so viele Prozent ab (Standard 10), sagt TILL es und hält nichts an, damit ein verrutschtes Komma auffällt, bevor eine Rechnung den Kurs braucht. Ein Kurs auf einer Lieferantenrechnung, einer Zahlung oder einer Buchung wird nicht geprüft. 0: keine Prüfung.',
    },
  },
  // A draft inside a sealed year can never be booked: the year waits for it, unless the company says otherwise.
  {
    key: 'closing.year_open_drafts',
    schema: { type: 'enum', values: ['refuse', 'allow'] },
    default: 'refuse',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'G22', label: { en: 'Checklists', 'de-CH': 'Checklisten' } },
    label: { en: 'Closing a year with drafts in it', 'de-CH': 'Jahr abschliessen, wenn Entwürfe offen sind' },
    description: {
      en: 'refuse (default): a year closes only once everything that waits to be booked on a day in it is booked or dropped (drafts, supplier bills, claims, stock counts and more), because it could never be booked afterwards; what only its payout books is said before, and you confirm it. allow: the year closes, nothing is asked and all of it stays as it is.',
      'de-CH': 'refuse (Standard): ein Jahr schliesst erst, wenn alles gebucht oder verworfen ist, was auf einen Tag dieses Jahres wartet (Entwürfe, Lieferantenrechnungen, Spesen, Inventuren und anderes), denn danach lässt es sich nie mehr buchen; was erst seine Auszahlung bucht, wird vorher genannt, und du bestätigst es. allow: das Jahr schliesst, ohne zu fragen, und alles davon bleibt, wie es ist.',
    },
  },
  // A22 US-A22.10: the accounts exchange differences are booked on, gains and losses apart.
  {
    key: 'fx.sales_gain_account',
    schema: { type: 'string', maxLength: 200 },
    default: '',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'A22', label: { en: 'Exchange rates', 'de-CH': 'Wechselkurse' } },
    label: { en: 'Account for exchange gains: customers', 'de-CH': 'Konto für Kursgewinne: Kunden' },
    description: {
      en: 'Where it is booked when what a customer paid in another currency is worth more than on the invoice. Empty (default): account 3806. Or a number of your chart, also one per currency, for example 6950, EUR 6951. Take an account that only holds exchange differences: a hand entry between it and customers, suppliers or a bank account counts as one. It applies to new entries.',
      'de-CH': 'Wohin gebucht wird, wenn gilt: was ein Kunde in fremder Währung bezahlt, ist mehr wert als auf der Rechnung. Leer (Standard): Konto 3806. Oder eine Nummer aus deinem Kontenplan, auch eine je Währung, zum Beispiel 6950, EUR 6951. Nimm ein Konto, das nur Kursdifferenzen enthält: Eine Handbuchung zwischen ihm und Debitoren, Kreditoren oder einem Bankkonto gilt als Kursdifferenz. Gilt für neue Buchungen.',
    },
  },
  {
    key: 'fx.sales_loss_account',
    schema: { type: 'string', maxLength: 200 },
    default: '',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'A22', label: { en: 'Exchange rates', 'de-CH': 'Wechselkurse' } },
    label: { en: 'Account for exchange losses: customers', 'de-CH': 'Konto für Kursverluste: Kunden' },
    description: {
      en: 'Where it is booked when what a customer paid in another currency is worth less than on the invoice. Empty (default): account 3806. Or a number of your chart, also one per currency, for example 6950, EUR 6951. Take an account that only holds exchange differences: a hand entry between it and customers, suppliers or a bank account counts as one. It applies to new entries.',
      'de-CH': 'Wohin gebucht wird, wenn gilt: was ein Kunde in fremder Währung bezahlt, ist weniger wert als auf der Rechnung. Leer (Standard): Konto 3806. Oder eine Nummer aus deinem Kontenplan, auch eine je Währung, zum Beispiel 6950, EUR 6951. Nimm ein Konto, das nur Kursdifferenzen enthält: Eine Handbuchung zwischen ihm und Debitoren, Kreditoren oder einem Bankkonto gilt als Kursdifferenz. Gilt für neue Buchungen.',
    },
  },
  {
    key: 'fx.purchase_gain_account',
    schema: { type: 'string', maxLength: 200 },
    default: '',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'A22', label: { en: 'Exchange rates', 'de-CH': 'Wechselkurse' } },
    label: { en: 'Account for exchange gains: suppliers', 'de-CH': 'Konto für Kursgewinne: Lieferanten' },
    description: {
      en: 'Where it is booked when a supplier paid in another currency cost less than on the bill. Empty (default): account 4906. Or a number of your chart, also one per currency, for example 6950, EUR 6951. Take an account that only holds exchange differences: a hand entry between it and customers, suppliers or a bank account counts as one. It applies to new entries.',
      'de-CH': 'Wohin gebucht wird, wenn gilt: ein in fremder Währung bezahlter Lieferant kostet weniger als auf der Rechnung. Leer (Standard): Konto 4906. Oder eine Nummer aus deinem Kontenplan, auch eine je Währung, zum Beispiel 6950, EUR 6951. Nimm ein Konto, das nur Kursdifferenzen enthält: Eine Handbuchung zwischen ihm und Debitoren, Kreditoren oder einem Bankkonto gilt als Kursdifferenz. Gilt für neue Buchungen.',
    },
  },
  {
    key: 'fx.purchase_loss_account',
    schema: { type: 'string', maxLength: 200 },
    default: '',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'A22', label: { en: 'Exchange rates', 'de-CH': 'Wechselkurse' } },
    label: { en: 'Account for exchange losses: suppliers', 'de-CH': 'Konto für Kursverluste: Lieferanten' },
    description: {
      en: 'Where it is booked when a supplier paid in another currency cost more than on the bill. Empty (default): account 4906. Or a number of your chart, also one per currency, for example 6950, EUR 6951. Take an account that only holds exchange differences: a hand entry between it and customers, suppliers or a bank account counts as one. It applies to new entries.',
      'de-CH': 'Wohin gebucht wird, wenn gilt: ein in fremder Währung bezahlter Lieferant kostet mehr als auf der Rechnung. Leer (Standard): Konto 4906. Oder eine Nummer aus deinem Kontenplan, auch eine je Währung, zum Beispiel 6950, EUR 6951. Nimm ein Konto, das nur Kursdifferenzen enthält: Eine Handbuchung zwischen ihm und Debitoren, Kreditoren oder einem Bankkonto gilt als Kursdifferenz. Gilt für neue Buchungen.',
    },
  },
  {
    key: 'fx.valuation_gain_account',
    schema: { type: 'string', maxLength: 200 },
    default: '',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'A22', label: { en: 'Exchange rates', 'de-CH': 'Wechselkurse' } },
    label: { en: 'Account for exchange gains: the valuation', 'de-CH': 'Konto für Kursgewinne: Bewertung' },
    description: {
      en: 'Where it is booked when money, claims and debts in another currency are worth more for you in your books at the end of a period. Empty (default): account 6949. Or a number of your chart, also one per currency, for example 6950, EUR 6951. Take an account that only holds exchange differences: a hand entry between it and customers, suppliers or a bank account counts as one. It applies to new entries.',
      'de-CH': 'Wohin gebucht wird, wenn gilt: Geld, Forderungen und Schulden in fremder Währung sind am Ende einer Periode für dich mehr wert. Leer (Standard): Konto 6949. Oder eine Nummer aus deinem Kontenplan, auch eine je Währung, zum Beispiel 6950, EUR 6951. Nimm ein Konto, das nur Kursdifferenzen enthält: Eine Handbuchung zwischen ihm und Debitoren, Kreditoren oder einem Bankkonto gilt als Kursdifferenz. Gilt für neue Buchungen.',
    },
  },
  {
    key: 'fx.valuation_loss_account',
    schema: { type: 'string', maxLength: 200 },
    default: '',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'A22', label: { en: 'Exchange rates', 'de-CH': 'Wechselkurse' } },
    label: { en: 'Account for exchange losses: the valuation', 'de-CH': 'Konto für Kursverluste: Bewertung' },
    description: {
      en: 'Where it is booked when money, claims and debts in another currency are worth less for you in your books at the end of a period. Empty (default): account 6949. Or a number of your chart, also one per currency, for example 6950, EUR 6951. Take an account that only holds exchange differences: a hand entry between it and customers, suppliers or a bank account counts as one. It applies to new entries.',
      'de-CH': 'Wohin gebucht wird, wenn gilt: Geld, Forderungen und Schulden in fremder Währung sind am Ende einer Periode für dich weniger wert. Leer (Standard): Konto 6949. Oder eine Nummer aus deinem Kontenplan, auch eine je Währung, zum Beispiel 6950, EUR 6951. Nimm ein Konto, das nur Kursdifferenzen enthält: Eine Handbuchung zwischen ihm und Debitoren, Kreditoren oder einem Bankkonto gilt als Kursdifferenz. Gilt für neue Buchungen.',
    },
  },
  // A22 US-A22.11: losses only.
  {
    key: 'closing.fx_unrealised_gains',
    schema: { type: 'enum', values: ['book', 'leave_out'] },
    default: 'book',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'A22', label: { en: 'Exchange rates', 'de-CH': 'Wechselkurse' } },
    label: { en: 'Unrealised exchange gains at the end of a period', 'de-CH': 'Nicht realisierte Kursgewinne am Periodenende' },
    description: {
      en: 'book (default): the valuation books gains and losses. leave_out: it books losses only, account by account and currency by currency; a gain is named and stays out of the books until the money moves. Francs left on an emptied account are booked either way. It applies to the next valuation.',
      'de-CH': 'book (Standard): Die Bewertung bucht Gewinne und Verluste. leave_out: Sie bucht nur Verluste, für jedes Konto und jede Währung einzeln; ein Gewinn wird genannt und bleibt aus den Büchern, bis das Geld fliesst. Franken auf einem geleerten Konto werden so oder so gebucht. Gilt ab der nächsten Bewertung.',
    },
  },
  {
    key: 'closing.revalue_after_reversal',
    schema: { type: 'enum', values: ['allowed', 'blocked'] },
    default: 'allowed',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'G22', label: { en: 'Checklists', 'de-CH': 'Checklisten' } },
    label: { en: 'Revalue again after a reversal', 'de-CH': 'Nach einem Storno neu bewerten' },
    description: {
      en: 'allowed (default): when the revaluation of a day was reversed, a corrected one can be booked for it as a new entry. blocked: a day is revalued once, also after a reversal.',
      'de-CH': 'allowed (Standard): ist die Neubewertung eines Tages storniert, kann eine korrigierte als neue Buchung folgen. blocked: ein Tag wird einmal bewertet, auch nach einem Storno.',
    },
  },
  // G22 §12.1 (D359): only which lines the bank check lists; what it asks for and when it passes stay the same.
  {
    key: 'closing.empty_bank_accounts',
    schema: { type: 'enum', values: ['hide', 'show'] },
    default: 'hide',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'G22', label: { en: 'Checklists', 'de-CH': 'Checklisten' } },
    label: { en: 'Empty bank accounts in the year-end check', 'de-CH': 'Leere Bankkonten bei der Prüfung per Jahresende' },
    description: {
      en: 'hide (default): a bank account without money and without a booking in the year is not listed. show: it is listed, and nothing is asked for it.',
      'de-CH': 'hide (Standard): ein Bankkonto ohne Geld und ohne Buchung im Jahr wird nicht aufgeführt. show: es steht in der Liste, und niemand muss etwas dazu eintragen.',
    },
  },
  // --- A03 §3a, what a filed VAT return locks (D327, the owner on 23.12.2026: "Let them pass") ---
  {
    key: 'periods.vat_filed_lock',
    schema: { type: 'enum', values: ['closing_entries', 'all'] },
    default: 'closing_entries',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'A03', label: { en: 'Audit trail', 'de-CH': 'Protokoll' } },
    label: { en: 'What a filed VAT return locks', 'de-CH': 'Was eine eingereichte MWST-Abrechnung sperrt' },
    description: {
      en: 'closing_entries (default): once a VAT return is marked as filed, its months take no booking that touches VAT (a tax code, a VAT account 1170, 1171, 2200 or 2201, or a turnover account; for a company that settles on payments received, open customer and supplier items too). A depreciation, an accrual, a provision, a revaluation or the allowance for doubtful receivables (1109 against 3805, without a tax code) still books until the year is closed. all: the months take no booking at all, except the VAT settlement and the closing entries of the year. A month you closed yourself and a closed year stay shut under both.',
      'de-CH': 'closing_entries (Standard): Ist eine MWST-Abrechnung als eingereicht markiert, nehmen ihre Monate keine Buchung mehr an, die MWST berührt (ein Steuercode, ein MWST-Konto 1170, 1171, 2200 oder 2201 oder ein Umsatzkonto; bei Abrechnung nach vereinnahmten Entgelten auch offene Posten von Kunden und Lieferanten). Abschreibung, Abgrenzung, Rückstellung, Neubewertung und das Delkredere (1109 gegen 3805, ohne Steuercode) gehen weiter, bis das Jahr abgeschlossen ist. all: Die Monate nehmen gar keine Buchung mehr an, ausser der MWST-Saldierung und den Abschlussbuchungen des Jahres. Ein Monat, den du selbst geschlossen hast, und ein abgeschlossenes Jahr bleiben bei beiden zu.',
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
  // --- A07 §15, where an Entgeltsminderung stands on the return ------------------------------------
  // The ESTV allows both: Ziffer 200 before reductions with the reductions on 235, or 200 already net of them
  // (MWST-Info 15 Ziff. 1.3, MWST-Info 12 Ziff. 18.1.3). `in_200` (default) is the return as it always was. 299, the
  // lines below it and the amount due are the same either way. Read at ONE place (`vat/reductionsLine.ts`); a filed
  // period keeps the way it was filed.
  {
    key: 'vat.reductions_line',
    schema: { type: 'enum', values: ['in_200', 'own_line'] },
    default: 'in_200',
    owningCapability: 'manage_vat_config',
    dialCapability: 'vat-file',
    humanOnly: true,
    area: { id: 'A05', label: { en: 'VAT', 'de-CH': 'MWST' } },
    label: { en: 'Credit notes, cash discounts and losses on the VAT return', 'de-CH': 'Gutschriften, Skonti und Verluste in der MWST-Abrechnung' },
    description: {
      en: 'in_200 (default): credit notes, cash discounts and bad debts are already deducted in Ziffer 200. own_line: Ziffer 200 shows the turnover before them and Ziffer 235 deducts them. The FTA allows both, and you pay the same VAT. Applies to every open period; a filed one stays as you filed it.',
      'de-CH': 'in_200 (Standard): Gutschriften, Skonti und Debitorenverluste sind in Ziffer 200 schon abgezogen. own_line: Ziffer 200 zeigt den Umsatz davor, Ziffer 235 zieht sie ab. Die ESTV lässt beides zu, und du zahlst gleich viel MWST. Gilt für jede offene Periode; eine eingereichte bleibt, wie du sie eingereicht hast.',
    },
  },
  // --- A03 §3b, a booking into a VAT return that is ready (lane erp-vat, 23.12.2026) ---------------
  // Business Central has the same choice as «VAT Period Control» for a released return. `off` is every version before it.
  // `refuse` is lifted here and nowhere else: `warn` is the level that lets a single booking through and says so.
  {
    key: 'vat.ready_period_booking',
    schema: { type: 'enum', values: ['off', 'warn', 'refuse'] },
    default: 'off',
    owningCapability: 'manage_vat_config',
    dialCapability: 'vat-file',
    humanOnly: true,
    area: { id: 'A05', label: { en: 'VAT', 'de-CH': 'MWST' } },
    label: { en: 'Booking into a VAT return that is ready', 'de-CH': 'Buchung in eine bereite MWST-Abrechnung' },
    description: {
      en: 'Applies from the export of the return (or your word that it was handed in) until the period is marked as filed, to bookings that touch VAT. off (default): it books and says nothing. warn: it books, and the answer names the period. refuse: it does not book. It reads the checklist of the period: it applies once the export or the hand-in is recorded there, until you reopen that step there. A later booking does not lift it.',
      'de-CH': 'Gilt vom Export der Abrechnung (oder deiner Bestätigung der Einreichung) bis die Periode als eingereicht markiert ist, für Buchungen mit MWST-Bezug. off (Standard): Die Buchung geht ohne Hinweis durch. warn: Sie wird gebucht, und die Antwort nennt die Periode. refuse: Sie wird nicht gebucht. Massgebend ist die Checkliste der Periode: Es gilt, sobald dort der Export oder die Einreichung festgehalten ist, bis du diesen Schritt dort wieder öffnest. Eine spätere Buchung hebt es nicht auf.',
    },
  },
  // --- A06 US-A06.8, turnover moved between two flat-rate activities (VAT benchmark V5, 26.12.2026) --
  {
    key: 'vat.activity_move_without_code',
    schema: { type: 'enum', values: ['ask', 'accept'] },
    default: 'ask',
    owningCapability: 'manage_vat_config',
    dialCapability: 'vat-file',
    humanOnly: true,
    area: { id: 'A05', label: { en: 'VAT', 'de-CH': 'MWST' } },
    label: { en: 'Turnover moved to another activity without a VAT code', 'de-CH': 'Umsatz ohne MWST-Code in eine andere Tätigkeit umbuchen' },
    description: {
      en: 'Only for net tax rates with several activities. ask (default): an entry that takes turnover off the account of one activity and puts it on the account of another without a VAT code is not booked, because the VAT return would still tax the old activity; the answer shows the entry with its code. accept: it books, and the return does not change.',
      'de-CH': 'Nur bei Saldosteuersätzen mit mehreren Tätigkeiten. ask (Standard): Eine Buchung, die Umsatz ohne MWST-Code vom Konto einer Tätigkeit auf das Konto einer anderen verschiebt, wird nicht gebucht, weil die Abrechnung weiter die alte Tätigkeit besteuern würde. Die Antwort zeigt die Buchung mit Code. accept: Sie wird gebucht, und die Abrechnung bleibt gleich.',
    },
  },
  // --- A07 US-A07.17, the boxes no booking reaches (lane erp-vat, 23.12.2026) ----------------------
  {
    key: 'vat.entered_boxes',
    schema: { type: 'boolean' },
    default: false,
    owningCapability: 'manage_vat_config',
    dialCapability: 'vat-file',
    humanOnly: true,
    area: { id: 'A05', label: { en: 'VAT', 'de-CH': 'MWST' } },
    label: { en: 'Enter amounts into the VAT return', 'de-CH': 'Beträge in der MWST-Abrechnung eintragen' },
    description: {
      en: 'Off (default): the return shows only what the bookings give. On: you can also enter amounts no booking reaches, such as subsidies, donations, the value of land or a correction of the input tax. They count in the return and its file. An amount you entered stays in its return when you switch this off again.',
      'de-CH': 'Aus (Standard): Die Abrechnung zeigt nur, was aus den Buchungen kommt. Ein: Du kannst auch Beträge eintragen, die keine Buchung erreicht, zum Beispiel Subventionen, Spenden, den Wert des Bodens oder eine Korrektur der Vorsteuer. Sie zählen in der Abrechnung und in ihrer Datei. Ein eingetragener Betrag bleibt in seiner Abrechnung, auch wenn du dies wieder ausschaltest.',
    },
  },
  // --- A05 US-A05.10, a code the VAT form does not know (lane erp-vat, 24.12.2026) -----------------
  // It judges a code when it is saved, never one that stands (`core/vat/codeOnForm.ts`).
  {
    key: 'vat.code_check',
    schema: { type: 'enum', values: ['refuse', 'accept'] },
    default: 'refuse',
    owningCapability: 'manage_vat_config',
    dialCapability: 'vat-file',
    humanOnly: true,
    area: { id: 'A05', label: { en: 'VAT', 'de-CH': 'MWST' } },
    label: { en: 'VAT code the form does not know', 'de-CH': 'Steuercode, den das MWST-Formular nicht kennt' },
    description: {
      en: 'refuse (default): a new or changed VAT code needs a box the official VAT form has for its kind, and a rate of the law for that box. The rates before 2018 go with their own boxes. Codes that already stand are not touched. accept: every box and every rate is saved, and the return shows them as they are.',
      'de-CH': 'refuse (Standard): Ein neuer oder geänderter Steuercode braucht eine Ziffer, die das amtliche MWST-Formular für seine Art hat, und einen Satz, den das Gesetz für diese Ziffer kennt. Die Sätze vor 2018 gehören zu ihren eigenen Ziffern. Bestehende Codes bleiben, wie sie sind. accept: Jede Ziffer und jeder Satz wird gespeichert, und die Abrechnung zeigt sie so.',
    },
  },
  // --- V14 of the VAT benchmark (26.12.2026): a code name that is taken ----------------------------
  // V11 (US-A07.30): a correction code (Ziffer 410, 415, 420) booked on the opposite side (`core/vat/correctionSide.ts`).
  {
    key: 'vat.correction_code_side',
    schema: { type: 'enum', values: ['warn', 'refuse'] },
    default: 'warn',
    owningCapability: 'manage_vat_config',
    dialCapability: 'post',
    moneyPath: true,
    humanOnly: true,
    area: { id: 'A05', label: { en: 'VAT', 'de-CH': 'MWST' } },
    label: { en: 'Input tax correction booked on the opposite side', 'de-CH': 'Vorsteuerkorrektur auf der Gegenseite gebucht' },
    description: {
      en: 'A code on Ziffer 415 or 420 lowers the input tax deduction when booked on the credit side, a code on Ziffer 410 raises it on the debit side. warn (default): a line on the other side posts as today and vat_period_checks shows one row per period; post_entry and post_entries also name it in their answer with both readings (correctionOnOppositeSide). refuse: such a line is refused correction_on_opposite_side in every posting; only post_entry and post_entries take correctionSide: intended from a person, for the one posting (kept in the audit log). A posting is judged by what it does with the code in sum, so a discount line on a larger bill is not one. No figure of the return changes either way. Never named or refused: a reversal, and the Skonto, credit note or VAT correction of a bill, which take back the code of the bill.',
      'de-CH': 'Ein Code auf Ziffer 415 oder 420 kürzt den Vorsteuerabzug, wenn er im Haben gebucht ist, ein Code auf Ziffer 410 erhöht ihn im Soll. warn (Standard): Eine Zeile auf der anderen Seite wird wie heute gebucht, und vat_period_checks zeigt eine Zeile pro Periode; post_entry und post_entries nennen sie auch in ihrer Antwort mit beiden Lesarten (correctionOnOppositeSide). refuse: Eine solche Zeile wird in jeder Buchung mit correction_on_opposite_side abgelehnt; nur post_entry und post_entries nehmen dafür von einer Person correctionSide: intended entgegen (steht im Protokoll). Es zählt, was die Buchung mit dem Code in der Summe tut, eine Rabattzeile auf einer grösseren Rechnung ist also keine. Keine Zahl der Abrechnung ändert sich dadurch. Nie genannt oder abgelehnt werden eine Stornobuchung sowie Skonto, Gutschrift und MWST-Korrektur einer Rechnung, die den Code der Rechnung zurücknehmen.',
    },
  },
  // `vat_code_upsert` asks before it changes the kind, rate or box of a code that stands (`core/vat/taxCodes.ts`).
  {
    key: 'vat.code_overwrite',
    schema: { type: 'enum', values: ['refuse', 'replace'] },
    default: 'refuse',
    owningCapability: 'manage_vat_config',
    dialCapability: 'vat-file',
    humanOnly: true,
    area: { id: 'A05', label: { en: 'VAT', 'de-CH': 'MWST' } },
    label: { en: 'VAT code whose name is taken', 'de-CH': 'Steuercode, dessen Name schon vergeben ist' },
    description: {
      en: 'refuse (default): saving a VAT code under a name that already stands with another kind, rate or box is refused, unless the call says ifExists: replace (the form in the settings asks you). Kind, rate and box of a code with bookings never change. replace: the code is changed without a question, as before.',
      'de-CH': 'refuse (Standard): Ein Steuercode unter einem Namen, der schon mit anderer Art, anderem Satz oder anderer Ziffer besteht, wird nicht gespeichert, ausser der Aufruf sagt ifExists: replace (das Formular in den Einstellungen fragt dich). Art, Satz und Ziffer eines Codes mit Buchungen ändern sich nie. replace: Der Code wird ohne Rückfrage geändert, wie bisher.',
    },
  },
  // --- A05 US-A05.9, a change of the method without a day (lane erp-vat, 24.12.2026) ---------------
  // Only while VAT is booked and nothing is filed (`core/vat/methodSwitch.ts`). Once a period is filed the day is always needed.
  {
    key: 'vat.undated_method_change',
    schema: { type: 'enum', values: ['ask', 'accept'] },
    default: 'ask',
    owningCapability: 'manage_vat_config',
    dialCapability: 'vat-file',
    humanOnly: true,
    area: { id: 'A05', label: { en: 'VAT', 'de-CH': 'MWST' } },
    label: { en: 'Change of the VAT method without a day', 'de-CH': 'Wechsel der MWST-Methode ohne Datum' },
    description: {
      en: 'ask (default): once VAT is booked, a new method, a new accounting timing or «not registered» needs the day it counts from, or the reason why the old entry was wrong. Periods before that day keep their method. accept: the change counts for every period that is not filed yet, without a question. Before VAT is booked nothing asks either way, and once a period is filed the day is always needed.',
      'de-CH': 'ask (Standard): Sobald MWST gebucht ist, braucht eine neue Methode, eine neue Abrechnungsart oder «nicht MWST-pflichtig» den Tag, ab dem es gilt, oder den Grund, warum die alte Angabe falsch war. Perioden vor diesem Tag behalten ihre Methode. accept: Der Wechsel gilt ohne Rückfrage für alle Perioden, die noch nicht eingereicht sind. Bevor MWST gebucht ist, fragt so oder so nichts, und ist eine Periode eingereicht, braucht es den Tag immer.',
    },
  },
  // --- A05 US-A05.11, a code before its start day (erf-V10, 24.12.2026) ------------------------------
  {
    key: 'vat.code_start_day',
    schema: { type: 'enum', values: ['refuse', 'off'] },
    default: 'refuse',
    owningCapability: 'manage_vat_config',
    dialCapability: 'vat-file',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'A05', label: { en: 'VAT', 'de-CH': 'MWST' } },
    label: { en: 'VAT code before its start day', 'de-CH': 'MWST-Code vor seinem Starttag' },
    description: {
      en: 'refuse (default): a line whose supply lies before the start day of its VAT code is not booked, so a new rate is never used too early. A correction keeps the code of what it corrects. A code without a start day is always valid. off: the start day is only shown.',
      'de-CH': 'refuse (Standard): Eine Zeile, deren Leistung vor dem Starttag ihres MWST-Codes liegt, wird nicht gebucht. So gilt ein neuer Satz nie zu früh. Eine Korrektur behält den Code dessen, was sie korrigiert. Ein Code ohne Starttag gilt immer. off: Der Starttag wird nur angezeigt.',
    },
  },
  // --- A05 US-A05.8, a method without a registration (lane erp-vat, 24.12.2026) --------------------
  // It judges what is said now and hides nothing: a book that holds the pair keeps its periods and is asked (`core/vat/registration.ts`).
  {
    key: 'vat.method_without_registration',
    schema: { type: 'enum', values: ['refuse', 'accept'] },
    default: 'refuse',
    owningCapability: 'manage_vat_config',
    dialCapability: 'vat-file',
    humanOnly: true,
    area: { id: 'A05', label: { en: 'VAT', 'de-CH': 'MWST' } },
    label: { en: 'VAT method without a registration', 'de-CH': 'MWST-Methode ohne MWST-Pflicht' },
    description: {
      en: 'refuse (default): a method cannot be saved together with «not registered», and a book that already holds both asks which one is right. Its periods stay until you answer. accept: both can be saved, nothing asks, and the book lists return periods with due dates although the company is not registered.',
      'de-CH': 'refuse (Standard): Eine Methode lässt sich nicht zusammen mit «nicht MWST-pflichtig» speichern, und ein Buch, das schon beides enthält, fragt, was stimmt. Seine Perioden bleiben, bis du antwortest. accept: Beides lässt sich speichern, nichts fragt nach, und das Buch zeigt Abrechnungsperioden mit Fristen, obwohl das Unternehmen nicht MWST-pflichtig ist.',
    },
  },
  // The MWST deadline on the Übersicht (23.12.2026). It can hide a statutory date: a person sets it.
  {
    key: 'vat.due_from',
    schema: { type: 'string', maxLength: 10 },
    default: '',
    owningCapability: 'manage_vat_config',
    dialCapability: 'vat-file',
    humanOnly: true,
    area: { id: 'A05', label: { en: 'VAT', 'de-CH': 'MWST' } },
    label: { en: 'VAT periods due in TILL from', 'de-CH': 'MWST-Perioden in TILL fällig ab' },
    description: {
      en: 'Empty (default): from the first period of the books. A day YYYY-MM-DD: from the period that day falls in. Earlier periods are not shown under «VAT due» and no rule opens their VAT checklist, for example because the company was not registered yet or filed elsewhere.',
      'de-CH': 'Leer (Standard): ab der ersten Periode der Bücher. Ein Tag JJJJ-MM-TT: ab der Periode, in die er fällt. Frühere stehen nicht unter «MWST fällig», und keine Regel öffnet ihre MWST-Checkliste, zum Beispiel weil die Firma noch nicht MWST-pflichtig war oder anderswo abgerechnet hat.',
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
  // --- Q00, the payroll switch (D282 point 2, li-mode, 17.12.2026) -------------------------------------
  // D242 and Q00 named `payroll.mode=handoff`; the key did not exist. `handoff` (default) is every book's
  // behaviour today: the wage journal comes from a payroll program. `off` hides the payroll pages and changes
  // nothing booked; `inhouse` is where TILL's own payroll engine will live (D282), and until it is built it
  // behaves as `handoff`. A person switches it, never the agent.
  {
    key: 'payroll.mode',
    schema: { type: 'enum', values: ['off', 'handoff', 'inhouse'] },
    default: 'handoff',
    owningCapability: 'hr.manage',
    dialCapability: 'customize',
    humanOnly: true,
    area: { id: 'A34', label: { en: 'Payroll', 'de-CH': 'Lohn' } },
    label: { en: 'Payroll', 'de-CH': 'Lohn' },
    description: {
      en: 'handoff (default): a payroll program computes the wages, TILL books and pays them. off: the payroll pages are hidden; nothing booked changes. inhouse: TILL computes the payroll itself (being built; until then as handoff).',
      'de-CH': 'handoff (Standard): ein Lohnprogramm rechnet die Löhne, TILL bucht und zahlt sie. off: die Lohnseiten sind ausgeblendet; nichts Gebuchtes ändert sich. inhouse: TILL rechnet den Lohn selbst (im Bau; bis dahin wie handoff).',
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
  // A24 US-A24.15 (security audit 12.2026, drafts-payroll): who reads the agent's records (a Vorschlag's payload and
  // free texts, a traced call, the Vorschlag text search indexes). `by_right` (default): a personnel field is shown
  // only to whoever holds its right; `book_readers`: every read_books holder reads the whole record. Loosening is
  // owner-only (the access rank table) and needs every personnel right (`AGENT_RECORD_SCOPE_RULE`, settings.ts).
  {
    key: 'access.agent_record_scope',
    schema: { type: 'enum', values: ['by_right', 'book_readers'] },
    default: 'by_right',
    owningCapability: 'hr.payroll',
    dialCapability: 'customize',
    humanOnly: true,
    area: { id: 'A24', label: { en: 'Access', 'de-CH': 'Zugriff' } },
    label: { en: 'Who sees personnel data in the agent\'s proposals', 'de-CH': 'Wer Personaldaten in Vorschlägen des Agenten sieht' },
    description: {
      en: 'by_right (default): a salary, salary IBAN, AHV number or absence in a proposal or in the agent\'s session is shown only to someone who holds the right to read it; the others see that the proposal exists, and none of its texts. book_readers: everyone who reads the books sees the whole proposal; only an owner who holds every personnel right can choose it. Going back to by_right is open to whoever manages payroll.',
      'de-CH': 'by_right (Standard): Ein Lohn, eine Lohn-IBAN, eine AHV-Nummer oder eine Absenz in einem Vorschlag oder im Verlauf des Agenten sieht nur, wer das Recht hat, sie zu lesen; alle anderen sehen, dass es den Vorschlag gibt, und keinen seiner Texte. book_readers: Alle, die die Buchhaltung lesen, sehen den ganzen Vorschlag; wählen kann es nur eine Inhaberin oder ein Inhaber mit allen Personalrechten. Zurück auf by_right kann, wer den Lohn verwaltet.',
    },
  },
  // A24 US-A24.15 (D321, owner 22.12.2026; rebuilt after three critic FAILs on the route-by-route design): where an
  // automation rule may copy personnel data (a salary, salary IBAN, AHV number, an absence) and, with the Spesen
  // right of D320, an expense claim. `hr_actions` (default): only into an action that itself requires the right the
  // data needs, so no notification, task, mail or comment carries it for anyone (`personnel_sink_refused`). `never`:
  // a rule may not read such a field at all. Loosening (never to hr_actions) is owner-only (the access rank table)
  // and needs every personnel right (`PERSONNEL_FLOW_RULE`, settings.ts). Human-only.
  {
    key: 'automation.personnel_flow',
    schema: { type: 'enum', values: ['hr_actions', 'never'] },
    default: 'hr_actions',
    owningCapability: 'hr.payroll',
    dialCapability: 'customize',
    humanOnly: true,
    area: { id: 'A24', label: { en: 'Access', 'de-CH': 'Zugriff' } },
    label: { en: 'Personnel data in automations', 'de-CH': 'Personaldaten in Automationen' },
    description: {
      en: 'hr_actions (default): from an event that carries a salary, salary IBAN, AHV number, absence or expense claim, an automation rule may copy one thing: the id of the record (absence, claim, claim line, person), and only into an HR or Spesen action that uses it to select that record, for example to end the absence, to approve, return or reject the claim, or to set a fixed custom field value on it. The author of the rule needs the right to read the event. Nothing else is copied anywhere: no name, note, title, reason, date, amount or file name, not into an HR action and not into a notification, task, mail or comment, whoever wrote the rule and whoever receives it. A rule that tries fails and names the right. never: a rule may not read such an event field at all, in its condition or its action; it is refused when saved and when it fires. Only an owner goes back from never to hr_actions.',
      'de-CH': 'hr_actions (Standard): Aus einem Ereignis mit Lohn, Lohn-IBAN, AHV-Nummer, Absenz oder Spesenabrechnung darf eine Automationsregel genau eines kopieren: die Kennung des Eintrags (Absenz, Abrechnung, Spesenzeile, Person), und nur in eine Personal- oder Spesenaktion, die damit diesen Eintrag auswählt, zum Beispiel um die Absenz zu beenden, die Abrechnung zu genehmigen, zurückzugeben oder abzulehnen oder darauf einen festen Wert in ein eigenes Feld zu setzen. Wer die Regel schreibt, braucht das Recht, das Ereignis zu lesen. Sonst wird nichts kopiert: kein Name, keine Notiz, kein Titel, kein Grund, kein Datum, kein Betrag und kein Dateiname, weder in eine Personalaktion noch in eine Mitteilung, eine Aufgabe, ein E-Mail oder einen Kommentar, egal wer die Regel geschrieben hat und wer sie erhält. Eine Regel, die es versucht, schlägt fehl und nennt das Recht. never: Eine Regel darf ein solches Feld des Ereignisses gar nicht lesen, weder in der Bedingung noch in der Aktion; sie wird beim Speichern und beim Auslösen abgelehnt. Von never zurück auf hr_actions kann nur eine Inhaberin oder ein Inhaber.',
    },
  },
  // G01 §2e (S4 of ERP-ERRORS-2312): the same rule saved twice acts once (`automation/sameRule.ts`). HUMAN-ONLY and money
  // path: under `allow` two equal rules both act, and a rule may book or send.
  {
    key: 'automation.same_rule',
    schema: { type: 'enum', values: ['refuse', 'allow'] },
    default: 'refuse',
    owningCapability: 'manage_automations',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'G01', label: { en: 'Automations', 'de-CH': 'Automationen' } },
    label: { en: 'The same rule twice', 'de-CH': 'Dieselbe Regel zweimal' },
    description: {
      en: 'Two rules are the same when trigger, condition, action and inputs are the same, whatever their names. refuse (default): TILL does not save or switch on the second one, and two that are already in the book act once per occasion (day, week or month for a schedule). allow: both act, so an invoice can go out twice. Only a person can change this.',
      'de-CH': 'Zwei Regeln sind dieselbe, wenn Auslöser, Bedingung, Aktion und Eingaben gleich sind, egal wie sie heissen. refuse (Standard): TILL speichert die zweite nicht und schaltet sie nicht ein, und zwei, die schon im Buch stehen, handeln pro Anlass einmal (beim Zeitplan pro Tag, Woche oder Monat). allow: Beide handeln, eine Rechnung kann also zweimal rausgehen. Nur eine Person kann das ändern.',
    },
  },
  // G01 US-G01.7: a rule whose runs fail is an item in Pendenzen (`automation/stopped.ts`). It only shows; the rule list says it either way.
  {
    key: 'automation.failure_notice',
    schema: { type: 'boolean' },
    default: true,
    owningCapability: 'manage_automations',
    dialCapability: 'customize',
    area: { id: 'G01', label: { en: 'Automations', 'de-CH': 'Automationen' } },
    label: { en: 'Tell me when a rule stops', 'de-CH': 'Melden, wenn eine Regel stehen bleibt' },
    description: {
      en: 'On (default): a rule that is switched on and whose last run failed, or hangs, stands in the to-do list until it works again, is changed or is switched off. Everyone who may see the automations sees it. Off: only the list of automations says so.',
      'de-CH': 'Ein (Standard): Eine eingeschaltete Regel, deren letzte Ausführung fehlgeschlagen ist oder hängt, steht in den Pendenzen, bis sie wieder läuft, geändert oder ausgeschaltet wird. Das sehen alle, die die Automationen sehen dürfen. Aus: Nur die Liste der Automationen sagt es.',
    },
  },
  // G01 (benchmark 26.12.2026, D7): a place of a rule's template that the event does not carry. `send` (default) is what
  // a rule did before the setting: the place is sent as nothing and the run names it. `fail`: the run sends nothing.
  {
    key: 'automation.empty_placeholder',
    schema: { type: 'enum', values: ['send', 'fail'] },
    default: 'send',
    // It decides whether a rule's action runs, and that action may post. A person sets it, as `automation.same_rule`.
    moneyPath: true,
    owningCapability: 'manage_automations',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'G01', label: { en: 'Automations', 'de-CH': 'Automationen' } },
    label: { en: 'When a placeholder of a rule stays empty', 'de-CH': 'Wenn ein Platzhalter einer Regel leer bleibt' },
    description: {
      en: 'A rule can put values of its trigger into its action, for example the invoice number into a text. Send (default): when the trigger does not carry such a value, the action runs without it, and the run names the empty placeholder. Fail: the action does not run, and the run says which placeholder was empty.',
      'de-CH': 'Eine Regel kann Werte ihres Auslösers in ihre Aktion einsetzen, zum Beispiel die Rechnungsnummer in einen Text. Senden (Standard): Fehlt dem Auslöser ein solcher Wert, läuft die Aktion ohne ihn, und die Ausführung nennt den leeren Platzhalter. Abbrechen: Die Aktion läuft nicht, und die Ausführung sagt, welcher Platzhalter leer war.',
    },
  },
  // G01 US-G01.6, the picked form «Fields in the panel» (25.12.2026): the hour the form of a new rule on a schedule
  // starts with. It fills a field a person can change; a rule that exists and a caller that names an hour keep theirs.
  {
    key: 'automation.new_rule_time',
    schema: { type: 'string', maxLength: 5 },
    default: '07:00',
    owningCapability: 'manage_automations',
    dialCapability: 'customize',
    area: { id: 'G01', label: { en: 'Automations', 'de-CH': 'Automationen' } },
    label: { en: 'Hour a new rule starts with', 'de-CH': 'Uhrzeit, mit der eine neue Regel beginnt' },
    description: {
      en: 'The hour the form of a new rule on a schedule shows first, on the clock of the book (07:00 by default). You can change it on each rule. Rules that exist keep their hour.',
      'de-CH': 'Die Uhrzeit, die das Formular einer neuen Regel nach Zeitplan zuerst zeigt, nach der Uhr des Buches (Standard 07:00). Du kannst sie bei jeder Regel ändern. Bestehende Regeln behalten ihre Uhrzeit.',
    },
  },
  // D321 (critic v2-r3 F1): whose rights an edited rule runs with. Off (default): an edit of the trigger, condition,
  // action or template makes the editor the rule's author. On: the first author stays, as before D321, so whoever
  // may edit rules acts with that author's rights. Turning it on is a loosening and owner-only (the access rank
  // table, `EDIT_KEEPS_AUTHOR_RULE`); turning it off is open to `manage_automations`. Human-only.
  {
    key: 'automation.edit_keeps_author',
    schema: { type: 'boolean' },
    default: false,
    owningCapability: 'manage_automations',
    dialCapability: 'customize',
    humanOnly: true,
    area: { id: 'A24', label: { en: 'Access', 'de-CH': 'Zugriff' } },
    label: { en: 'An edited automation keeps its first author', 'de-CH': 'Geänderte Automation behält ihre erste Autorin' },
    description: {
      en: 'Off (default): whoever changes what a rule does (its trigger, condition, action or template) becomes its author, and the rule runs with that person\'s rights from then on. A rule the agent rewrites waits for a person to enable it. On: the rule keeps running with the rights of whoever first wrote it, whoever edits it. Only an owner turns this on.',
      'de-CH': 'Aus (Standard): Wer ändert, was eine Regel tut (Auslöser, Bedingung, Aktion oder Vorlage), wird ihre Autorin oder ihr Autor, und die Regel läuft ab dann mit den Rechten dieser Person. Eine Regel, die der Agent umschreibt, wartet, bis eine Person sie einschaltet. Ein: Die Regel läuft weiter mit den Rechten der Person, die sie zuerst geschrieben hat, egal wer sie ändert. Einschalten kann das nur eine Inhaberin oder ein Inhaber.',
    },
  },
  // Security audit 12.2026 (files-relink): a payroll or personnel file reads back only under its personnel right, and
  // that right follows the record the file is linked to. `refuse` (default): such a file never moves to a record of
  // another kind. `holder_only`: a caller who may read it (passes the personnel gate) may move it.
  {
    key: 'files.personnel_relink',
    schema: { type: 'enum', values: ['refuse', 'holder_only'] },
    default: 'refuse',
    // hr.payroll, not hr.manage: holder_only also loosens the net-pay, advance and payslip files (critic r1 F4).
    owningCapability: 'hr.payroll',
    dialCapability: 'customize',
    area: { id: 'A34', label: { en: 'Payroll', 'de-CH': 'Lohn' } },
    label: { en: 'Moving or copying a personnel file elsewhere', 'de-CH': 'Personaldatei an eine andere Stelle hängen' },
    description: {
      en: 'refuse (default): a net-pay file, advance, payslip, payroll hand-off or wage file stays where it is and is not copied elsewhere, so only the personnel right reads it. holder_only: someone who may read the file may move or copy it elsewhere, where the rules of that place then decide who reads it.',
      'de-CH': 'refuse (Standard): Eine Nettolohn-Datei, ein Vorschuss, eine Lohnabrechnung, eine Lohnübergabe oder eine Lohndatei bleibt, wo sie ist, und wird nicht an eine andere Stelle kopiert, damit nur das Personalrecht sie liest. holder_only: Wer die Datei lesen darf, darf sie an eine andere Stelle hängen oder kopieren; dann entscheiden deren Regeln, wer sie liest.',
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
  // D296 (A24 US-A24.9, US-A24.11, US-A24.21): whether wage detail reaches the general ledger. `per_person` (default,
  // today): the provider's lines as delivered, the named advance, the D81 bank fan-out. `summary`: one line per
  // account (and cost centre) with a fixed marker, the neutral advance text, and the payments TILL created back as one line
  // (a batch from the payroll program's own payment file still fans out per D81: code critic 19.12.2026 F3).
  {
    key: 'payroll.gl_detail',
    schema: { type: 'enum', values: ['per_person', 'summary'] },
    default: 'per_person',
    owningCapability: 'hr.payroll',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'A34', label: { en: 'Payroll', 'de-CH': 'Lohn' } },
    label: { en: 'Wage detail in the general ledger', 'de-CH': 'Lohndetails im Hauptbuch' },
    description: {
      en: 'per_person (default): the wage journal posts the provider\'s lines as delivered, an advance names its person and a salary payment comes back from the bank one line per person. summary: one line per account and month with a fixed text such as "Lohn 12/2026", an advance reads "Lohnvorschuss", and a salary payment TILL created (a net-pay run or an advance) comes back from the bank as one line. A batch paid from the payroll program\'s own payment file still comes back one line per person, with names and IBANs. In what TILL books, names, AHV numbers, IBANs and reasons stay in the payroll records.',
      'de-CH': 'per_person (Standard): das Lohnjournal bucht die Zeilen des Anbieters wie geliefert, ein Vorschuss nennt die Person, und eine Lohnzahlung kommt von der Bank als eine Zeile pro Person zurück. summary: eine Zeile pro Konto und Monat mit einem festen Text wie «Lohn 12/2026», ein Vorschuss heisst «Lohnvorschuss», und eine Lohnzahlung, die TILL erstellt hat (ein Nettolohnlauf oder ein Vorschuss), kommt von der Bank als eine Zeile zurück. Eine Sammelzahlung aus der eigenen Zahlungsdatei des Lohnprogramms kommt weiterhin als eine Zeile pro Person zurück, mit Namen und IBAN. In dem, was TILL bucht, bleiben Namen, AHV-Nummern, IBAN und Begründungen in den Lohnunterlagen.',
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
      en: 'The day of the month the payment file is dated (default 25, the month end when shorter); a closed day moves as the pay day roll says.',
      'de-CH': 'Der Tag im Monat, auf den die Zahlungsdatei lautet (Standard 25, im kürzeren Monat das Monatsende); ein bankfreier Tag rückt, wie es die Einstellung zum Zahltag sagt.',
    },
  },
  // D282 point 3 (li-run-schedule, 17.12.2026): a pay day on a weekend or bank holiday rolled forward, so a pay
  // day 31 of January 2027 paid on 01.02.2027, in the next month and, in December, the next year. `previous`
  // (default) pays on the bank day before (OR 323 Abs. 1); `next` keeps the old roll and warns when it leaves the
  // month (`pay_day_next_month`).
  {
    key: 'payroll.pay_day_roll',
    schema: { type: 'enum', values: ['previous', 'next'] },
    default: 'previous',
    owningCapability: 'post',
    dialCapability: 'pay',
    humanOnly: true,
    area: { id: 'Q02', label: { en: 'Net wages', 'de-CH': 'Nettolöhne' } },
    label: { en: 'Pay day on a closed day', 'de-CH': 'Zahltag an einem bankfreien Tag' },
    description: {
      en: 'previous (default): a pay day on a weekend or bank holiday moves to the bank day before, so the salary stays in its month. next: it moves to the bank day after, which may be in the next month; the run then warns.',
      'de-CH': 'previous (Standard): ein Zahltag am Wochenende oder an einem Bankfeiertag rückt auf den Bankwerktag davor, der Lohn bleibt im Monat. next: er rückt auf den Bankwerktag danach, der im nächsten Monat liegen kann; der Lauf warnt dann.',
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
  // D282 point 3 (li-net-zero, 17.12.2026): a net-pay line of 0 refused the whole list, so unpaid leave, a daily
  // allowance or an advance stopped the pay day for everyone. `skip` (default) leaves such a line out of the
  // file and names it; `refuse` is the behaviour before. A line below 0 is never transferred: `refuse` (default,
  // today) stops the run and names the line, `skip` leaves it out and names it, and the amount stays on the
  // clearing account for the payroll program's next run to offset.
  {
    key: 'payroll.zero_net',
    schema: { type: 'enum', values: ['skip', 'refuse'] },
    default: 'skip',
    owningCapability: 'post',
    dialCapability: 'pay',
    humanOnly: true,
    area: { id: 'Q02', label: { en: 'Net wages', 'de-CH': 'Nettolöhne' } },
    label: { en: 'Net-pay line of zero', 'de-CH': 'Nettolohnzeile mit null' },
    description: {
      en: 'skip (default): a person with a net of 0 gets no transfer and the run names them. refuse: such a line stops the whole run.',
      'de-CH': 'skip (Standard): eine Person mit Netto 0 bekommt keine Überweisung, der Lauf nennt sie. refuse: eine solche Zeile stoppt den ganzen Lauf.',
    },
  },
  {
    key: 'payroll.negative_net',
    schema: { type: 'enum', values: ['refuse', 'skip', 'carry_forward'] },
    default: 'refuse',
    owningCapability: 'post',
    dialCapability: 'pay',
    humanOnly: true,
    area: { id: 'Q02', label: { en: 'Net wages', 'de-CH': 'Nettolöhne' } },
    label: { en: 'Negative net-pay line', 'de-CH': 'Negative Nettolohnzeile' },
    description: {
      en: 'A negative net is never transferred. refuse (default): the run stops and names the line. skip: the line is left out and named; the amount stays on the net-pay clearing account for the next run of the payroll program to offset. carry_forward: the line is left out and becomes a claim on the person, carried in the entry of the run itself (debit the advance account, credit the clearing account) and settled with payroll_claim_settle.',
      'de-CH': 'Ein negatives Netto wird nie überwiesen. refuse (Standard): der Lauf stoppt und nennt die Zeile. skip: die Zeile bleibt draussen und wird genannt; der Betrag bleibt auf dem Durchlaufkonto, bis das Lohnprogramm ihn im nächsten Lauf verrechnet. carry_forward: die Zeile bleibt draussen und wird eine Forderung gegen die Person, in der Buchung des Laufs selbst (Soll Vorschusskonto, Haben Durchlaufkonto), beglichen mit payroll_claim_settle.',
    },
  },
  // D282 point 3 (li-netpay-per-run, 17.12.2026): a second run in a paid month (bonus, exit, correction) was
  // refused, or under `supplementary` paid only people the month had not paid. `month` (default, today): one
  // month is paid once. `run`: every run pays its own list, also people a standing run of the month paid.
  {
    key: 'payroll.net_pay_once_per',
    schema: { type: 'enum', values: ['month', 'run'] },
    default: 'month',
    owningCapability: 'post',
    dialCapability: 'pay',
    humanOnly: true,
    area: { id: 'Q02', label: { en: 'Net wages', 'de-CH': 'Nettolöhne' } },
    label: { en: 'Pay a person once per', 'de-CH': 'Eine Person einmal zahlen pro' },
    description: {
      en: 'month (default): a month is paid once; a second run pays only people no run of the month paid. run: each run pays its whole list, also people already paid that month (bonus, exit, correction); the run names the month\'s other runs.',
      'de-CH': 'month (Standard): ein Monat wird einmal bezahlt; ein zweiter Lauf zahlt nur Personen, die noch kein Lauf des Monats bezahlt hat. run: jeder Lauf zahlt seine ganze Liste, auch an Personen, die im Monat schon Lohn bekamen (Bonus, Austritt, Korrektur); der Lauf nennt die anderen Läufe des Monats.',
    },
  },
  // US-Q02.21 (lohn-8): the bank sends one wage back. `on` (default): exactly this transfer goes out again.
  {
    key: 'payroll.net_pay_resend',
    schema: { type: 'enum', values: ['on', 'off'] },
    default: 'on',
    owningCapability: 'pay',
    dialCapability: 'pay',
    moneyPath: true,
    humanOnly: true,
    area: { id: 'Q02', label: { en: 'Net wages', 'de-CH': 'Nettolöhne' } },
    label: { en: 'Pay a returned wage again', 'de-CH': 'Zurückgewiesenen Lohn erneut zahlen' },
    description: {
      en: 'on (default): a wage transfer the bank sent back is paid again by itself, once the entry with the returned money is named; the month stays paid for everybody else. off: only reversing the whole run lets the month be paid again.',
      'de-CH': 'on (Standard): Eine Lohnzahlung, die die Bank zurückgeschickt hat, wird einzeln erneut bezahlt, sobald die Buchung mit dem zurückgekommenen Geld genannt ist; für alle anderen bleibt der Monat bezahlt. off: Nur das Stornieren des ganzen Laufs macht den Monat wieder zahlbar.',
    },
  },
  // D281 (loh-run-release, F6, 17.12.2026): the net-pay run booked and wrote its pain.001 in one step, with less
  // control than a supplier run. `off` (default, today): one step. `on`: the run waits, and its posting and file
  // are made only when another person releases it (`payroll_net_pay_release`). The size profiles Team, Mehrere
  // Firmen and Grossbetrieb switch it on (`../access/sizeProfiles.ts`).
  {
    key: 'payroll.run_release_by_other',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'pay',
    dialCapability: 'pay',
    moneyPath: true,
    humanOnly: true,
    area: { id: 'Q02', label: { en: 'Net wages', 'de-CH': 'Nettolöhne' } },
    label: { en: 'Net-pay run released by another person', 'de-CH': 'Lohnlauf durch eine andere Person freigeben' },
    description: {
      en: 'off (default): whoever may pay makes the run, its posting and its payment file in one step. on: the run waits until another person releases it; only then are the posting and the payment file made.',
      'de-CH': 'off (Standard): Wer zahlen darf, macht den Lauf, seine Buchung und seine Zahlungsdatei in einem Schritt. on: der Lauf wartet, bis eine andere Person ihn freigibt; erst dann entstehen Buchung und Zahlungsdatei.',
    },
  },
  // D281 (the second finding: a payer could weaken the four-eyes rule). Today's default stands: whoever owns
  // `pay` changes payroll.run_release_by_other. manage_members: only a holder of manage_members may change it.
  {
    key: 'payroll.run_release_lock',
    schema: { type: 'enum', values: ['pay', 'manage_members'] },
    default: 'pay',
    owningCapability: 'manage_members',
    dialCapability: 'customize',
    moneyPath: true,
    humanOnly: true,
    area: { id: 'Q02', label: { en: 'Net wages', 'de-CH': 'Nettolöhne' } },
    label: { en: 'Who changes the second-person release of net-pay runs', 'de-CH': 'Wer die Freigabe durch eine zweite Person ändert' },
    description: {
      en: 'pay (default): whoever may pay switches the second-person release on or off. manage_members: only a person who manages the members may change it, so a payer cannot switch the rule off.',
      'de-CH': 'pay (Standard): Wer zahlen darf, schaltet die Freigabe durch eine zweite Person ein oder aus. manage_members: nur wer die Mitglieder verwaltet, darf sie ändern, damit eine zahlende Person die Regel nicht ausschalten kann.',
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
  // Lohn US-Q02.9 (D282 point 14, slice L1c, ruling R-L21, r7 critic M2; R-L94): a list that settles nobody's wage but
  // has a negative net under carry_forward. refuse (default, today): nothing_to_pay, with the info claim_not_recorded. post: a
  // claim-only run records the claims (one entry of the two claim lines). Human-only: it posts.
  {
    key: 'payroll.claim_only_list',
    schema: { type: 'enum', values: ['refuse', 'post'] },
    default: 'refuse',
    owningCapability: 'post',
    dialCapability: 'pay',
    humanOnly: true,
    area: { id: 'Q02', label: { en: 'Net wages', 'de-CH': 'Nettolöhne' } },
    label: { en: 'Net-pay list with nothing to wire', 'de-CH': 'Nettolohnliste ohne Überweisung' },
    description: {
      en: 'A list whose lines are all zero or negative (a wage kept in full for an advance or a claim is booked as a run of its own). refuse (default): nothing is booked and the negative nets are named. post: a claim-only run books the negative nets as claims (debit the advance account, credit the clearing account).',
      'de-CH': 'Eine Liste, deren Zeilen alle null oder negativ sind (ein Lohn, der ganz mit einem Vorschuss oder einer Forderung verrechnet wird, wird als eigener Lauf gebucht). refuse (Standard): nichts wird gebucht, die negativen Nettolöhne werden genannt. post: ein Lauf nur für Forderungen bucht sie als Forderungen (Soll Vorschusskonto, Haben Durchlaufkonto).',
    },
  },
  // Lohn L4 (Q02 US-Q02.13, D282 point 10): the cap on every deduction a run takes from a wage. none is today.
  {
    key: 'payroll.offset_cap',
    schema: { type: 'enum', values: ['none', 'existenzminimum'] },
    default: 'none',
    owningCapability: 'post',
    dialCapability: 'pay',
    humanOnly: true,
    area: { id: 'Q02', label: { en: 'Net wages', 'de-CH': 'Nettolöhne' } },
    label: { en: 'Limit when deducting from the net wage', 'de-CH': 'Grenze beim Verrechnen mit dem Nettolohn' },
    description: {
      en: 'How far a net-pay run deducts an open advance or claim from the net wage. none (default): up to the whole net. existenzminimum: only what is above the Existenzminimum in the person\'s payout profile (OR 323b); without that figure nothing is deducted and the run names the person.',
      'de-CH': 'Wie weit ein Lohnlauf einen offenen Vorschuss oder eine Forderung vom Nettolohn abzieht. none (Standard): bis zum ganzen Nettolohn. existenzminimum: nur den Teil über dem Existenzminimum im Auszahlungsprofil der Person (OR 323b); fehlt der Betrag, wird nichts abgezogen und der Lauf nennt die Person.',
    },
  },
  // Lohn L4 (Q02 US-Q02.13, R-L03): whether a run deducts an open claim. none is today.
  {
    key: 'payroll.claim_offset',
    schema: { type: 'enum', values: ['none', 'by_run'] },
    default: 'none',
    owningCapability: 'post',
    dialCapability: 'pay',
    humanOnly: true,
    area: { id: 'Q02', label: { en: 'Net wages', 'de-CH': 'Nettolöhne' } },
    label: { en: 'Deduct open wage claims in the net-pay run', 'de-CH': 'Offene Lohnforderungen im Lohnlauf abziehen' },
    description: {
      en: 'none (default): no run deducts a claim on a person; you settle it by hand. by_run: the next net-pay run deducts open claims from the net, oldest first, within the limit. Leave it on none when your payroll provider deducts them, or the person pays twice.',
      'de-CH': 'none (Standard): kein Lauf zieht eine Forderung gegen eine Person ab, du begleichst sie von Hand. by_run: der nächste Lohnlauf zieht offene Forderungen vom Nettolohn ab, die älteste zuerst, innerhalb der Grenze. Zieht dein Lohnprogramm sie schon ab, lass es auf none, sonst zahlt die Person doppelt.',
    },
  },
  // Lohn L4 (Q02 US-Q02.13, R-L18): what happens with the amount owed back to a person. hold is today.
  {
    key: 'payroll.claim_overpaid',
    schema: { type: 'enum', values: ['hold', 'pay_with_next_run'] },
    default: 'hold',
    owningCapability: 'post',
    dialCapability: 'pay',
    humanOnly: true,
    area: { id: 'Q02', label: { en: 'Net wages', 'de-CH': 'Nettolöhne' } },
    label: { en: 'Overpaid wage claim', 'de-CH': 'Zu viel bezahlte Lohnforderung' },
    description: {
      en: 'A person paid back more than the claim. hold (default): the list names the amount and you pay it out by hand. pay_with_next_run: the person\'s next net-pay run adds it to the transfer.',
      'de-CH': 'Eine Person hat mehr zurückbezahlt als die Forderung. hold (Standard): die Liste nennt den Betrag, du zahlst ihn von Hand aus. pay_with_next_run: der nächste Lohnlauf der Person zahlt ihn mit der Überweisung aus.',
    },
  },
  // Lohn L4 (Q02 US-Q02.13, R-L29, R-L32): one claim against another of the same person. off is today.
  {
    key: 'payroll.claim_set_off',
    schema: { type: 'enum', values: ['off', 'same_person'] },
    default: 'off',
    owningCapability: 'post',
    dialCapability: 'pay',
    humanOnly: true,
    area: { id: 'Q02', label: { en: 'Net wages', 'de-CH': 'Nettolöhne' } },
    label: { en: 'Set off two wage claims of one person', 'de-CH': 'Zwei Lohnforderungen einer Person verrechnen' },
    description: {
      en: 'off (default): each claim stands alone. same_person: money a person paid beyond one claim can settle another open claim of the same person, recorded by a person with the day they told them (OR 120, 124). Wage that was withheld is never set off, it is paid out.',
      'de-CH': 'off (Standard): jede Forderung steht für sich. same_person: was eine Person auf eine Forderung zu viel bezahlt hat, kann eine andere offene Forderung derselben Person begleichen, erfasst von einer Person mit dem Tag der Mitteilung (OR 120, 124). Zurückbehaltener Lohn wird nie verrechnet, sondern ausbezahlt.',
    },
  },
  // Lohn L4 (Q02 US-Q02.15, R-L72): a limit on salary advances. 0 is today.
  {
    key: 'payroll.advance_limit_pct',
    schema: { type: 'integer', min: 0, max: 100, unit: 'percent' },
    default: 0,
    owningCapability: 'post',
    dialCapability: 'pay',
    humanOnly: true,
    area: { id: 'Q02', label: { en: 'Net wages', 'de-CH': 'Nettolöhne' } },
    label: { en: 'Highest salary advance in percent', 'de-CH': 'Höchster Lohnvorschuss in Prozent' },
    description: {
      en: 'How much a person may have in open advances, in percent of the net of their last net-pay run. 0 (default): no limit. A person can approve a higher advance with a reason.',
      'de-CH': 'Wie viel eine Person an offenen Vorschüssen haben darf, in Prozent des Nettolohns aus ihrem letzten Lohnlauf. 0 (Standard): keine Grenze. Einen höheren Vorschuss kann ein Mensch mit einer Begründung freigeben.',
    },
  },
  // Lohn US-Q02.9 (D282 point 10, slice L1c, R-L19): where a person writes the open remainder of a net-pay claim off.
  // Read only by payroll_claim_settle kind written_off; changes nothing else.
  {
    key: 'payroll.claim_writeoff_account',
    schema: { type: 'string', maxLength: 16 },
    default: '5800',
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'Q02', label: { en: 'Net wages', 'de-CH': 'Nettolöhne' } },
    label: { en: 'Account for written-off wage claims', 'de-CH': 'Konto für abgeschriebene Lohnforderungen' },
    description: {
      en: 'The expense a written-off claim on a person is booked to. Default 5800 Übrige Personalkosten.',
      'de-CH': 'Der Aufwand, auf den eine abgeschriebene Forderung gegen eine Person gebucht wird. Standard 5800 Übrige Personalkosten.',
    },
  },
  // Lohn US-Q02.11 (D282, slice L1): the rounding of the in-house compute (Swissdec 6.0.1 §5.1.1). Read only by
  // the in-house engine (`src/core/payroll/inhouse/`), never by a hand-off path, so it changes no hand-off output.
  {
    key: 'payroll.rounding',
    schema: { type: 'enum', values: ['five_rappen', 'one_rappen'] },
    default: 'five_rappen',
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'Q02', label: { en: 'Net wages', 'de-CH': 'Nettolöhne' } },
    label: { en: 'Rounding of computed payroll lines', 'de-CH': 'Rundung berechneter Lohnzeilen' },
    description: {
      en: 'Only for payroll computed in TILL. five_rappen (default): every computed line is rounded once to 5 Rappen, commercially (Swissdec 6.0.1 §5.1.1). one_rappen: to the Rappen, same order.',
      'de-CH': 'Nur für den in TILL gerechneten Lohn. five_rappen (Standard): jede berechnete Zeile wird einmal kaufmännisch auf 5 Rappen gerundet (Swissdec 6.0.1 §5.1.1). one_rappen: auf den Rappen, gleiche Reihenfolge.',
    },
  },
  {
    key: 'payroll.rounding_account',
    schema: { type: 'string', maxLength: 16 },
    default: '5700',
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'Q02', label: { en: 'Net wages', 'de-CH': 'Nettolöhne' } },
    label: { en: 'Account for payroll rounding', 'de-CH': 'Konto für Lohnrundung' },
    description: {
      en: 'Only for payroll computed in TILL: where the difference between the insurer invoice and the rounded contribution lines is booked. Default 5700.',
      'de-CH': 'Nur für den in TILL gerechneten Lohn: wohin die Differenz zwischen der Rechnung der Kasse und den gerundeten Beitragszeilen gebucht wird. Standard 5700.',
    },
  },
  // Lohn L7 (US-Q01.14): where a run computed in TILL books what the company pays on top of the wages.
  {
    key: 'payroll.ahv_cost_account',
    schema: { type: 'string', maxLength: 16 },
    default: '5700',
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'Q01', label: { en: 'Payroll', 'de-CH': 'Lohn' } },
    label: { en: 'Cost account: AHV, IV, EO and ALV', 'de-CH': 'Aufwandkonto: AHV, IV, EO und ALV' },
    description: {
      en: 'Only for payroll computed in TILL: the account the company\'s share of AHV, IV, EO and ALV is booked on. Default 5700.',
      'de-CH': 'Nur für den in TILL gerechneten Lohn: das Konto, auf das der Anteil der Firma an AHV, IV, EO und ALV gebucht wird. Standard 5700.',
    },
  },
  {
    key: 'payroll.fak_cost_account',
    schema: { type: 'string', maxLength: 16 },
    default: '5710',
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'Q01', label: { en: 'Payroll', 'de-CH': 'Lohn' } },
    label: { en: 'Cost account: family allowances (FAK)', 'de-CH': 'Aufwandkonto: Familienzulagen (FAK)' },
    description: {
      en: 'Only for payroll computed in TILL: the account the company\'s share of family allowances (FAK) is booked on. Default 5710.',
      'de-CH': 'Nur für den in TILL gerechneten Lohn: das Konto, auf das der Anteil der Firma an Familienzulagen (FAK) gebucht wird. Standard 5710.',
    },
  },
  {
    key: 'payroll.bvg_cost_account',
    schema: { type: 'string', maxLength: 16 },
    default: '5720',
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'Q01', label: { en: 'Payroll', 'de-CH': 'Lohn' } },
    label: { en: 'Cost account: the pension fund (BVG)', 'de-CH': 'Aufwandkonto: der Pensionskasse (BVG)' },
    description: {
      en: 'Only for payroll computed in TILL: the account the company\'s share of the pension fund (BVG) is booked on. Default 5720.',
      'de-CH': 'Nur für den in TILL gerechneten Lohn: das Konto, auf das der Anteil der Firma an der Pensionskasse (BVG) gebucht wird. Standard 5720.',
    },
  },
  {
    key: 'payroll.uvg_cost_account',
    schema: { type: 'string', maxLength: 16 },
    default: '5730',
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'Q01', label: { en: 'Payroll', 'de-CH': 'Lohn' } },
    label: { en: 'Cost account: accident insurance (UVG, UVGZ)', 'de-CH': 'Aufwandkonto: der Unfallversicherung (UVG, UVGZ)' },
    description: {
      en: 'Only for payroll computed in TILL: the account the company\'s share of accident insurance (UVG, UVGZ) is booked on. Default 5730.',
      'de-CH': 'Nur für den in TILL gerechneten Lohn: das Konto, auf das der Anteil der Firma an der Unfallversicherung (UVG, UVGZ) gebucht wird. Standard 5730.',
    },
  },
  {
    key: 'payroll.ktg_cost_account',
    schema: { type: 'string', maxLength: 16 },
    default: '5740',
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'Q01', label: { en: 'Payroll', 'de-CH': 'Lohn' } },
    label: { en: 'Cost account: sick pay insurance (KTG)', 'de-CH': 'Aufwandkonto: der Krankentaggeldversicherung (KTG)' },
    description: {
      en: 'Only for payroll computed in TILL: the account the company\'s share of sick pay insurance (KTG) is booked on. Default 5740.',
      'de-CH': 'Nur für den in TILL gerechneten Lohn: das Konto, auf das der Anteil der Firma an der Krankentaggeldversicherung (KTG) gebucht wird. Standard 5740.',
    },
  },
  {
    key: 'payroll.in_kind_counter_account',
    schema: { type: 'string', maxLength: 16 },
    default: '',
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'Q01', label: { en: 'Payroll', 'de-CH': 'Lohn' } },
    label: { en: 'Counter account of wages in kind', 'de-CH': 'Gegenkonto für Naturallohn' },
    description: {
      en: 'Only for payroll computed in TILL. Empty (default): a wage in kind (a private share of a car, meals) is not booked, because its cost stands where it was bought. With an account number it is booked as wage cost against that account.',
      'de-CH': 'Nur für den in TILL gerechneten Lohn. Leer (Standard): Naturallohn (Privatanteil Fahrzeug, Verpflegung) wird nicht gebucht, denn die Kosten stehen schon dort, wo sie angefallen sind. Mit einer Kontonummer wird er als Lohnaufwand gegen dieses Konto gebucht.',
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
  // Lohn L2 (D282 point 11 item 2, R-L10): whether a backup or a copy carries the workspace's shadow payroll file as a
  // named second file. No book has a shadow file before L2, so every backup and copy is today's. `never` narrows, so any
  // person with `manage_settings` sets it; back to `with_payroll_right` widens and needs `hr.payroll` and `hr.sensitive`
  // (the rule in `./settings.ts`, r6 LOW m). It decides where salary data travels, so it is declared money path.
  {
    key: 'payroll.shadow_in_backup',
    schema: { type: 'enum', values: ['with_payroll_right', 'never'] },
    default: 'with_payroll_right',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    moneyPath: true,
    humanOnly: true,
    area: { id: 'Q00', label: { en: 'Payroll', 'de-CH': 'Lohn' } },
    label: { en: 'Payroll test data in backups and copies', 'de-CH': 'Lohn-Testdaten in Sicherungen und Kopien' },
    description: {
      en: 'with_payroll_right (default): a backup or copy made by a person with hr.payroll and hr.sensitive carries the payroll tried out in TILL as a second file. never: it is always left out.',
      'de-CH': 'with_payroll_right (Standard): eine Sicherung oder Kopie, die eine Person mit hr.payroll und hr.sensitive macht, nimmt den in TILL erprobten Lohn als zweite Datei mit. never: er bleibt immer draussen.',
    },
  },
  // Lohn L2 (Q04 US-Q04.25): own wage types besides the seed. Read only by the in-house engine (`payroll/inhouse/`).
  {
    key: 'payroll.custom_wagetypes',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'hr.payroll',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'Q04', label: { en: 'Payroll in TILL', 'de-CH': 'Lohn in TILL' } },
    label: { en: 'Own wage types', 'de-CH': 'Eigene Lohnarten' },
    description: {
      en: 'Only for payroll computed in TILL. off (default): the shipped wage types only, each editable. on: a person adds wage types of their own.',
      'de-CH': 'Nur für den in TILL gerechneten Lohn. off (Standard): nur die mitgelieferten Lohnarten, jede bearbeitbar. on: du legst eigene Lohnarten an.',
    },
  },
  // Lohn L2 (Q03 US-Q03.4): flat expense allowances as a wage type (Lohnausweis Ziffer 13.2). Read only by the in-house engine.
  {
    key: 'payroll.flat_allowances',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'hr.payroll',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'Q04', label: { en: 'Payroll in TILL', 'de-CH': 'Lohn in TILL' } },
    label: { en: 'Flat expense allowances', 'de-CH': 'Pauschalspesen' },
    description: {
      en: 'Only for payroll computed in TILL. off (default): no flat allowance wage type is offered. on: flat allowances are a wage type, shown on the Lohnausweis under Ziffer 13.2.',
      'de-CH': 'Nur für den in TILL gerechneten Lohn. off (Standard): keine Lohnart für Pauschalspesen. on: Pauschalspesen sind eine Lohnart und stehen im Lohnausweis unter Ziffer 13.2.',
    },
  },
  // Lohn L3 (Q04 US-Q04.32, r3 R6): which wage ends the time for a waiver in the year of the reference age. The text of AHVV
  // Art. 6quater Abs. 2 leaves it open, so it is a setting. Read only by the in-house engine (`payroll/inhouse/`).
  {
    key: 'payroll.freibetrag_waiver_deadline',
    schema: { type: 'enum', values: ['first_wage_after_age', 'first_reduced_wage'] },
    default: 'first_wage_after_age',
    owningCapability: 'hr.payroll',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'Q04', label: { en: 'Payroll in TILL', 'de-CH': 'Lohn in TILL' } },
    label: { en: 'AHV allowance waiver: last day in the first year', 'de-CH': 'Verzicht auf den AHV-Freibetrag: letzter Tag im ersten Jahr' },
    description: {
      en: 'Only for payroll computed in TILL. first_wage_after_age (default): the waiver is in time until the first wage paid after the reference age is reached (AHVV Art. 6quater). first_reduced_wage: until the first wage paid for a month after it.',
      'de-CH': 'Nur für den in TILL gerechneten Lohn. first_wage_after_age (Standard): Der Verzicht gilt noch im selben Jahr, wenn er bis zur ersten Lohnzahlung nach Erreichen des Referenzalters gemeldet ist (AHVV Art. 6quater). first_reduced_wage: bis zur Zahlung des ersten Lohnes für einen Monat danach.',
    },
  },
  // Lohn L3 (Q04 US-Q04.32): a yearly reminder to ask the person, never an expiry of the waiver.
  {
    key: 'payroll.freibetrag_reminder',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'hr.payroll',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'Q04', label: { en: 'Payroll in TILL', 'de-CH': 'Lohn in TILL' } },
    label: { en: 'Ask about the AHV allowance each year', 'de-CH': 'Jedes Jahr nach dem AHV-Freibetrag fragen' },
    description: {
      en: 'Only for payroll computed in TILL. off (default): a waiver goes on until the person changes it. on: opening a payroll year names everyone past the reference age, so you can ask them.',
      'de-CH': 'Nur für den in TILL gerechneten Lohn. off (Standard): Ein Verzicht gilt weiter, bis die Person ihn ändert. on: Beim Eröffnen des Lohnjahres siehst du alle Personen über dem Referenzalter und kannst sie fragen.',
    },
  },
  // Lohn L3 (Q04 US-Q04.33): two pay bases of one person in the same company.
  {
    key: 'payroll.multiple_employments',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'hr.payroll',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'Q04', label: { en: 'Payroll in TILL', 'de-CH': 'Lohn in TILL' } },
    label: { en: 'Several employments per person', 'de-CH': 'Mehrere Anstellungen pro Person' },
    description: {
      en: 'Only for payroll computed in TILL. off (default): one employment per person. on: a person can have a second one, such as hourly work beside a monthly wage; AHV and ALV limits count over both.',
      'de-CH': 'Nur für den in TILL gerechneten Lohn. off (Standard): eine Anstellung pro Person. on: Eine Person kann eine zweite haben, zum Beispiel Stundenlohn neben dem Monatslohn; die Grenzen von AHV und ALV gelten über beide.',
    },
  },
  // Lohn L4 (Q04 US-Q04.38, D282 point 10): how a part of a month is counted.
  {
    key: 'payroll.prorata_basis',
    schema: { type: 'enum', values: ['calendar_days', 'thirty_days', 'working_days'] },
    default: 'thirty_days',
    owningCapability: 'hr.payroll',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'Q04', label: { en: 'Payroll in TILL', 'de-CH': 'Lohn in TILL' } },
    label: { en: 'Part of a month', 'de-CH': 'Angebrochener Monat' },
    description: {
      en: 'Only for payroll computed in TILL: how a monthly wage is split when someone starts, leaves or gets a raise within the month. thirty_days (default): every month has 30 days. calendar_days: the real days of the month. working_days: Monday to Friday, public holidays included.',
      'de-CH': 'Nur für den in TILL gerechneten Lohn: wie ein Monatslohn aufgeteilt wird, wenn jemand im Monat eintritt, austritt oder mehr Lohn bekommt. thirty_days (Standard): jeder Monat hat 30 Tage. calendar_days: die wirklichen Tage des Monats. working_days: Montag bis Freitag, Feiertage zählen mit.',
    },
  },
  // Lohn L4 (Q04 US-Q04.37): when the review points at a changed net.
  {
    key: 'payroll.review_threshold_pct',
    schema: { type: 'integer', min: 0, max: 100, unit: 'percent' },
    default: 20,
    owningCapability: 'hr.payroll',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'Q04', label: { en: 'Payroll in TILL', 'de-CH': 'Lohn in TILL' } },
    label: { en: 'Point out a changed net wage from', 'de-CH': 'Auf veränderten Nettolohn hinweisen ab' },
    description: {
      en: 'Only for payroll computed in TILL: the review of a run names everyone whose net differs from the month before by more than this many percent (default 20). 0: every change.',
      'de-CH': 'Nur für den in TILL gerechneten Lohn: Die Prüfung eines Laufs nennt alle, deren Nettolohn um mehr als so viele Prozent vom Vormonat abweicht (Standard 20). 0: jede Änderung.',
    },
  },
  // Lohn L4 (Q04 US-Q04.37, li-min-wage): the cantonal minimum wage the book entered itself.
  {
    key: 'payroll.min_wage_check',
    schema: { type: 'enum', values: ['off', 'warn'] },
    default: 'off',
    owningCapability: 'hr.payroll',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'Q04', label: { en: 'Payroll in TILL', 'de-CH': 'Lohn in TILL' } },
    label: { en: 'Check the cantonal minimum wage', 'de-CH': 'Kantonalen Mindestlohn prüfen' },
    description: {
      en: 'Only for payroll computed in TILL. off (default): no check. warn: the review names every hourly wage under the minimum you entered for the canton of work (BS, GE, JU, NE, TI). TILL ships no minimum wage; enter the value of your canton for each year.',
      'de-CH': 'Nur für den in TILL gerechneten Lohn. off (Standard): keine Prüfung. warn: Die Prüfung nennt jeden Stundenlohn unter dem Mindestlohn, den du für den Arbeitskanton erfasst hast (BS, GE, JU, NE, TI). TILL liefert keinen Mindestlohn mit; erfasse den Wert deines Kantons für jedes Jahr.',
    },
  },
  // Lohn L5 (Q04 US-Q04.45 to .54): how contributions are computed where the law leaves the employer a choice.
  {
    key: 'payroll.alv_ceiling_method',
    schema: { type: 'enum', values: ['cumulative', 'monthly'] },
    default: 'cumulative',
    owningCapability: 'hr.payroll',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'Q04', label: { en: 'Payroll in TILL', 'de-CH': 'Lohn in TILL' } },
    label: { en: 'Yearly ceilings', 'de-CH': 'Höchstlöhne' },
    description: {
      en: 'Only for payroll computed in TILL. The highest insured wage of a year for ALV, UVG, UVGZ and KTG. cumulative (default): each month the wage since January is compared with the ceiling so far, so a month with a bonus settles itself. monthly: one twelfth of the ceiling a month, the difference is settled in December or when the person leaves.',
      'de-CH': 'Nur für den in TILL gerechneten Lohn. Gilt für den Höchstlohn von ALV, UVG, UVGZ und KTG. cumulative (Standard): Jeden Monat wird der Lohn seit Januar mit dem bisherigen Höchstlohn verglichen, so gleicht sich ein Monat mit Bonus selber aus. monthly: ein Zwölftel des Höchstlohns pro Monat, die Differenz kommt im Dezember oder beim Austritt.',
    },
  },
  {
    key: 'payroll.small_wage_rule',
    schema: { type: 'enum', values: ['agreed_year', 'when_crossed'] },
    default: 'agreed_year',
    owningCapability: 'hr.payroll',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'Q04', label: { en: 'Payroll in TILL', 'de-CH': 'Lohn in TILL' } },
    label: { en: 'Small wages: when contributions start', 'de-CH': 'Kleine Löhne: ab wann Beiträge' },
    description: {
      en: 'Only for payroll computed in TILL. A year up to the small-wage limit pays AHV and ALV only when the person asks. agreed_year (default): deduct from the first month when the agreed wage will pass the limit within the year. when_crossed: deduct once the wage paid has passed it, on all of it. The AHV leaflet 2.04 says above the limit the whole wage pays; it does not name the first month.',
      'de-CH': 'Nur für den in TILL gerechneten Lohn. Ein Jahr bis zur Grenze für kleine Löhne zahlt AHV und ALV nur auf Wunsch der Person. agreed_year (Standard): ab dem ersten Monat abziehen, wenn der vereinbarte Lohn die Grenze im Jahr übersteigt. when_crossed: abziehen, sobald der bezahlte Lohn sie überschritten hat, dann auf allem. Laut AHV-Merkblatt 2.04 zahlt über der Grenze der ganze Lohn; den ersten Monat nennt es nicht.',
    },
  },
  {
    key: 'payroll.small_wage_catchup',
    schema: { type: 'enum', values: ['month_crossed', 'year_end'] },
    default: 'month_crossed',
    owningCapability: 'hr.payroll',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'Q04', label: { en: 'Payroll in TILL', 'de-CH': 'Lohn in TILL' } },
    label: { en: 'Small wages: when to catch up', 'de-CH': 'Kleine Löhne: wann nachholen' },
    description: {
      en: 'Only for payroll computed in TILL: when a year passes the small-wage limit, the earlier months owe contributions too. month_crossed (default): all of them in the month the limit is passed. year_end: in December or in the last month of the person.',
      'de-CH': 'Nur für den in TILL gerechneten Lohn: Übersteigt ein Jahr die Grenze für kleine Löhne, sind auch die früheren Monate beitragspflichtig. month_crossed (Standard): alles im Monat, in dem die Grenze überschritten wird. year_end: im Dezember oder im letzten Monat der Person.',
    },
  },
  {
    key: 'payroll.catchup_shortfall',
    schema: { type: 'enum', values: ['claim', 'as_negative_net'] },
    default: 'claim',
    owningCapability: 'hr.payroll',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'Q04', label: { en: 'Payroll in TILL', 'de-CH': 'Lohn in TILL' } },
    label: { en: 'Contributions caught up above the wage', 'de-CH': 'Nachgeholte Beiträge über dem Lohn' },
    description: {
      en: 'Only for payroll computed in TILL: contributions caught up can be more than the wage of the month. claim (default): the rest is a claim on the person, set off against later wages. as_negative_net: the rest follows the setting for negative net wages.',
      'de-CH': 'Nur für den in TILL gerechneten Lohn: Nachgeholte Beiträge können höher sein als der Lohn des Monats. claim (Standard): Der Rest ist eine Forderung an die Person und wird mit späteren Löhnen verrechnet. as_negative_net: Der Rest folgt der Einstellung für negative Nettolöhne.',
    },
  },
  {
    key: 'payroll.household_employer',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'hr.payroll',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'Q04', label: { en: 'Payroll in TILL', 'de-CH': 'Lohn in TILL' } },
    label: { en: 'Household employer', 'de-CH': 'Arbeitgeber im Privathaushalt' },
    description: {
      en: 'Only for payroll computed in TILL. off (default). on: the staff of a private household pays AHV and ALV from the first franc; only the young stay free up to 750 a year, until the end of the year they turn 25.',
      'de-CH': 'Nur für den in TILL gerechneten Lohn. off (Standard). on: Angestellte im Privathaushalt zahlen AHV und ALV ab dem ersten Franken; nur Junge bleiben bis 750 im Jahr frei, bis Ende des Jahres, in dem sie 25 werden.',
    },
  },
  {
    key: 'payroll.culture_employer',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'hr.payroll',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'Q04', label: { en: 'Payroll in TILL', 'de-CH': 'Lohn in TILL' } },
    label: { en: 'Employer in culture or media', 'de-CH': 'Arbeitgeber in Kultur oder Medien' },
    description: {
      en: 'Only for payroll computed in TILL. off (default). on: for employers named in AHVV Art. 34d, such as theatres, orchestras, radio, museums or design companies; their staff pays AHV and ALV from the first franc.',
      'de-CH': 'Nur für den in TILL gerechneten Lohn. off (Standard). on: für die in AHVV Art. 34d genannten Arbeitgeber, etwa Theater, Orchester, Radio, Museen oder Designunternehmen; ihre Angestellten zahlen AHV und ALV ab dem ersten Franken.',
    },
  },
  {
    key: 'payroll.refund_order',
    schema: { type: 'enum', values: ['newest_first', 'oldest_first'] },
    default: 'newest_first',
    owningCapability: 'hr.payroll',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'Q04', label: { en: 'Payroll in TILL', 'de-CH': 'Lohn in TILL' } },
    label: { en: 'Contributions given back: which month first', 'de-CH': 'Beiträge zurückgeben: welcher Monat zuerst' },
    description: {
      en: 'Only for payroll computed in TILL: when a year owes less than was deducted, the months it goes back to decide which family fund returns its part. newest_first (default): the last months first. oldest_first: the first months first. AHV and ALV are the same either way. No official rule was found.',
      'de-CH': 'Nur für den in TILL gerechneten Lohn: Schuldet ein Jahr weniger, als abgezogen wurde, entscheidet der Monat, welche Familienausgleichskasse ihren Teil zurückgibt. newest_first (Standard): die letzten Monate zuerst. oldest_first: die ersten Monate zuerst. AHV und ALV sind in beiden Fällen gleich. Eine amtliche Regel wurde nicht gefunden.',
    },
  },
  {
    key: 'payroll.fund_change_in_month',
    schema: { type: 'enum', values: ['ask', 'last_day', 'first_day'] },
    default: 'ask',
    owningCapability: 'hr.payroll',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'Q04', label: { en: 'Payroll in TILL', 'de-CH': 'Lohn in TILL' } },
    label: { en: 'Family fund or insurer changes within a month', 'de-CH': 'Kasse oder Versicherung wechselt im Monat' },
    description: {
      en: 'Only for payroll computed in TILL: the family fund or an insurer, its rate, the code of the person or the canton of work changes in the middle of a month. ask (default): the payroll run stops at this person until somebody names the day that counts. last_day: the rate of the last day of the month. first_day: the rate of the first day. The official texts do not say how such a month is split.',
      'de-CH': 'Nur für den in TILL gerechneten Lohn: Familienausgleichskasse oder Versicherung, Satz, Code der Person oder Arbeitskanton wechseln mitten im Monat. ask (Standard): Der Lohnlauf hält bei dieser Person an, bis jemand den Tag nennt, der zählt. last_day: der Satz am letzten Tag des Monats. first_day: der Satz am ersten Tag. Die amtlichen Texte sagen nicht, wie ein solcher Monat geteilt wird.',
    },
  },
  {
    key: 'payroll.bvg_part_month',
    schema: { type: 'enum', values: ['on_the_15th', 'days', 'full_month'] },
    default: 'on_the_15th',
    owningCapability: 'hr.payroll',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'Q04', label: { en: 'Payroll in TILL', 'de-CH': 'Lohn in TILL' } },
    label: { en: 'Pension fund: part of a month', 'de-CH': 'Pensionskasse: angebrochener Monat' },
    description: {
      en: 'Only for payroll computed in TILL: what a month owes the pension fund when somebody starts, leaves or changes the plan in it. on_the_15th (default): who is employed on the 15th owes the whole month, everybody else nothing. days: by days, 30 a month. full_month: any day counts for the whole month. The law does not say; the rules of your fund do.',
      'de-CH': 'Nur für den in TILL gerechneten Lohn: was ein Monat der Pensionskasse schuldet, in dem jemand eintritt, austritt oder den Plan wechselt. on_the_15th (Standard): Wer am 15. angestellt ist, schuldet den ganzen Monat, alle anderen nichts. days: nach Tagen, 30 pro Monat. full_month: Ein Tag genügt für den ganzen Monat. Das Gesetz sagt es nicht, das Reglement Ihrer Kasse schon.',
    },
  },
  {
    key: 'payroll.bvg_wage_change',
    schema: { type: 'enum', values: ['from_change', 'next_january'] },
    default: 'from_change',
    owningCapability: 'hr.payroll',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'Q04', label: { en: 'Payroll in TILL', 'de-CH': 'Lohn in TILL' } },
    label: { en: 'Pension fund: a raise in the year', 'de-CH': 'Pensionskasse: Lohnerhöhung im Jahr' },
    description: {
      en: 'Only for payroll computed in TILL, and only where TILL works out the insured wage because the fund notified none. from_change (default): a changed wage counts from its first day. next_january: it counts from 1 January of the next year. Whether somebody is above the entry threshold always counts from the day.',
      'de-CH': 'Nur für den in TILL gerechneten Lohn und nur, wo TILL den versicherten Lohn ausrechnet, weil die Kasse keinen gemeldet hat. from_change (Standard): Ein geänderter Lohn zählt ab seinem ersten Tag. next_january: Er zählt ab dem 1. Januar des nächsten Jahres. Ob jemand über der Eintrittsschwelle liegt, zählt immer ab dem Tag.',
    },
  },
  {
    key: 'payroll.bvg_own_credits',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'hr.payroll',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'Q04', label: { en: 'Payroll in TILL', 'de-CH': 'Lohn in TILL' } },
    label: { en: 'Pension fund: age credits of the law', 'de-CH': 'Pensionskasse: Altersgutschriften nach Gesetz' },
    description: {
      en: 'Only for payroll computed in TILL. off (default): a plan without savings rates stops the payroll run. on: such a plan takes the age credits of the law (BVG Art. 16: 7, 10, 15 or 18 percent of the insured wage), half from the person and half from the company.',
      'de-CH': 'Nur für den in TILL gerechneten Lohn. off (Standard): Ein Plan ohne Sparsätze hält den Lohnlauf an. on: Ein solcher Plan nimmt die Altersgutschriften des Gesetzes (BVG Art. 16: 7, 10, 15 oder 18 Prozent des versicherten Lohns), je zur Hälfte von der Person und vom Unternehmen.',
    },
  },
  {
    key: 'payroll.bvg_duty',
    schema: { type: 'enum', values: ['decide', 'ask'] },
    default: 'decide',
    owningCapability: 'hr.payroll',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'Q04', label: { en: 'Payroll in TILL', 'de-CH': 'Lohn in TILL' } },
    label: { en: 'Pension fund: who must be insured', 'de-CH': 'Pensionskasse: wer versichert sein muss' },
    description: {
      en: 'Only for payroll computed in TILL. Every payroll run names the days on which no pension fund insures a person whose wage is above the entry threshold, with the wage and the days. decide (default): an answer «needs no pension fund» with its ground (a fixed term of three months at most, or another ground of the law) ends the question for the days it reaches, at most to the end of the year. ask: the answer is shown and the question stays in every run. A plan 0 ends a fund and answers nothing.',
      'de-CH': 'Nur für den in TILL gerechneten Lohn. Jeder Lohnlauf nennt die Tage, an denen keine Pensionskasse eine Person versichert, deren Lohn über der Eintrittsschwelle liegt, mit Lohn und Tagen. decide (Standard): Die Antwort «braucht keine Pensionskasse» mit ihrem Grund (höchstens drei Monate befristet oder ein anderer Grund des Gesetzes) beendet die Frage für die Tage, für die sie gilt, längstens bis Ende Jahr. ask: Die Antwort wird angezeigt, die Frage bleibt in jedem Lohnlauf. Plan 0 beendet eine Kasse und beantwortet nichts.',
    },
  },
  {
    key: 'payroll.bvg_given_back',
    schema: { type: 'enum', values: ['confirm', 'reason', 'show'] },
    default: 'confirm',
    owningCapability: 'hr.payroll',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'Q04', label: { en: 'Payroll in TILL', 'de-CH': 'Lohn in TILL' } },
    label: { en: 'Pension fund: contributions given back', 'de-CH': 'Pensionskasse: Beiträge zurückgeben' },
    description: {
      en: 'Only for payroll computed in TILL: a payroll run that takes back the pension contributions of a released month, all or the part named in the next setting, for example because a plan was ended for the past. confirm (default): the release asks a person to confirm the list. reason: it also asks for a reason. show: the run shows the list and asks nothing.',
      'de-CH': 'Nur für den in TILL gerechneten Lohn: ein Lohnlauf, der die Beiträge eines freigegebenen Monats an die Pensionskasse zurücknimmt, ganz oder zu dem Teil der nächsten Einstellung, zum Beispiel weil ein Plan rückwirkend beendet wurde. confirm (Standard): Bei der Freigabe bestätigt ein Mensch die Liste. reason: Zusätzlich braucht es einen Grund. show: Der Lohnlauf zeigt die Liste und fragt nichts.',
    },
  },
  {
    key: 'payroll.bvg_given_back_percent',
    schema: { type: 'integer', min: 1, max: 100 },
    default: 50,
    owningCapability: 'hr.payroll',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'Q04', label: { en: 'Payroll in TILL', 'de-CH': 'Lohn in TILL' } },
    label: { en: 'Pension fund: given back, from which part to ask', 'de-CH': 'Pensionskasse: Rückgabe, ab welchem Teil nachfragen' },
    description: {
      en: 'Only for payroll computed in TILL: from how many percent of the pension contributions of a released month, of the person or of the company, a payroll run that gives them back names the month and asks as set in «Pension fund: contributions given back». 100: only when nothing is left.',
      'de-CH': 'Nur für den in TILL gerechneten Lohn: Ab wie viel Prozent der Beiträge eines freigegebenen Monats an die Pensionskasse, der Person oder der Firma, ein Lohnlauf, der sie zurückgibt, den Monat nennt und fragt, wie bei «Pensionskasse: Beiträge zurückgeben» eingestellt. 100: nur wenn nichts bleibt.',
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
  // --- G09: the word «Passiven» in an imported chart names debt and equity together -------------------------
  {
    key: 'migration.passiven_accounts',
    schema: { type: 'enum', values: ['by_number', 'refuse'] },
    default: 'by_number',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'G09', label: { en: 'Migration', 'de-CH': 'Datenübernahme' } },
    label: { en: 'Imported account with the type «Passiven»', 'de-CH': 'Importiertes Konto mit dem Typ «Passiven»' },
    description: {
      en: 'By number (default): 28 and 29 become equity, the other accounts of class 2 debt; outside class 2 the row is refused. Refuse: the file must say Fremdkapital or Eigenkapital.',
      'de-CH': 'Nach Nummer (Standard): 28 und 29 werden Eigenkapital, die übrigen Konten der Klasse 2 Fremdkapital; ausserhalb der Klasse 2 wird die Zeile abgelehnt. Ablehnen: Die Datei muss Fremdkapital oder Eigenkapital nennen.',
    },
  },
  // --- D286 (op-list): open items from a file -------------------------------------------------------------
  // The cost account of a migrated supplier bill books nothing (the bill posts nothing, G21); it only
  // pre-fills a later correction. A column in the file always wins.
  {
    key: 'migration.open_items_ap_account',
    schema: { type: 'enum', values: ['first_expense', 'refuse'] },
    default: 'first_expense',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'G09', label: { en: 'Migration', 'de-CH': 'Datenübernahme' } },
    label: { en: 'Supplier open item without a cost account', 'de-CH': 'Offener Kreditorenposten ohne Aufwandkonto' },
    description: {
      en: 'first_expense (default): a row of the open-item list without a cost account takes the first expense account of the chart. refuse: such a row is refused expense_account_missing until the file or the column map names one.',
      'de-CH': 'first_expense (Standard): Eine Zeile der OP-Liste ohne Aufwandkonto bekommt das erste Aufwandkonto des Kontenplans. refuse: Eine solche Zeile wird mit expense_account_missing abgelehnt, bis die Datei oder die Spaltenzuordnung eines nennt.',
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
    // assets-3 (US-H04.18): the text of the entry; `{period}` is filled in, and one run can carry its own.
    key: 'assets.run_text',
    schema: { type: 'string', maxLength: 120 },
    default: 'Abschreibung {period}',
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'H06', label: { en: 'Fixed assets', 'de-CH': 'Anlagen' } },
    label: { en: 'Booking text of a depreciation run', 'de-CH': 'Buchungstext eines Abschreibungslaufs' },
    description: {
      en: 'The text a depreciation run is booked with when you type none. {period} becomes the month, quarter or year.',
      'de-CH': 'Der Text, mit dem ein Abschreibungslauf gebucht wird, wenn du keinen schreibst. {period} wird zum Monat, Quartal oder Jahr.',
    },
  },
  {
    // assets-3 (owner, 22.12.2026): Anlagen stands under Buchhaltung; a company that keeps it with its master data sets
    // it back for everyone. A menu a person arranged themself keeps its own order (`nav.menu_layout`).
    key: 'assets.menu_place',
    schema: { type: 'enum', values: ['accounting', 'master_data'] },
    default: 'accounting',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'H06', label: { en: 'Fixed assets', 'de-CH': 'Anlagen' } },
    label: { en: 'Assets in the menu', 'de-CH': 'Anlagen im Menü' },
    description: {
      en: 'Under Accounting (default) or under Master data, for everyone in this book. A menu a person arranged keeps its own order.',
      'de-CH': 'Unter Buchhaltung (Standard) oder unter Stammdaten, für alle in diesem Buch. Ein selbst geordnetes Menü behält seine Reihenfolge.',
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
    // US-H02.14 (owner, 24.12.2026): not hard-coded, and asked of a person at the refund unless the company settles it.
    key: 'assets.refund_depreciation',
    schema: { type: 'enum', values: ['ask', 'spread', 'at_once'] },
    default: 'ask',
    owningCapability: 'post',
    dialCapability: 'post',
    // Who may choose is the point of the setting: an agent proposes the change, a person approves it.
    humanOnly: true,
    area: { id: 'H06', label: { en: 'Fixed assets', 'de-CH': 'Anlagen' } },
    label: { en: 'Depreciation when the supplier gives money back later', 'de-CH': 'Abschreibung, wenn der Lieferant später Geld zurückgibt' },
    description: {
      en: 'Ask each time (default): TILL shows both results at the refund. Spread: what is booked stays, the coming months cost less. Correct at once: TILL takes back what was depreciated too much, as if the asset had cost less from the start.',
      'de-CH': 'Jedes Mal fragen (Standard): TILL zeigt bei der Rückzahlung beide Ergebnisse. Verteilen: Gebuchtes bleibt, die kommenden Monate kosten weniger. Sofort korrigieren: TILL nimmt zurück, was zu viel abgeschrieben ist, als hätte die Anlage von Anfang an weniger gekostet.',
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
    // anlagen-4 (US-H01.27): a feature, so off by default; off, nothing changes.
    key: 'assets.cost_center_shares',
    schema: { type: 'boolean' },
    default: false,
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'H06', label: { en: 'Fixed assets', 'de-CH': 'Anlagen' } },
    label: { en: 'Several cost centres per asset', 'de-CH': 'Mehrere Kostenstellen pro Anlage' },
    description: {
      en: 'When on, an asset can serve several cost centres with a share each, from a day on, and a depreciation run charges each its share.',
      'de-CH': 'Wenn ein, kann eine Anlage ab einem Tag mehreren Kostenstellen mit je einem Anteil dienen, und ein Abschreibungslauf belastet jede mit ihrem Anteil.',
    },
  },
  {
    // anlagen-5 (US-H01.29): a feature, so off by default; off, both forecasts answer as before.
    key: 'assets.planned_purchases',
    schema: { type: 'boolean' },
    default: false,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    // Like purchasing.in_liquidity (D254 item 4): it changes a forecast of money, so a person sets it.
    humanOnly: true,
    moneyPath: true,
    area: { id: 'H06', label: { en: 'Fixed assets', 'de-CH': 'Anlagen' } },
    label: { en: 'Planned purchases', 'de-CH': 'Geplante Anschaffungen' },
    description: {
      en: 'When on, you can write down what you mean to buy. The depreciation forecast shows its depreciation and the cash plan its payment. Nothing is booked.',
      'de-CH': 'Wenn ein, kannst du festhalten, was du anschaffen willst. Die Abschreibungsvorschau zeigt die Abschreibung und der Zahlungsplan die Zahlung. Gebucht wird nichts.',
    },
  },
  {
    // US-H04.20: how a month is divided in which the shares change.
    key: 'assets.cost_center_share_month',
    schema: { type: 'enum', values: ['by_days', 'month_end'] },
    default: 'by_days',
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'H06', label: { en: 'Fixed assets', 'de-CH': 'Anlagen' } },
    label: { en: 'Month in which the cost centre shares change', 'de-CH': 'Monat, in dem die Kostenstellen-Anteile wechseln' },
    description: {
      en: 'By days (default): the month is divided by the days each set of shares was in force. Month end: the whole month goes by the shares of its last day.',
      'de-CH': 'Nach Tagen (Standard): Der Monat wird nach den Tagen aufgeteilt, an denen die Anteile jeweils galten. Monatsende: Der ganze Monat geht nach den Anteilen seines letzten Tages.',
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
  // M-A2: whether an asset saved with another asset's serial number says so. Never a refusal: two makers may use one number.
  {
    key: 'assets.same_serial',
    schema: { type: 'enum', values: ['warn', 'allow'] },
    default: 'warn',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'H01', label: { en: 'Fixed assets', 'de-CH': 'Anlagen' } },
    label: { en: 'Same serial number twice', 'de-CH': 'Gleiche Seriennummer zweimal' },
    description: {
      en: 'An asset with the serial number and maker of another one. warn (default): saved, and the other asset is named. allow: saved without a word.',
      'de-CH': 'Eine Anlage mit Seriennummer und Hersteller einer anderen. warn (Standard): gespeichert, und die andere Anlage wird genannt. allow: gespeichert ohne Hinweis.',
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
  // US-A15.20 (D233 decision 15; paper critic 23.12.2026): what a run does with money a late customer still has with us.
  // `warn` (default for every book, no pin: it changes no figure, no letter and no fee) names it in the review; `skip`
  // leaves the customer out when it covers everything the run would ask in that currency; `ignore` looks at nothing.
  // `skip` stops a claim from being chased, so it is a person's choice (`humanOnly`) under `dun`.
  {
    key: 'dunning.net_credits',
    schema: { type: 'enum', values: ['warn', 'skip', 'ignore'] },
    default: 'warn',
    owningCapability: 'dun',
    dialCapability: 'dun',
    humanOnly: true,
    area: { id: 'A15', label: { en: 'Dunning', 'de-CH': 'Mahnwesen' } },
    label: { en: 'Credit of a late customer', 'de-CH': 'Guthaben beim Mahnen' },
    description: {
      en: 'When a late customer still has money or a credit note with you. warn: the run names it (default). skip: a customer whose credit covers everything the run would ask gets no reminder; a known prepayment does not count. ignore: not checked. One run can take another value (netCredits).',
      'de-CH': 'Wenn ein säumiger Kunde noch Geld oder eine Gutschrift bei dir hat. warn: Der Mahnlauf nennt es (Standard). skip: Deckt das Guthaben alles, was der Lauf fordern würde, bekommt der Kunde keine Mahnung; eine bekannte Anzahlung zählt nicht. ignore: keine Prüfung. Ein einzelner Lauf kann einen anderen Wert nehmen (netCredits).',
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
  // A10 US-A10.29 (coordinator's finding, 22.12.2026): a calculated price follows what it was calculated for. A quantity
  // price is lost when the price of the pick is kept, so `on_change` is the default; `keep` is the behaviour before.
  {
    key: 'documents.reprice_lines',
    schema: { type: 'enum', values: ['on_change', 'keep'] },
    default: 'on_change',
    owningCapability: 'issue',
    dialCapability: 'customize',
    // Money path: it decides which price a draft carries when it is issued, so an agent proposes a change of it.
    moneyPath: true,
    area: { id: 'A10', label: { en: 'Documents', 'de-CH': 'Belege' } },
    label: { en: 'Calculated price of a line', 'de-CH': 'Berechneter Preis einer Position' },
    description: {
      en: 'When the quantity, unit, date, currency or customer of a draft changes: ask the price list again for every calculated price (default), or keep the price the line began with. A typed price always stays.',
      'de-CH': 'Wenn sich auf einem Entwurf Menge, Einheit, Datum, Währung oder Kunde ändert: jeden berechneten Preis neu aus der Preisliste holen (Standard) oder den Preis behalten, mit dem die Position begann. Ein eingetippter Preis bleibt immer.',
    },
  },
  // A10 (D311 point 2, coordinator 22.12.2026): the editor everyone starts with; a person can choose otherwise
  // (`documents.editor_layout`). It changes what is seen, never what is stored, booked or printed.
  {
    key: 'documents.editor_layout_default',
    schema: { type: 'enum', values: ['page', 'classic'] },
    default: 'page',
    owningCapability: 'issue',
    dialCapability: 'customize',
    area: { id: 'A10', label: { en: 'Documents', 'de-CH': 'Belege' } },
    label: { en: 'Document editor for everyone', 'de-CH': 'Beleg-Editor für alle' },
    description: {
      en: 'The editor a draft opens in for everyone who has not chosen their own: the document as a page, stored as you type (default), or the classic editor with its save button.',
      'de-CH': 'Der Editor, in dem ein Entwurf für alle aufgeht, die keinen eigenen gewählt haben: der Beleg als Seite, beim Tippen gespeichert (Standard), oder der bisherige Editor mit Speichern-Knopf.',
    },
  },
  // A10 US-A10.32: an invoice made from a quote was agreed at the quote's prices, as one from an order is at the order's.
  {
    key: 'documents.agreed_price_differs',
    schema: { type: 'enum', values: ['warn', 'reason'] },
    // D287 point 6: no compulsory reason unless the company asks for one.
    default: 'warn',
    owningCapability: 'issue',
    dialCapability: 'customize',
    // Money path: `warn` lets an invoice leave at another price than the accepted quote without a word of why.
    moneyPath: true,
    area: { id: 'A10', label: { en: 'Documents', 'de-CH': 'Belege' } },
    label: { en: 'Invoice price differs from the quote', 'de-CH': 'Rechnungspreis weicht von der Offerte ab' },
    description: {
      en: 'When an invoice made from a quote charges another price than the quote: issue it and name the lines in the answer (default), or ask for a reason before it is issued. A price that was only rounded into another unit is always named and never asked about; one that rounds away to 0.00 always asks.',
      'de-CH': 'Wenn eine Rechnung aus einer Offerte einen anderen Preis verrechnet als die Offerte: ausstellen und die Positionen in der Antwort nennen (Standard) oder vor dem Ausstellen nach einem Grund fragen. Ein Preis, der nur in eine andere Einheit gerundet wurde, wird immer genannt und nie gefragt; einer, der auf 0.00 gerundet wird, fragt immer.',
    },
  },
  // A10 US-A10.34: whether a word that neither the books nor the VAT read may be put right on an issued document.
  {
    key: 'documents.edit_after_issue',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'issue',
    dialCapability: 'customize',
    // Money path: it opens a document that is closed today, and no agent opens it on its own.
    moneyPath: true,
    area: { id: 'A10', label: { en: 'Documents', 'de-CH': 'Belege' } },
    label: { en: 'Change the reference and note of an issued invoice', 'de-CH': 'Referenz und Notiz einer ausgestellten Rechnung ändern' },
    description: {
      en: "Whether the customer's reference, the title and the internal note of an issued invoice or credit note can still be changed. Off (default): an issued document stays closed. On: those three only, each change kept with the old value, the person and the day. The paper that went out, its QR code, amounts, dates and VAT never change; for those you write a credit note.",
      'de-CH': 'Ob du Kundenreferenz, Titel und interne Notiz einer ausgestellten Rechnung oder Gutschrift noch ändern kannst. Aus (Standard): Ein ausgestellter Beleg bleibt geschlossen. Ein: nur diese drei, jede Änderung mit altem Wert, Person und Tag. Die versandte Rechnung, ihr QR-Code, Beträge, Daten und MWST ändern sich nie; dafür schreibst du eine Gutschrift.',
    },
  },
  // A10 US-A10.33: what an article of a saved set of lines costs when the set is added to a draft.
  {
    key: 'documents.line_set_prices',
    schema: { type: 'enum', values: ['current', 'as_saved'] },
    default: 'current',
    owningCapability: 'issue',
    dialCapability: 'customize',
    // Money path: `as_saved` puts a price of an earlier day on a new invoice.
    moneyPath: true,
    area: { id: 'A10', label: { en: 'Documents', 'de-CH': 'Belege' } },
    label: { en: 'Prices of saved lines', 'de-CH': 'Preise gespeicherter Positionen' },
    description: {
      en: 'When you add a saved set of lines to a draft: price its items for that customer and day (default), or take the prices that were saved. A line without an item always keeps its saved price. One call can choose the other way.',
      'de-CH': 'Wenn du gespeicherte Positionen in einen Entwurf einfügst: die Artikel für diesen Kunden und Tag neu berechnen (Standard) oder die gespeicherten Preise nehmen. Eine Position ohne Artikel behält immer ihren gespeicherten Preis. Ein einzelner Aufruf kann es anders wählen.',
    },
  },
  {
    key: 'documents.price_change_reason',
    schema: { type: 'enum', values: ['off', 'warn', 'reason'] },
    default: 'off',
    owningCapability: 'issue',
    dialCapability: 'customize',
    moneyPath: true,
    area: { id: 'A10', label: { en: 'Documents', 'de-CH': 'Belege' } },
    label: { en: 'Price changed after it was filled in', 'de-CH': 'Preis nach dem Ausfüllen geändert' },
    description: {
      en: 'When a line of an invoice leaves at another price than the one it began with (the price of the article, else the first one typed). off (default): nothing is said. warn: the invoice is issued and the answer names the lines. reason: it is issued only with a reason, given while editing or when issuing; the reason stands in the history of the invoice. Lines from an order or a quote follow their own rule. A discount of a line is not asked about: it stands as a discount on the line and in the history, and the paper shows it as documents.show_discount says.',
      'de-CH': 'Wenn eine Position einer Rechnung zu einem anderen Preis hinausgeht als dem, mit dem sie begann (dem Preis des Artikels, sonst dem zuerst eingegebenen). off (Standard): Es wird nichts gesagt. warn: Die Rechnung wird ausgestellt, und die Antwort nennt die Positionen. reason: Sie wird nur mit einem Grund ausgestellt, den du beim Bearbeiten oder beim Ausstellen angibst; er steht im Verlauf der Rechnung. Für Positionen aus einem Auftrag oder einer Offerte gilt deren eigene Regel. Nach einem Rabatt der Position wird nicht gefragt: Er steht als Rabatt auf der Position und im Verlauf, und das Papier zeigt ihn so, wie du es unter «Rabatt auf dem Beleg» gewählt hast.',
    },
  },
  // D04.3a (spec D04 §4.10 point 8, D172): a discount typed on one line. The verbs take a percent and an amount whatever
  // the field offers.
  {
    key: 'documents.discount_input',
    schema: { type: 'enum', values: ['percent_or_amount', 'percent'] },
    default: 'percent_or_amount',
    owningCapability: 'issue',
    dialCapability: 'customize',
    area: { id: 'A10', label: { en: 'Documents', 'de-CH': 'Belege' } },
    label: { en: 'Discount of a line', 'de-CH': 'Rabatt einer Position' },
    description: {
      en: 'What the discount field of a line offers: percent or an amount for the whole line (default), or percent only. An amount that already stands on a line stays.',
      'de-CH': 'Was das Rabattfeld einer Position anbietet: Prozent oder ein Betrag für die ganze Position (Standard) oder nur Prozent. Ein Betrag, der schon auf einer Position steht, bleibt.',
    },
  },
  {
    key: 'documents.discount_on_quantity',
    schema: { type: 'enum', values: ['stays', 'grows'] },
    default: 'stays',
    owningCapability: 'issue',
    dialCapability: 'customize',
    // Money path: it decides what a line costs once its quantity changes.
    moneyPath: true,
    area: { id: 'A10', label: { en: 'Documents', 'de-CH': 'Belege' } },
    label: { en: 'Discount amount when the quantity changes', 'de-CH': 'Rabattbetrag bei anderer Menge' },
    description: {
      en: 'What an amount taken off a line does when the quantity changes: it stays as agreed (default), or it grows and shrinks with the pieces. Decided when the amount is typed: a line that already has one keeps what it has. A percent always follows the line.',
      'de-CH': 'Was ein Rabattbetrag macht, wenn sich die Menge ändert: er bleibt wie abgemacht (Standard) oder er wächst und sinkt mit den Stücken. Entschieden wird es beim Eintippen: Eine Position, die schon einen Betrag hat, behält ihn, wie er ist. Ein Prozentsatz folgt immer der Position.',
    },
  },
  {
    key: 'documents.show_discount',
    schema: { type: 'enum', values: ['column', 'row', 'price_only'] },
    default: 'column',
    owningCapability: 'issue',
    dialCapability: 'customize',
    area: { id: 'A10', label: { en: 'Documents', 'de-CH': 'Belege' } },
    label: { en: 'Discount on the document', 'de-CH': 'Rabatt auf dem Beleg' },
    description: {
      en: 'How a discount of a line stands on the paper and in the customer portal: a column between price and amount (default), a row of its own below the line, or only the reduced unit price. An issued document keeps what it was issued with. A document without a discount always looks the same.',
      'de-CH': 'Wie der Rabatt einer Position auf dem Papier und im Kundenportal steht: eine Spalte zwischen Preis und Betrag (Standard), eine eigene Zeile unter der Position oder nur der reduzierte Einzelpreis. Ein ausgestellter Beleg behält, womit er ausgestellt wurde. Ein Beleg ohne Rabatt sieht immer gleich aus.',
    },
  },
  // A10 US-A10.31, US-A10.32: a rewrite that leaves the line of a quote unnamed would forget what was agreed.
  {
    key: 'documents.quote_line_without_id',
    schema: { type: 'enum', values: ['refuse', 'allow'] },
    default: 'refuse',
    owningCapability: 'issue',
    dialCapability: 'customize',
    // Money path: `allow` lets a list price take the place of the price agreed in the quote.
    moneyPath: true,
    area: { id: 'A10', label: { en: 'Documents', 'de-CH': 'Belege' } },
    label: { en: 'A line of a quote is rewritten without its id', 'de-CH': 'Position aus einer Offerte ohne Kennung ersetzt' },
    description: {
      en: 'When an agent or a program sends the lines of a draft invoice anew and does not say which one came from the quote: refuse and name the lines (default), or store them as new lines and name in the answer whose agreed price is forgotten.',
      'de-CH': 'Wenn ein Agent oder ein Programm die Positionen eines Rechnungsentwurfs neu schickt und nicht sagt, welche aus der Offerte kommt: ablehnen und die Positionen nennen (Standard), oder sie als neue Positionen speichern und in der Antwort sagen, welcher vereinbarte Preis damit vergessen ist.',
    },
  },
  // A10 US-A10.27 (D315): how the history of a draft counts typing.
  {
    key: 'documents.history_fold',
    schema: { type: 'enum', values: ['minute', 'off'] },
    default: 'minute',
    owningCapability: 'issue',
    dialCapability: 'customize',
    area: { id: 'A10', label: { en: 'Documents', 'de-CH': 'Belege' } },
    label: { en: 'Typing in the history of a draft', 'de-CH': 'Tippen im Verlauf eines Entwurfs' },
    description: {
      en: 'What one person adds to the same text within a minute of starting counts as one entry (default), or every stored change is its own entry. A text that is shortened or replaced, and every change by an agent, is always its own entry.',
      'de-CH': 'Was jemand innert einer Minute ab dem ersten Wort am selben Text dazuschreibt, zählt als ein Eintrag (Standard), oder jede gespeicherte Änderung ist ein eigener Eintrag. Ein gekürzter oder ersetzter Text und jede Änderung eines Agenten ist immer ein eigener Eintrag.',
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
    runtime: true,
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
    runtime: true,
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
    runtime: true,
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
    runtime: true,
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
  // G04 item 17 (ruling A7, 23.12.2026): a restored company goes on from the backup and hands out again what this one has
  // used since. Read HERE, in the source, when a backup of it is restored on this install; the bundle never decides it.
  // Human-only, as the start of a series is; drafted under `issue`: it moves the number a customer pays by.
  {
    key: 'documents.restore_numbers',
    humanOnly: true,
    schema: { type: 'enum', values: ['say', 'after_source'] },
    default: 'say',
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    area: { id: 'G04', label: { en: 'Data & Backup', 'de-CH': 'Daten & Sicherung' } },
    label: { en: 'Numbers after a restore', 'de-CH': 'Nummern nach dem Wiederherstellen' },
    description: {
      en: 'What a company restored from a backup of this one does with numbers this one has used since. say (default): its numbers go on as in the backup, and the restore names the ones that would come twice. after_source: invoices, quotes, orders, credit notes, delivery notes and receipts of the till go on behind the last number given here; the gap is explained in its audit trail. It works only when this company is on the same install.',
      'de-CH': 'Was eine aus der Sicherung wiederhergestellte Firma mit Nummern macht, die diese hier seither vergeben hat. say (Standard): Sie zählt weiter wie in der Sicherung, und beim Wiederherstellen steht, welche Nummern doppelt kämen. after_source: Rechnungen, Offerten, Aufträge, Gutschriften, Lieferscheine und Kassenbons gehen hinter der letzten Nummer von hier weiter; die Lücke ist dort im Protokoll erklärt. Das geht nur, wenn diese Firma auf derselben Installation ist.',
    },
  },
  // G04 item 18 (betrieb-1): the backup that is made by itself (`data/backupSchedule.ts`). Off, as before. Whether it runs and
  // what is cleared is a person's: an agent that may not delete a backup without them may not have the clock do it either.
  {
    key: 'backup.schedule',
    humanOnly: true,
    schema: { type: 'enum', values: ['off', 'daily', 'weekly'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'G04', label: { en: 'Data & Backup', 'de-CH': 'Daten & Sicherung' } },
    label: { en: 'Backup by itself', 'de-CH': 'Sicherung von selbst' },
    description: {
      en: 'Whether TILL backs this company up by itself while it runs. off (default): only when somebody asks. daily: every day at the set hour. weekly: once a week. If the computer was off at that hour, the backup is made as soon as TILL runs again. It runs with the right of the person who switched it on, else of the owner; when it fails, a line stands in the to-dos.',
      'de-CH': 'Ob TILL diese Firma von selbst sichert, solange es läuft. off (Standard): nur wenn jemand es verlangt. daily: jeden Tag zur gewählten Stunde. weekly: einmal in der Woche. War der Computer dann aus, wird die Sicherung gemacht, sobald TILL wieder läuft. Sie läuft mit dem Recht der Person, die sie eingeschaltet hat, sonst des Inhabers; misslingt sie, steht das in den Pendenzen.',
    },
  },
  {
    key: 'backup.hour',
    humanOnly: true,
    schema: { type: 'integer', min: 0, max: 23 },
    default: 20,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'G04', label: { en: 'Data & Backup', 'de-CH': 'Daten & Sicherung' } },
    label: { en: 'Hour of the backup', 'de-CH': 'Stunde der Sicherung' },
    description: {
      en: 'From which full hour of the day the backup is made, 0 to 23, in the time zone of the company. Default 20.',
      'de-CH': 'Ab welcher vollen Stunde des Tages gesichert wird, 0 bis 23, in der Zeitzone der Firma. Standard 20.',
    },
  },
  {
    key: 'backup.weekday',
    humanOnly: true,
    schema: { type: 'enum', values: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] },
    default: 'fri',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'G04', label: { en: 'Data & Backup', 'de-CH': 'Daten & Sicherung' } },
    label: { en: 'Day of the weekly backup', 'de-CH': 'Tag der wöchentlichen Sicherung' },
    description: {
      en: 'On which day a weekly backup is made. Default fri. A daily one does not look at it.',
      'de-CH': 'An welchem Tag eine wöchentliche Sicherung gemacht wird. Standard fri. Eine tägliche beachtet das nicht.',
    },
  },
  {
    key: 'backup.keep',
    humanOnly: true,
    schema: { type: 'integer', min: 0, max: 365, unit: 'items' },
    default: 30,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'G04', label: { en: 'Data & Backup', 'de-CH': 'Daten & Sicherung' } },
    label: { en: 'Backups kept', 'de-CH': 'Aufbewahrte Sicherungen' },
    description: {
      en: 'How many of the backups made by itself are kept; older ones are deleted after the next one worked. Default 30, 0 keeps all. Backups somebody made by hand are never deleted, nor the last one that can still be restored.',
      'de-CH': 'Wie viele der von selbst gemachten Sicherungen bleiben; ältere werden gelöscht, sobald die nächste gelungen ist. Standard 30, 0 behält alle. Von Hand gemachte werden nie gelöscht, auch nicht die letzte, die sich noch wiederherstellen lässt.',
    },
  },
  {
    key: 'backup.warn_days',
    schema: { type: 'integer', min: 0, max: 365, unit: 'days' },
    default: 0,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'G04', label: { en: 'Data & Backup', 'de-CH': 'Daten & Sicherung' } },
    label: { en: 'Warn about an old backup', 'de-CH': 'Warnen bei alter Sicherung' },
    description: {
      en: 'After how many days without a backup a line stands in the to-dos, whether backups are made by itself or by hand. Default 0: never. A backup by itself that failed always stands there.',
      'de-CH': 'Nach wie vielen Tagen ohne Sicherung das in den Pendenzen steht, ob von selbst oder von Hand gesichert wird. Standard 0: nie. Eine misslungene Sicherung von selbst steht immer dort.',
    },
  },
  // be-bak-drill (`core/data/backupTry.ts`).
  {
    key: 'backup.restore_drill',
    schema: { type: 'enum', values: ['off', 'quarterly', 'halfyearly', 'yearly'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'G04', label: { en: 'Data & Backup', 'de-CH': 'Daten & Sicherung' } },
    label: { en: 'Remind to try a restore', 'de-CH': 'Ans Zurückholen erinnern' },
    description: {
      en: 'How often a line in the to-dos asks to try whether a backup comes back. The try loads the backup into a book that is thrown away again and changes nothing; a real restore counts as well. Default off.',
      'de-CH': 'Wie oft eine Zeile in den Pendenzen daran erinnert, zu prüfen, ob sich eine Sicherung zurückholen lässt. Die Probe lädt die Sicherung in ein Buch, das gleich wieder verschwindet, und ändert nichts; eine echte Wiederherstellung zählt auch. Standard aus.',
    },
  },
  // betrieb-5 (`api/system-status.ts`): from when the one status answer calls a backup old and a disk nearly full.
  {
    key: 'status.backup_days',
    schema: { type: 'integer', min: 0, max: 365, unit: 'days' },
    default: 7,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'G04', label: { en: 'Data & Backup', 'de-CH': 'Daten & Sicherung' } },
    label: { en: 'Status: backup is old after', 'de-CH': 'Zustand: Sicherung gilt als alt nach' },
    description: {
      en: 'After how many days with entries no backup holds the status answer says that the backup needs attention. Default 7, 0 never. It only changes that answer; a line in the to-dos is set with the warning about an old backup.',
      'de-CH': 'Nach wie vielen Tagen mit Buchungen, die in keiner Sicherung sind, der Zustand sagt, dass die Sicherung zu tun gibt. Standard 7, 0 nie. Das ändert nur diese Auskunft; für eine Zeile in den Pendenzen gibt es die Warnung bei alter Sicherung.',
    },
  },
  {
    key: 'status.disk_free_gb',
    schema: { type: 'integer', min: 0, max: 1000 },
    default: 2,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'G04', label: { en: 'Data & Backup', 'de-CH': 'Daten & Sicherung' } },
    label: { en: 'Status: disk nearly full below (GB)', 'de-CH': 'Zustand: Speicher fast voll unter (GB)' },
    description: {
      en: 'Below how many free gigabytes the status answer says that the disk of the book or of the backups is nearly full. Default 2, 0 does not look at it.',
      'de-CH': 'Unter wie vielen freien Gigabyte der Zustand sagt, dass der Speicher des Buchs oder der Sicherungen fast voll ist. Standard 2, 0 achtet nicht darauf.',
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
  // A43 §2a (23.12.2026): what an import does with the events of a second reading of one source (a feed beside a table,
  // a table under two id columns). Human-only: it decides what reaches the books.
  {
    key: 'settlement.same_event_again',
    schema: { type: 'enum', values: ['hold', 'book'] },
    default: 'hold',
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'A39', label: { en: 'Bank', 'de-CH': 'Bank' } },
    label: { en: 'The same sale seen twice', 'de-CH': 'Derselbe Verkauf zweimal gesehen' },
    description: {
      en: 'For sales that may be on the books already: one provider read as a feed and as a table, a shop beside its card provider, a sale with the number of one of your invoices. hold: such sales wait until you say what they are. book: they are booked, and the check before filing names them. What you have said about a source holds either way.',
      'de-CH': 'Für Verkäufe, die vielleicht schon in den Büchern stehen: ein Anbieter als Feed und als Tabelle, ein Webshop neben seinem Kartenanbieter, ein Verkauf mit der Nummer einer eigenen Rechnung. hold: Solche Verkäufe warten, bis du sagst, was sie sind. book: Sie werden gebucht, und die Prüfung vor dem Einreichen nennt sie. Was du zu einer Quelle gesagt hast, gilt in beiden Fällen.',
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
  // A42 section 19 (equal payouts of one source, 26.12.2026): what a bank line gets when several payouts of one source
  // have its amount. Human-only: it decides which payout, and so which sales, reach the books with the line.
  {
    key: 'settlement.equal_payouts',
    schema: { type: 'enum', values: ['pair', 'ask'] },
    default: 'pair',
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'A39', label: { en: 'Bank', 'de-CH': 'Bank' } },
    label: { en: 'Several payouts of the same amount', 'de-CH': 'Mehrere Auszahlungen mit gleichem Betrag' },
    description: {
      en: 'pair: TILL proposes the payout for each bank line in the order of their days where the book is sure (the payer is a known payer of the provider, no payout is left over before, nothing else of this amount is in the way), and asks you to pick where it is not. ask: with more than one payout to choose from you always pick. A payout one bank line took is never offered to a second one, and no booking rule books a line that waits for your pick.',
      'de-CH': 'pair: TILL schlägt für jede Bankzeile die Auszahlung in der Reihenfolge ihrer Tage vor, wo das Buch sicher ist (der Zahler ist ein bekannter Zahler des Anbieters, davor ist keine Auszahlung übrig, nichts anderes mit diesem Betrag steht im Weg), und lässt dich wählen, wo nicht. ask: Bei mehr als einer möglichen Auszahlung wählst du immer selbst. Eine Auszahlung, die eine Bankzeile bekommen hat, wird keiner zweiten angeboten, und keine Buchungsregel bucht eine Zeile, die auf deine Wahl wartet.',
    },
  },
  // A42 section 18 (26.12.2026): whether Pendenzen names money left on a clearing account a source gave up. It books
  // nothing: the entry that moves it is offered in the booking template and posted by a person. Default `show`:
  // the owner's pick of 26.12.2026 («A row that opens the booking template»).
  {
    key: 'settlement.clearing_left_pendenz',
    schema: { type: 'enum', values: ['show', 'book', 'account', 'hide'] },
    default: 'show',
    owningCapability: 'post',
    dialCapability: 'customize',
    area: { id: 'A39', label: { en: 'Bank', 'de-CH': 'Bank' } },
    label: { en: 'Money left on an old clearing account', 'de-CH': 'Rest auf altem Durchlaufkonto' },
    description: {
      en: 'show: Pendenzen names money a payment provider left on a clearing account you replaced, and opens the booking template where TILL offers the entry that moves it. book: the row in Pendenzen offers the entry itself. account: no Pendenz, the old account carries a mark in the chart of accounts that opens the entry. hide: it is shown in the booking template only. TILL never books it by itself.',
      'de-CH': 'show: Pendenzen nennt Geld, das ein Zahlungsanbieter auf einem ersetzten Durchlaufkonto zurückgelassen hat, und öffnet die Buchungsvorlage, in der TILL die Umbuchung anbietet. book: Die Zeile in Pendenzen bietet die Umbuchung selbst an. account: Keine Pendenz, das alte Konto trägt in den Konten ein Zeichen, das die Umbuchung öffnet. hide: Es steht nur in der Buchungsvorlage. TILL bucht es nie von selbst.',
    },
  },
  {
    key: 'settlement.payout_payers',
    schema: { type: 'string', maxLength: 2000 },
    default: '',
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'A39', label: { en: 'Bank', 'de-CH': 'Bank' } },
    label: { en: 'Payers of the payment providers', 'de-CH': 'Zahler der Zahlungsanbieter' },
    description: {
      en: 'The names or IBANs under which your payment providers pay out, separated by a semicolon. For one provider only, write system/processor=name. TILL also learns a payer by itself from the first payout you book from a bank line. Only a bank line of a known payer gets a payout proposed without your pick when several payouts have its amount.',
      'de-CH': 'Die Namen oder IBAN, unter denen deine Zahlungsanbieter auszahlen, getrennt durch Strichpunkt. Nur für einen Anbieter: system/processor=Name. TILL lernt einen Zahler auch selbst, sobald du die erste Auszahlung aus einer Bankzeile buchst. Nur eine Bankzeile eines bekannten Zahlers bekommt ohne deine Wahl eine Auszahlung vorgeschlagen, wenn mehrere Auszahlungen ihren Betrag haben.',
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
  // A42 §18: may a source clear on the account of a bank account? `refuse` (the default): it is nearly always the bank the
  // payouts arrive on, named by mistake, and every transfer off it would read as a payout. `allow`: a payment provider
  // whose own balance is kept as a bank account in TILL. Asked only when a clearing account is set or changed.
  {
    key: 'settlement.clearing_on_bank_account',
    schema: { type: 'enum', values: ['refuse', 'allow'] },
    default: 'refuse',
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'A39', label: { en: 'Bank', 'de-CH': 'Bank' } },
    label: { en: 'A bank account as clearing account', 'de-CH': 'Bankkonto als Durchlaufkonto' },
    description: {
      en: 'refuse: the account of a bank account is not taken as the clearing account of a payment provider. allow: it is, for a provider whose balance you keep as a bank account in TILL. What stands already stays.',
      'de-CH': 'refuse: Das Konto eines Bankkontos wird nicht als Durchlaufkonto eines Zahlungsanbieters angenommen. allow: Es wird angenommen, für einen Anbieter, dessen Guthaben du in TILL als Bankkonto führst. Was schon eingestellt ist, bleibt.',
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
    label: { en: 'Period when Turnover opens', 'de-CH': 'Zeitraum beim Öffnen von Umsatz' },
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
    label: { en: 'Payer for the agent', 'de-CH': 'Zahlende Person für den Agenten' },
    description: {
      en: "masked: the agent does not see the payer email and name of a settlement event, the text of its journal entry, the provider's own text for it in a payout, or any of these in the draft of an import. shown: the agent sees them like a person does.",
      'de-CH': 'masked: Der Agent sieht E-Mail und Name der zahlenden Person eines Abrechnungsereignisses nicht, auch nicht den Text der Buchung, den Text des Anbieters dazu in einer Auszahlung und all das im Vorschlag für einen Import. shown: Der Agent sieht alles wie eine Person.',
    },
  },
  // Security audit 12.2026 (S20, D319): whether an import that books each event itself (`transfer_only`) writes the payer
  // into the entry text; `payoutEntryText` never does. `omit` (the default, the owner's answer) | `name`. Human-only: it decides where personal data is written. Posted entries never change.
  {
    key: 'settlement.entry_text_payer',
    schema: { type: 'enum', values: ['omit', 'name'] },
    default: 'omit',
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'A39', label: { en: 'Bank', 'de-CH': 'Bank' } },
    label: { en: 'Payer in the entry text', 'de-CH': 'Zahlende Person im Buchungstext' },
    description: {
      en: 'Applies only where the turnover import books each event itself (Booking a processor payout = transfer_only). omit: the entry carries the text of the event; who paid stays with the event. name: the entry text also names who paid. An entry of a payout booked with its parts names the event ids, never who paid. Posted entries keep their text.',
      'de-CH': 'Gilt nur, wo der Umsatz-Import jedes Ereignis selbst bucht (Auszahlung eines Zahlungsanbieters buchen = transfer_only). omit: Die Buchung trägt den Text des Ereignisses; wer bezahlt hat, bleibt beim Ereignis. name: Der Buchungstext nennt auch die zahlende Person. Die Buchung einer Auszahlung mit ihren Teilen nennt die Nummern der Ereignisse, nie die zahlende Person. Bestehende Buchungen behalten ihren Text.',
    },
  },
  // S20, D319: whether an agent seat that may not see payers opens the Belege of settlement bookings (an invoice names its
  // buyer). `shown` (the default, the owner's answer) | `withheld` (content, file name and title). Human-only.
  {
    key: 'settlement.agent_sees_belege',
    schema: { type: 'enum', values: ['shown', 'withheld'] },
    default: 'shown',
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'A39', label: { en: 'Bank', 'de-CH': 'Bank' } },
    label: { en: 'Settlement receipts for the agent', 'de-CH': 'Belege der Abrechnung für den Agenten' },
    description: {
      en: 'shown: the agent opens the files attached to a settlement booking, although an invoice names its buyer. withheld: while the payer is hidden from the agent, it neither opens these files nor sees their names. Backups and exports the agent makes still contain them: to keep those from it too, set "Backup and export by the agent" to refuse.',
      'de-CH': 'shown: Der Agent öffnet die Dateien an einer Abrechnungsbuchung, obwohl eine Rechnung die Käuferin oder den Käufer nennt. withheld: Solange die zahlende Person für den Agenten verborgen ist, öffnet er diese Dateien nicht und sieht ihre Namen nicht. In Backups und Exporten des Agenten sind sie weiterhin enthalten: Wer auch das nicht will, stellt «Backup und Export durch den Agenten» auf Ablehnen.',
    },
  },
  // S20, D319: whether an agent seat that may not see payers copies a book that holds them (`create_backup`,
  // `export_workspace`): the copy names them in clear. `allow` (the default, the owner's answer) | `refuse`. Human-only.
  {
    key: 'settlement.agent_whole_book_copy',
    schema: { type: 'enum', values: ['allow', 'refuse'] },
    default: 'allow',
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'A39', label: { en: 'Bank', 'de-CH': 'Bank' } },
    label: { en: 'Backup and export by the agent', 'de-CH': 'Backup und Export durch den Agenten' },
    description: {
      en: 'refuse: while the payer is hidden from the agent, it cannot back up or export a book with settlement events; an export of tables without payers still works. allow: the agent makes these copies, payers included.',
      'de-CH': 'refuse: Solange die zahlende Person für den Agenten verborgen ist, kann er ein Buch mit Abrechnungsereignissen weder sichern noch exportieren; ein Export von Tabellen ohne Zahlende geht weiterhin. allow: Der Agent erstellt diese Kopien, mit den Zahlenden.',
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
  // A19 US-A19.7 (bk-li-laststmt): a Pendenz when the newest statement of a bank account is older than so many days.
  // Read by `banking/accountBalances.ts`; the same day count stands on every row of `bank_account_balances`.
  {
    key: 'bank.statement_max_age_days',
    schema: { type: 'integer', min: 0, max: 366, unit: 'days' },
    default: 0,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'A19', label: { en: 'Bank accounts', 'de-CH': 'Bankkonten' } },
    label: {
      en: 'Remind when a bank statement is missing',
      'de-CH': 'Erinnern, wenn ein Bankauszug fehlt',
    },
    description: {
      en: 'Days after which the newest statement of a bank account counts as old and TILL adds a Pendenz. 0 (default): no reminder. Some banks send a statement only when something moved: choose more days for a quiet account.',
      'de-CH': 'Tage, nach denen der neuste Auszug eines Bankkontos als alt gilt und TILL eine Pendenz anlegt. 0 (Standard): keine Erinnerung. Manche Banken schicken nur dann einen Auszug, wenn sich etwas bewegt hat: Wähl für ein ruhiges Konto mehr Tage.',
    },
  },
  // A22 US-A22.8 (row ku-en-window): how far a daily rate reaches (`fx/rates.ts` `maxRateAgeDays`). 31 is the ceiling because
  // the check whether a rate is still unused (`fx/correctRate.ts`) looks 31 days on. A closing rate stays at seven at most.
  {
    key: 'fx.rate_max_age_days',
    schema: { type: 'integer', min: 0, max: 31, unit: 'days' },
    default: 7,
    owningCapability: 'post',
    dialCapability: 'post',
    area: { id: 'A22', label: { en: 'Exchange rates', 'de-CH': 'Wechselkurse' } },
    label: { en: 'How old an exchange rate may be', 'de-CH': 'Wie alt ein Wechselkurs sein darf' },
    description: {
      en: 'Days a daily rate still counts after its own day. 7 (default) covers weekends and public holidays. 0: every booking needs the rate of its own day. An older rate is refused, never used. A monthly rate counts for its month either way, and the rate at a period end is never older than 7 days.',
      'de-CH': 'Tage, die ein Tageskurs nach seinem Tag noch gilt. 7 (Standard) reicht über Wochenenden und Feiertage. 0: Jede Buchung braucht den Kurs ihres Tages. Ein älterer Kurs wird abgelehnt, nie verwendet. Ein Monatsmittelkurs gilt so oder so für seinen Monat, und der Kurs am Ende einer Periode ist nie älter als 7 Tage.',
    },
  },
  // A22 US-A22.9 (rows ku-im-service, ku-im-here): TILL asks for the published rates itself (`fx/rateLoad.ts`). Off by default,
  // because a request leaves the machine. Human-only, like every setting that opens a connection.
  {
    key: 'fx.rates_load',
    schema: { type: 'enum', values: ['off', 'on_request', 'daily'] },
    default: 'off',
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'A22', label: { en: 'Exchange rates', 'de-CH': 'Wechselkurse' } },
    label: { en: 'Load exchange rates', 'de-CH': 'Wechselkurse laden' },
    description: {
      en: 'off (default): TILL asks nobody for rates. on_request: TILL asks the federal customs office when you or your agent ask it to. daily: also once a day while TILL is running. Only the public address is asked, nothing from your books goes out. A day that has a rate keeps it.',
      'de-CH': 'off (Standard): TILL fragt niemanden nach Kursen. on_request: TILL fragt beim Bundesamt für Zoll nach, wenn du oder dein Agent es auslöst. daily: zusätzlich einmal am Tag, solange TILL läuft. Gefragt wird nur die öffentliche Adresse, aus deinen Büchern geht nichts hinaus. Ein Tag mit einem Kurs behält ihn.',
    },
  },
  {
    key: 'fx.rates_load_time',
    schema: { type: 'string', maxLength: 5 },
    default: '07:00',
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'A22', label: { en: 'Exchange rates', 'de-CH': 'Wechselkurse' } },
    label: { en: 'Time of the daily load', 'de-CH': 'Uhrzeit des täglichen Ladens' },
    description: {
      en: 'From when on TILL loads the rates each day, Swiss time (07:00 by default). If TILL is not running then, it loads as soon as it runs. Counts only when rates are loaded daily.',
      'de-CH': 'Ab wann TILL die Kurse jeden Tag lädt, Schweizer Zeit (Standard 07:00). Läuft TILL dann nicht, lädt es, sobald es läuft. Gilt nur, wenn die Kurse täglich geladen werden.',
    },
  },
  {
    key: 'fx.rates_load_currencies',
    schema: { type: 'string', maxLength: 200 },
    default: '',
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'A22', label: { en: 'Exchange rates', 'de-CH': 'Wechselkurse' } },
    label: { en: 'Currencies to load', 'de-CH': 'Welche Währungen geladen werden' },
    description: {
      en: 'Empty (default): the currencies your bank accounts, cash registers, documents, supplier bills and orders use. Or name them, with a comma between them, for example EUR, USD.',
      'de-CH': 'Leer (Standard): die Währungen, die deine Bankkonten, Kassen, Belege, Lieferantenrechnungen und Bestellungen verwenden. Oder nenne sie, mit Komma getrennt, zum Beispiel EUR, USD.',
    },
  },
  // A19 US-A19.9 (bk-pr-notice): the owners hear when the company's own bank data changes (`banking/ownIbanNotice.ts`).
  // U3 pin at generation 52: a book from before keeps `off`.
  {
    key: 'bank.own_iban_notice',
    schema: { type: 'enum', values: ['off', 'owners'] },
    default: 'owners',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    humanOnly: true,
    area: { id: 'A19', label: { en: 'Bank accounts', 'de-CH': 'Bankkonten' } },
    label: { en: 'Message when your own IBAN changes', 'de-CH': 'Meldung, wenn sich deine eigene IBAN ändert' },
    description: {
      en: 'owners (default): every owner gets a message when the IBAN of a bank account or of the company changes, or when a further bank account is added or comes back from the archive. Whoever did it by hand gets none, and nobody can mute it alone. off: no message; the old and the new number stay in the history either way.',
      'de-CH': 'owners (Standard): Alle Inhaber erhalten eine Meldung, wenn die IBAN eines Bankkontos oder der Firma ändert oder ein weiteres Bankkonto dazukommt oder aus dem Archiv zurückkehrt. Wer es selbst gemacht hat, erhält keine, und niemand kann sie einzeln stummschalten. off: keine Meldung; die alte und die neue Nummer bleiben so oder so im Verlauf.',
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
  // A39 §22 (bk-us-transit): a transfer between two own accounts booked on two days.
  {
    key: 'bank.transfer_account',
    schema: { type: 'string', maxLength: 10 },
    default: '',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'A39', label: { en: 'Bank', 'de-CH': 'Bank' } },
    label: { en: 'Account for money on its way between your own accounts', 'de-CH': 'Konto für Geld unterwegs zwischen deinen Konten' },
    description: {
      en: 'Empty (default): a transfer between two of your bank accounts is one entry. Or the number of an asset account of its own, for example 1091: then each bank line is offered onto it, on its own day, and what left one bank and has not reached the other stands there. Between two currencies the difference of the rate stays on it until you book it out. An account TILL has no bank lines of is booked directly, as before.',
      'de-CH': 'Leer (Standard): Ein Übertrag zwischen zwei deiner Bankkonten ist eine einzige Buchung. Oder die Nummer eines eigenen Aktivkontos, zum Beispiel 1091: Dann schlägt TILL jede Bankzeile an ihrem Tag auf dieses Konto vor, und was die eine Bank verlassen und die andere noch nicht erreicht hat, steht dort. Zwischen zwei Währungen bleibt die Kursdifferenz darauf, bis du sie ausbuchst. Ein Konto, von dem TILL keine Bankzeilen hat, wird wie bisher direkt gebucht.',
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
      en: 'The account number bank charges are booked to: the fee of a card payment, a fee the payer\'s bank deducted from an incoming payment (US-A14.13), and what your bank charged for a payment to a supplier. Empty: 6940 Bankspesen if the chart has it, else 6900 Finanzaufwand. A number a bank line cannot be booked to (the bank account itself, for one) is passed over the same way.',
      'de-CH': 'Die Kontonummer für Bankspesen: die Gebühr einer Kartenzahlung, eine Gebühr, die die Bank des Zahlers von einer eingehenden Zahlung abgezogen hat (US-A14.13), und die Spesen deiner Bank für eine Zahlung an einen Lieferanten. Leer: 6940 Bankspesen, falls dein Kontenplan es hat, sonst 6900 Finanzaufwand. Eine Nummer, auf die keine Bankzeile gebucht werden kann (etwa das Bankkonto selbst), übergeht TILL ebenso.',
    },
  },
  // D342 (bills-fee): whether a supplier payment may carry the charge our own bank took for it.
  {
    key: 'payments.supplier_bank_charge',
    schema: { type: 'enum', values: ['off', 'book'] },
    default: 'off',
    owningCapability: 'pay',
    dialCapability: 'pay',
    humanOnly: true,
    area: { id: 'A14', label: { en: 'Payments', 'de-CH': 'Zahlungen' } },
    label: { en: "Our bank's charge with a supplier payment", 'de-CH': 'Spesen deiner Bank bei einer Zahlung an Lieferanten' },
    description: {
      en: 'off (default): a payment to a supplier holds only what the supplier gets; a charge of your bank is booked on its own. book: the payment also takes the charge, booked without VAT on the account for bank charges. The bill is settled by what the supplier got.',
      'de-CH': 'off (Standard): Eine Zahlung an einen Lieferanten enthält nur, was er erhält; Spesen deiner Bank buchst du für sich. book: Die Zahlung nimmt auch die Spesen auf und bucht sie ohne MWST auf das Konto für Bankspesen. Beglichen ist, was der Lieferant erhalten hat.',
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
  // US-A14.25 (the owner, 23.12.2026; paper critic the same day): paying a customer back more than they have with us.
  // `warn` (default, no pin: it refuses nothing that booked yesterday) shows the figure at the row, in the form and at the
  // last press; `reason` asks why before it books. The owner's third strength, a second person, is a step of its own and
  // is not listed until it exists: a value that behaves like `reason` would promise a control that is not there.
  {
    key: 'payments.refund_over_credit',
    schema: { type: 'enum', values: ['warn', 'reason'] },
    default: 'warn',
    owningCapability: 'manage_settings',
    dialCapability: 'pay',
    humanOnly: true,
    area: { id: 'A14', label: { en: 'Payments', 'de-CH': 'Zahlungen' } },
    label: { en: 'Paying back more than the credit', 'de-CH': 'Mehr auszahlen als das Guthaben' },
    description: {
      en: 'When a customer is paid back more than they have with you (credit notes and unallocated money, less money already paid back and invoices that are due). warn: TILL shows how much is too much and books (default). reason: it books only with a reason, which stays on the payment. A payment booked from a bank line never asks, because the money has already left: the bank page shows how much is too much.',
      'de-CH': 'Wenn ein Kunde mehr zurückbekommt, als er bei dir guthat (Gutschriften und nicht zugeordnetes Geld, abzüglich schon Zurückbezahltem und fälliger Rechnungen). warn: TILL zeigt, wie viel zu viel ist, und bucht (Standard). reason: Es bucht nur mit einem Grund, der auf der Zahlung bleibt. Eine Zahlung aus einer Bankzeile fragt nie, denn das Geld ist schon weg: Die Bankseite zeigt, wie viel zu viel ist.',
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
  // VAT benchmark of 26.12.2026, V1: where the net of a CUSTOMER's Skonto books, the twin of `payments.write_off_account`.
  // `auto` (the default): 3800, except under Saldo where the Tätigkeiten are attributed by account (the sale's own revenue
  // account, so the reduction lands on the Tätigkeit it was declared on). It changes where money is booked: `post`, human-only.
  {
    key: 'payments.skonto_account',
    schema: { type: 'enum', values: ['auto', 'discount_account', 'revenue_account'] },
    default: 'auto',
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'A14', label: { en: 'Payments', 'de-CH': 'Zahlungen' } },
    label: { en: 'Account for a customer\'s Skonto', 'de-CH': 'Konto für das Skonto eines Kunden' },
    description: {
      en: 'auto (default): 3800 Rabatte, Skonti und Gutschriften, or the sale\'s revenue account where the Saldo Tätigkeiten are attributed by account. discount_account: always 3800. revenue_account: always the sale\'s revenue account. The VAT of the Skonto is corrected either way. Where the Tätigkeiten are attributed by account, a Skonto that would land in another Tätigkeit than its sale is asked about, never booked.',
      'de-CH': 'auto (Standard): 3800 Rabatte, Skonti und Gutschriften, oder das Ertragskonto des Verkaufs, wo die Saldo-Tätigkeiten über die Konten zugeordnet sind. discount_account: immer 3800. revenue_account: immer das Ertragskonto des Verkaufs. Die MWST des Skontos wird in jedem Fall korrigiert. Wo die Tätigkeiten über die Konten zugeordnet sind, fragt TILL nach, statt ein Skonto in einer anderen Tätigkeit als der des Verkaufs zu buchen.',
    },
  },
  // VAT benchmark of 26.12.2026, N41 (driver's ruling): a customer's Skonto on an invoice whose lines were taxed at two rates of
  // one code (Leistungsdaten on both sides of a rate change). `split` (the default): each line at its own rate. `refuse`:
  // book nothing, as with several tax codes. It changes what is booked: `post`, human-only.
  {
    key: 'payments.skonto_rate_eras',
    schema: { type: 'enum', values: ['split', 'refuse'] },
    default: 'split',
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'A14', label: { en: 'Payments', 'de-CH': 'Zahlungen' } },
    label: { en: 'Skonto across a VAT rate change', 'de-CH': 'Skonto über einen MWST-Satzwechsel' },
    description: {
      en: 'What happens when a customer takes a Skonto on an invoice with services from before and after a VAT rate change. split (default): the Skonto is shared over the lines by what is left of them, and each share takes VAT back at the rate its line was taxed with. refuse: the payment with the Skonto is refused; take it without the Skonto and book the reduction by hand.',
      'de-CH': 'Was geschieht, wenn eine Kundin ein Skonto auf einer Rechnung mit Leistungen vor und nach einem MWST-Satzwechsel abzieht. split (Standard): Das Skonto wird nach dem Restbetrag der Zeilen aufgeteilt, und jeder Teil korrigiert die MWST zum Satz seiner Zeile. refuse: Die Zahlung mit Skonto wird abgelehnt; erfasse sie ohne Skonto und buche die Minderung von Hand.',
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
  // N37 of the VAT benchmark (26.12.2026): a credit note on an invoice a customer deducted a Skonto from.
  {
    key: 'payments.credit_after_skonto',
    schema: { type: 'enum', values: ['reduce', 'refuse'] },
    default: 'reduce',
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'A14', label: { en: 'Payments', 'de-CH': 'Zahlungen' } },
    label: { en: 'Credit note after a Skonto', 'de-CH': 'Gutschrift nach einem Skonto' },
    description: {
      en: 'reduce (default): a line that is credited whole gives back what the Skonto left of it, so its VAT is lowered once. refuse: a credit note waits until the payment with the Skonto is reversed.',
      'de-CH': 'reduce (Standard): Wird eine Position ganz gutgeschrieben, dann mit dem Betrag, der nach dem Skonto übrig ist. So sinkt die MWST nur einmal. refuse: Eine Gutschrift wartet, bis die Zahlung mit dem Skonto storniert ist.',
    },
  },
  // W23, W25 (US-A14.30): the write-off or the Skonto of an invoice taken over gives back VAT that was reported before TILL. `ask` (the
  // default) wants the answer on each one above the small-difference limit; `as_invoiced` is one answer for all, measured
  // each time; `not_asked` books what TILL's own method gives. It decides what the correction posts: `post`, human-only.
  {
    key: 'payments.taken_over_vat_reported',
    schema: { type: 'enum', values: ['ask', 'as_invoiced', 'not_asked'] },
    default: 'ask',
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'A14', label: { en: 'Payments', 'de-CH': 'Zahlungen' } },
    label: { en: 'VAT on a write-off or discount of an invoice taken over', 'de-CH': 'MWST bei Ausbuchung oder Skonto auf übernommenen Rechnungen' },
    description: {
      en: 'ask (default): before a write-off or a discount gives VAT back, TILL asks how the VAT of the invoice was reported before TILL. as_invoiced: it was always reported as it stands on the invoice, and TILL checks each time that its own VAT return gives back the same. not_asked: TILL gives back the VAT by its own method, without a question.',
      'de-CH': 'ask (Standard): Bevor eine Ausbuchung oder ein Skonto MWST zurückgibt, fragt TILL, wie die MWST der Rechnung vor TILL abgerechnet wurde. as_invoiced: Sie wurde immer so abgerechnet, wie sie auf der Rechnung steht, und TILL prüft jedes Mal, ob die eigene MWST-Abrechnung gleich viel zurückgibt. not_asked: TILL gibt die MWST nach der eigenen Methode zurück, ohne Frage.',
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
      en: 'fixed: the prepayment stands in the book currency at the rate it was paid at and is never revalued. foreign: it is held in the account currency and revalued at the period end.',
      'de-CH': 'fixed: Die Anzahlung steht in der Buchungswährung zum Kurs, zu dem sie bezahlt wurde, und wird nie neu bewertet. foreign: Sie bleibt in der Kontowährung und wird am Periodenende neu bewertet.',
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
  // N04, a typed ceiling (24.12.2026, the owner's pick C): the person who switches a rule on may type any limit; the stricter
  // book keeps them within what the rule earned, or had before a restore.
  {
    key: 'rules.autobook_typed_ceiling',
    schema: { type: 'enum', values: ['any', 'up_to_earned'] },
    default: 'any',
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'N04', label: { en: 'Autopilot', 'de-CH': 'Autopilot' } },
    label: { en: 'Your own ceiling when switching a rule on', 'de-CH': 'Eigene Grenze beim Einschalten einer Regel' },
    description: {
      en: 'When you switch a rule on, you may type how much it books on its own for one line. Any amount, or at most the ceiling the rule has earned (or had before a restore).',
      'de-CH': 'Beim Einschalten einer Regel kannst du selbst eingeben, bis zu welchem Betrag sie eine Zeile allein bucht: jeder Betrag, oder höchstens die Grenze, die sich die Regel verdient hat (oder vor einer Wiederherstellung hatte).',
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
  // C00 US-C00.40 (row sales-tmpl): the template a new customer takes when `create_contact` names none. Empty (default):
  // none, so a new contact is what the caller says. It holds an id of this company, so it stays with the book. Owned and
  // drafted by `issue`, as the currency above: its terms decide when an invoice falls due.
  {
    key: 'contacts.default_template',
    schema: { type: 'string', maxLength: 200 },
    default: '',
    owningCapability: 'issue',
    dialCapability: 'issue',
    portable: 'book',
    area: { id: 'C00', label: { en: 'Contacts', 'de-CH': 'Kontakte' } },
    label: { en: 'Template for new customers', 'de-CH': 'Vorlage für neue Kunden' },
    description: {
      en: 'Empty (default): a new customer has only the values you give. The id of a template (contact_templates): a new customer without a template of their own takes its terms, currency, language and segments. A value you state wins. Suppliers, imports and employees never take it, and contacts that exist never change. settings_reset takes it away again.',
      'de-CH': 'Leer (Standard): Ein neuer Kunde hat nur die Werte, die du angibst. Mit einer Vorlage übernimmt jeder neue Kunde ihre Zahlungsfrist, Währung, Sprache und Segmente. Was du selbst angibst, geht vor. Lieferanten, Importe und Mitarbeitende nehmen sie nie, und bestehende Kontakte ändern sich nicht.',
    },
  },
  // D343 (C00 US-C00.34 to US-C00.38): may this customer still order. Every default is the book before: nobody is blocked,
  // paused or limited until somebody says so, and both notices are off. MONEY PATH: they refuse or let through a sale, so
  // a person sets them (`core/sales/customerStanding.ts`).
  {
    key: 'contacts.override_standing',
    schema: { type: 'enum', values: ['with_reason', 'person', 'never'] },
    default: 'with_reason',
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'C00', label: { en: 'Contacts', 'de-CH': 'Kontakte' } },
    label: { en: 'Past a block or a pause', 'de-CH': 'Trotz Sperre oder Pause' },
    description: {
      en: 'with_reason (default): a new document for a blocked, paused or no longer active customer needs a reason, and it is kept. person: only a person may give that reason, never an agent or a rule. never: no reason helps, lift the block first.',
      'de-CH': 'with_reason (Standard): Ein neuer Beleg für einen gesperrten, pausierten oder nicht mehr aktiven Kunden braucht einen Grund, und er wird festgehalten. person: Nur eine Person darf ihn geben, nie ein Agent oder eine Regel. never: Kein Grund hilft, hebe zuerst die Sperre auf.',
    },
  },
  // The owner's pick «In der Tabelle» (25.12.2026, story O6): the reason past a block is one pick from this list. The words
  // a person picks are kept as the reason; the list itself decides nothing about money.
  {
    key: 'contacts.override_reasons',
    schema: { type: 'string', maxLength: 500 },
    default: 'payment_on_the_way, pays_in_advance, agreed',
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    area: { id: 'C00', label: { en: 'Contacts', 'de-CH': 'Kontakte' } },
    label: { en: 'Reasons past a block or a pause', 'de-CH': 'Gründe trotz Sperre oder Pause' },
    description: {
      en: 'The reasons offered when a document is made for a blocked or paused customer all the same, separated by commas. Default: payment_on_the_way, pays_in_advance, agreed. A word of your own is offered as written.',
      'de-CH': 'Die Gründe zur Auswahl, wenn ein Beleg für einen gesperrten oder pausierten Kunden trotzdem entsteht, durch Kommas getrennt. Standard: payment_on_the_way, pays_in_advance, agreed. Ein eigenes Wort wird so angeboten, wie es dasteht.',
    },
  },
  // Two first offers of the open items line (owner's rule D172, 26.12.2026; the third, `open_items.more_time_days`,
  // stands with the receivables): what the page offers first is the company's choice. Neither decides anything by itself: another day, another reach stay one pick away, and the
  // engine judges every act as before.
  {
    key: 'contacts.pause_until',
    schema: { type: 'enum', values: ['end_of_month', 'end_of_next_month', 'days_30', 'days_90'] },
    default: 'end_of_next_month',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'C00', label: { en: 'Contacts', 'de-CH': 'Kontakte' } },
    label: { en: 'A pause runs until', 'de-CH': 'Eine Pause läuft bis' },
    description: {
      en: 'The day first offered when a customer gets no orders for a while: the end of this month, the end of next month (default), or 30 or 90 days from today. Another day can always be picked.',
      'de-CH': 'Der Tag, der zuerst angeboten wird, wenn ein Kunde eine Zeit lang keine Aufträge bekommt: Ende dieses Monats, Ende des nächsten Monats (Standard) oder 30 oder 90 Tage ab heute. Ein anderer Tag lässt sich immer wählen.',
    },
  },
  {
    key: 'contacts.block_scope',
    schema: { type: 'enum', values: ['all', 'orders', 'invoices'] },
    default: 'all',
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    // Like its neighbour `contacts.block_reach`: an agent never narrows what a block stops. A person does.
    humanOnly: true,
    area: { id: 'C00', label: { en: 'Contacts', 'de-CH': 'Kontakte' } },
    // What a block stops is what may be sold and invoiced to a customer: reviewed with the money path.
    moneyPath: true,
    label: { en: 'A block from the open items stops', 'de-CH': 'Eine Sperre aus den offenen Posten hält an' },
    description: {
      en: 'What a block set from the open items line stops: new quotes, orders and invoices (all, the default), new orders only (orders), or new orders and invoices (invoices). A block that is already wider is never narrowed from that line.',
      'de-CH': 'Was eine Sperre aus der Zeile der offenen Posten anhält: neue Offerten, Aufträge und Rechnungen (all, Standard), nur neue Aufträge (orders) oder neue Aufträge und Rechnungen (invoices). Eine Sperre, die schon mehr anhält, wird aus dieser Zeile nie enger.',
    },
  },
  {
    key: 'contacts.block_reach',
    schema: { type: 'enum', values: ['new_and_drafts', 'new_only'] },
    default: 'new_and_drafts',
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'C00', label: { en: 'Contacts', 'de-CH': 'Kontakte' } },
    label: { en: 'What a block reaches', 'de-CH': 'Was eine Sperre erfasst' },
    description: {
      en: 'new_and_drafts (default): a block stops new documents, and drafts written before it when they are issued or confirmed. new_only: a draft from before the block goes out as usual.',
      'de-CH': 'new_and_drafts (Standard): Eine Sperre hält neue Belege auf, und Entwürfe von vorher beim Ausstellen oder Bestätigen. new_only: Ein Entwurf von vor der Sperre geht wie gewohnt hinaus.',
    },
  },
  {
    key: 'contacts.late_notice',
    schema: { type: 'enum', values: ['off', 'warn', 'reason'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'C00', label: { en: 'Contacts', 'de-CH': 'Kontakte' } },
    label: { en: 'New document for a late customer', 'de-CH': 'Neuer Beleg für einen säumigen Kunden' },
    description: {
      en: 'off (default): nothing is said. warn: a new quote, order or invoice says how many invoices are overdue and since when. reason: it also asks for a reason first.',
      'de-CH': 'off (Standard): Es wird nichts gesagt. warn: Eine neue Offerte, ein neuer Auftrag oder eine neue Rechnung sagt, wie viele Rechnungen überfällig sind und seit wann. reason: Es braucht dazu zuerst einen Grund.',
    },
  },
  {
    key: 'contacts.late_after_days',
    schema: { type: 'integer', min: 0, max: 365, unit: 'days' },
    default: 0,
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'C00', label: { en: 'Contacts', 'de-CH': 'Kontakte' } },
    label: { en: 'Days overdue before a customer is late', 'de-CH': 'Tage überfällig, bis ein Kunde säumig ist' },
    description: {
      en: '0 (default): one day after the due date. A higher number of days leaves short delays out.',
      'de-CH': '0 (Standard): einen Tag nach der Fälligkeit. Eine höhere Zahl lässt kurze Verspätungen weg.',
    },
  },
  {
    key: 'contacts.limit_notice',
    schema: { type: 'enum', values: ['off', 'warn', 'reason'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'C00', label: { en: 'Contacts', 'de-CH': 'Kontakte' } },
    label: { en: 'Over the credit limit', 'de-CH': 'Über der Kreditlimite' },
    description: {
      en: 'off (default): a limit is only shown. warn: a new or issued document that takes the customer over the limit says so. reason: it also asks for a reason first.',
      'de-CH': 'off (Standard): Eine Limite wird nur angezeigt. warn: Ein neuer oder ausgestellter Beleg, der den Kunden über die Limite bringt, sagt es. reason: Es braucht dazu zuerst einen Grund.',
    },
  },
  {
    key: 'contacts.limit_approval',
    schema: { type: 'enum', values: ['off', 'by_other'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'C00', label: { en: 'Contacts', 'de-CH': 'Kontakte' } },
    label: { en: 'Higher credit limit checked by a second person', 'de-CH': 'Höhere Kreditlimite prüft eine zweite Person' },
    description: {
      en: 'off (default): a limit is in force when it is entered. by_other: a higher limit waits until another person agrees; until then the old one stays in force. A lower one always counts at once.',
      'de-CH': 'off (Standard): Eine Limite gilt, sobald sie erfasst ist. by_other: Eine höhere Limite wartet, bis eine andere Person zustimmt; bis dahin gilt die alte. Eine tiefere gilt immer sofort.',
    },
  },
  // C00 US-C00.10 defect 3: a row of a contact file that looks like a known contact (same email, UID, or name and
  // postcode). `review` (default, as before): it is not made and comes back in `duplicates[]`. `import`: it is made and
  // named in `importedAnyway[]`. `contacts_import.resolutions` says otherwise for single rows. Owned by
  // `manage_master_data`, the right the import asks.
  {
    key: 'contacts.import_duplicate',
    schema: { type: 'enum', values: ['review', 'import'] },
    default: 'review',
    owningCapability: 'manage_master_data',
    dialCapability: 'customize',
    area: { id: 'C00', label: { en: 'Contacts', 'de-CH': 'Kontakte' } },
    label: { en: 'A row that looks like a known contact', 'de-CH': 'Eine Zeile, die einem bekannten Kontakt gleicht' },
    description: {
      en: 'review (default): when you import contacts, a row with the same email, UID, or name and postcode as a known contact is not created and is named in the result. import: it is created as a second contact. For a single row, whoever imports can say otherwise. The same holds when you take data over from another program.',
      'de-CH': 'review (Standard): Beim Import wird eine Zeile mit gleicher E-Mail, UID oder gleichem Namen und gleicher Postleitzahl wie ein bekannter Kontakt nicht angelegt und im Ergebnis genannt. import: Sie wird als zweiter Kontakt angelegt. Für eine einzelne Zeile kann es beim Import anders bestimmt werden. Dasselbe gilt, wenn du Daten aus einem anderen Programm übernimmst.',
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
  // US-A12.39 (row use-period-range): what an invoice line of a Serie states as its service period.
  {
    key: 'recurring.line_service_period',
    schema: { type: 'enum', values: ['first_day', 'from_to'] },
    default: 'first_day',
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'A12', label: { en: 'Recurring invoices', 'de-CH': 'Serienrechnungen' } },
    label: { en: 'Service period of a recurring line', 'de-CH': 'Leistungszeitraum einer Serienposition' },
    description: {
      en: 'first_day (default): a line states the first day of its period. from_to: it states the first and the last day, so the invoice shows both and a period in which its VAT rate changes is not billed until a person splits it.',
      'de-CH': 'first_day (Standard): Eine Position nennt den ersten Tag ihrer Periode. from_to: Sie nennt den ersten und den letzten Tag. Die Rechnung zeigt beide, und eine Periode, in der sich ihr MWST-Satz ändert, wird nicht verrechnet, bis jemand sie teilt.',
    },
  },
  // US-A12.31 (row cust-renewal; off): the notice before a yearly or longer run.
  {
    key: 'recurring.renewal_notice_days',
    schema: { type: 'integer', min: 0, max: 365 },
    default: 0,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'A12', label: { en: 'Recurring invoices', 'de-CH': 'Serienrechnungen' } },
    label: { en: 'Days of notice before a yearly invoice', 'de-CH': 'Tage Vorlauf vor einer Jahresrechnung' },
    description: {
      en: '0 (default): no notice. A number: that many days before a Serie bills a period of a year or longer, it shows under Pendenzen and the automation event recurring.renewal_soon fires once, so a rule can tell the customer.',
      'de-CH': '0 (Standard): kein Hinweis. Eine Zahl: So viele Tage, bevor eine Serie ein Jahr oder länger verrechnet, erscheint sie unter Pendenzen, und das Ereignis recurring.renewal_soon wird einmal ausgelöst, damit eine Regel den Kunden informieren kann.',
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
    runtime: true,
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
  // Journal of 22.12.2026: when a booking without a receipt says so (the amber clip, `receipt.state = missing` on
  // `list_journal`). A company's own rule, so it lives here and not in a person's view.
  {
    key: 'ledger.receipt_expected',
    schema: { type: 'enum', values: ['purchases', 'all', 'off'] },
    default: 'purchases',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'A02', label: { en: 'Journal', 'de-CH': 'Journal' } },
    label: { en: 'Mark a missing receipt', 'de-CH': 'Fehlenden Beleg kennzeichnen' },
    description: {
      en: 'purchases (default): a booking on an expense account without a file is marked, unless the bank statement is that account\'s receipt. all: every booking without a file, except payments, wages and what TILL computes itself. Reversals and the bookings they take back only where "Complete without a file" asks for one. off: nothing is marked.',
      'de-CH': 'purchases (Standard): Eine Buchung auf ein Aufwandkonto ohne Datei wird gekennzeichnet, ausser der Kontoauszug ist der Beleg dieses Kontos. all: jede Buchung ohne Datei, ausser Zahlungen, Löhne und was TILL selbst rechnet. Stornos und stornierte Buchungen nur, wenn «Ohne Datei belegt» für sie eine Datei verlangt. off: Nichts wird gekennzeichnet.',
    },
  },
  // The one rule «does this booking have its receipt» (23.12.2026, `files/entryReceipts.ts`): what stands as a receipt
  // although no file hangs on it. The Journal and the MWST period check read it; the bank statement has its own switch
  // per account (`account.statement_is_voucher`).
  {
    key: 'ledger.receipt_without_file',
    schema: { type: 'enum', values: ['documents_and_reversals', 'documents', 'none'] },
    default: 'documents_and_reversals',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'A02', label: { en: 'Journal', 'de-CH': 'Journal' } },
    label: { en: 'Complete without a file', 'de-CH': 'Ohne Datei belegt' },
    description: {
      en: 'documents_and_reversals (default): an invoice or credit note TILL issued is its own receipt, and a booking and its reversal in the same period need none. A reversal in another period needs what the booking it takes back needs. documents: only your own invoices and credit notes; a reversal and the booking it takes back need a file. none: these bookings need a file too. Applies to the Journal, to the check before filing the MWST return and to «Booked by the agent».',
      'de-CH': 'documents_and_reversals (Standard): Eine Rechnung oder Gutschrift aus TILL ist ihr eigener Beleg, und eine Buchung und ihr Storno in derselben Periode brauchen keinen. Ein Storno in einer anderen Periode braucht, was die stornierte Buchung braucht. documents: nur eigene Rechnungen und Gutschriften; ein Storno und die stornierte Buchung brauchen eine Datei. none: Auch diese Buchungen brauchen eine Datei. Gilt für das Journal, die Prüfung vor dem Einreichen der MWST-Abrechnung und «Vom Agenten gebucht».',
    },
  },
  // A02 fix-reverse-early (23.12.2026): a Storno before the booking it undoes. Without a day it takes the later of today and
  // the booking's own day whatever this says.
  {
    key: 'ledger.reverse_before_entry',
    schema: { type: 'enum', values: ['refuse', 'allow'] },
    default: 'refuse',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    area: { id: 'A02', label: { en: 'Journal', 'de-CH': 'Journal' } },
    label: { en: 'Reversal dated before the entry', 'de-CH': 'Storno vor dem Buchungstag' },
    description: {
      en: 'For an entry reversed in the Journal. refuse (default): the reversal cannot be dated before the entry, because until that day the books do not hold it. allow: any day in an open period. A bill, a payment and everything else cancelled where it was made follows the day chosen there.',
      'de-CH': 'Für eine Buchung, die im Journal storniert wird. refuse (Standard): Der Storno kann nicht vor der Buchung liegen, denn bis zu diesem Tag steht sie nicht in den Büchern. allow: jeder Tag in einer offenen Periode. Eine Rechnung, eine Zahlung und alles, was dort storniert wird, wo es entstand, folgt dem Tag, der dort gilt.',
    },
  },
  // A02 act-draft-two (23.12.2026): how a change of a stored draft proves that it was made from what the draft holds
  // now. No value lets a change named with an older version through; the setting decides who must name one at all.
  {
    key: 'ledger.draft_check',
    schema: { type: 'enum', values: ['others', 'always'] },
    default: 'others',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    area: { id: 'A02', label: { en: 'Journal', 'de-CH': 'Journal' } },
    label: { en: 'Changing a draft', 'de-CH': 'Entwurf ändern' },
    description: {
      en: 'others (default): a draft somebody else wrote last is changed, booked or deleted only by naming the version that was read. always: the same for your own drafts, for example where several agents work under one seat. The Studio always names it.',
      'de-CH': 'others (Standard): Ein Entwurf, den zuletzt jemand anderes geschrieben hat, wird nur geändert, gebucht oder gelöscht, wenn der gelesene Stand genannt ist. always: dasselbe auch für eigene Entwürfe, zum Beispiel wenn mehrere Agenten unter einem Zugang arbeiten. Das Studio nennt den Stand immer.',
    },
  },
  // A00, company profile (owner pick of 23.12.2026): how a typed UID is judged, and whether the name on invoices moves
  // with the company name while the two are the same.
  {
    key: 'company.uid_check',
    schema: { type: 'enum', values: ['check_digit', 'shape'] },
    default: 'check_digit',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'A00', label: { en: 'Company profile', 'de-CH': 'Firmenprofil' } },
    label: { en: 'Checking the UID', 'de-CH': 'UID prüfen' },
    description: {
      en: 'check_digit (default): a UID whose last digit does not fit the first eight is refused, a swapped digit included. shape: only the form CHE-000.000.000 is asked for. A UID already stored is never touched.',
      'de-CH': 'check_digit (Standard): Eine UID, deren letzte Ziffer nicht zu den ersten acht passt, wird abgelehnt, auch bei vertauschten Ziffern. shape: Es zählt nur die Form CHE-000.000.000. Eine gespeicherte UID wird nie angefasst.',
    },
  },
  {
    key: 'company.invoice_name_follows',
    schema: { type: 'boolean' },
    default: true,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'A00', label: { en: 'Company profile', 'de-CH': 'Firmenprofil' } },
    label: { en: 'Name on invoices follows the company name', 'de-CH': 'Name auf Rechnung folgt dem Firmennamen' },
    description: {
      en: 'on (default): a new company name also changes the name on invoices, as long as the two were the same. A name of its own stays. off: the name on invoices changes only by hand. Issued invoices keep the name they were issued with either way.',
      'de-CH': 'an (Standard): Ein neuer Firmenname ändert auch den Namen auf Rechnungen, solange beide gleich waren. Ein eigener Name bleibt. aus: Der Name auf Rechnungen ändert sich nur von Hand. Ausgestellte Rechnungen behalten ihren Namen in jedem Fall.',
    },
  },
  // What everybody's Journal looks like until they choose for themselves.
  ...JOURNAL_SETTINGS,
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
  // Pick u4 (owner, 23.12.2026): after a group approval the confirming line says the sum, names what stayed and offers
  // Rückgängig. `off`: the line says the count alone and `undo_bookings` refuses an approval; each booking is still
  // reversible on its own.
  {
    key: 'attention.batch_undo',
    schema: { type: 'enum', values: ['on', 'off'] },
    default: 'on',
    owningCapability: 'manage_agent_dial',
    dialCapability: 'post',
    area: { id: 'G15', label: { en: 'Pendenzen', 'de-CH': 'Pendenzen' } },
    label: { en: 'Undo a group approval', 'de-CH': 'Gruppenfreigabe rückgängig machen' },
    description: {
      en: 'on (default): after approving several proposals you can take them back at once; each booking is reversed and the proposals wait again. off: each booking is taken back on its own.',
      'de-CH': 'on (Standard): Nach einer Freigabe mehrerer Vorschläge nimmst du sie auf einmal zurück; jede Buchung wird storniert und die Vorschläge warten wieder. off: Du nimmst jede Buchung einzeln zurück.',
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
      en: 'How long the confirmation of an approval offers Undo (default 10). A group approved in one go keeps it until its line is hidden. 0: no Undo in the confirmation.',
      'de-CH': 'Wie lange die Bestätigung einer Freigabe Rückgängig anbietet (Standard 10). Bei einer Gruppe bleibt es, bis du die Zeile ausblendest. 0: kein Rückgängig in der Bestätigung.',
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
  // I1 (benchmark of 23.12.2026): a receipt under review waits like any other work, so Pendenzen lists it.
  {
    key: 'attention.receipts',
    schema: { type: 'enum', values: ['on', 'off'] },
    default: 'on',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'G15', label: { en: 'Pendenzen', 'de-CH': 'Pendenzen' } },
    label: { en: 'Waiting receipts in Pendenzen', 'de-CH': 'Wartende Belege in Pendenzen' },
    description: {
      en: 'on (default): Pendenzen lists every receipt still to review in the receipt inbox, the one due first on top. off: they show in the receipt inbox only.',
      'de-CH': 'on (Standard): Pendenzen zeigt jeden Beleg, der im Belegeingang zu prüfen ist, den zuerst fälligen zuoberst. off: Sie stehen nur im Belegeingang.',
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
  // Pick u2 (owner, 23.12.2026): a card of the Übersicht the person has no right to. Presentation only: the reads refuse the
  // same either way, and nothing of the card's content reaches the person under either value.
  {
    key: 'overview.denied_card',
    schema: { type: 'enum', values: ['hide', 'lock'] },
    default: 'hide',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'A24', label: { en: 'Access', 'de-CH': 'Zugriff' } },
    label: { en: 'Overview card without the right to it', 'de-CH': 'Karte der Übersicht ohne Recht' },
    description: {
      en: 'hide (default): the card is left out, and one line at the foot says that more needs further rights. lock: the card stands there with a lock.',
      'de-CH': 'hide (Standard): Die Karte fehlt, und eine Zeile am Fuss sagt, dass es für mehr weitere Rechte braucht. lock: Die Karte steht da, mit einem Schloss.',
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
  // --- D278 / D281, Verwaltung and Sicherheit (17.12.2026): every rule ships OFF, today's behaviour ----------
  // The one Selbstbindungs-Riegel (Verwaltung rebuild, docs/ux/verwaltung-build-plan.md point 3). `on` (default): a
  // member who is not an owner never changes what bounds herself, never acts on an owner, never undoes an owner's
  // narrowing and never copies the book. It binds only non-owners, so a one-person book sees nothing new (D278).
  {
    key: 'access.self_binding',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'on',
    owningCapability: 'manage_members',
    dialCapability: 'customize',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'A24', label: { en: 'Access', 'de-CH': 'Zugriff' } },
    label: { en: 'Members cannot loosen their own limits', 'de-CH': 'Eigene Grenzen nicht lockern' },
    description: {
      en: 'on (default): a member who is not an owner never changes her own role, pause or last day, never acts on an owner, never undoes what an owner narrowed and never copies the book. off: whoever manages members may also do those.',
      'de-CH': 'on (Standard): wer nicht Inhaber ist, ändert nie die eigene Rolle, Pause oder das eigene Enddatum, handelt nie an einem Inhaber, macht keine Einschränkung eines Inhabers rückgängig und kopiert das Buch nicht. off: wer Mitglieder verwaltet, darf auch das.',
    },
  },
  // Point 4, the anchor: with `true` the governed seat never counts as the book's only owner; one human owner stays.
  // `false` (default) is today's count. The team, gruppe and grossbetrieb profiles set `true`.
  {
    key: 'access.anchor_requires_human',
    schema: { type: 'boolean' },
    default: false,
    owningCapability: 'manage_members',
    dialCapability: 'customize',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'A24', label: { en: 'Access', 'de-CH': 'Zugriff' } },
    label: { en: 'A person always stays owner', 'de-CH': 'Ein Mensch bleibt immer Inhaber' },
    description: {
      en: 'false (default): any owner seat counts, the agent seat included. true: the last human owner can be neither demoted, paused, dated nor removed while only the agent seat would remain.',
      'de-CH': 'false (Standard): jeder Inhaber-Sitz zählt, auch der des Agenten. true: der letzte menschliche Inhaber kann weder herabgestuft, pausiert, befristet noch entfernt werden, solange nur der Agenten-Sitz bliebe.',
    },
  },
  // D278 «no prison» (critic V, 18.12.2026): what the agent seat may still do on access. `as_today` (default) keeps
  // the behaviour before the one Selbstbindungs-Riegel: the agent defines a role, narrows access under the customize
  // grant, makes D258's masked copy and creates a Testmandant on a fresh book. `person_only`: every access change is a
  // person's. Invites by the agent, and any change that grants, widens or loosens access, are a person's either way.
  // Person-only to change; the team, gruppe and grossbetrieb profiles set `person_only`.
  {
    key: 'access.agent_setup',
    schema: { type: 'enum', values: ['as_today', 'person_only'] },
    default: 'as_today',
    owningCapability: 'manage_members',
    dialCapability: 'customize',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'A24', label: { en: 'Access', 'de-CH': 'Zugriff' } },
    label: { en: 'What the agent may set up on access', 'de-CH': 'Was der Agent am Zugriff einrichtet' },
    description: {
      en: 'as_today (default): the agent may define roles, narrow access, make a masked environment copy and create a Testmandant on a fresh book. person_only: every access change is a person\'s. Inviting, granting, widening and loosening access are a person\'s either way.',
      'de-CH': 'as_today (Standard): der Agent darf Rollen anlegen, Zugriff einschränken, eine maskierte Umgebungskopie machen und auf einem neuen Buch einen Testmandanten anlegen. person_only: jede Änderung am Zugriff macht ein Mensch. Einladen, Rechte geben, erweitern und lockern macht immer ein Mensch.',
    },
  },
  // G23 US-G23.20 (D278.3, choice 11): when a second human joins (invited or accepted), every person holding
  // `manage_settings` sees one notice pointing to the Team profile, once per person (`access.profile_hint_seen`, layer
  // 2). `off`: never. It applies nothing and blocks nothing, and a one-person book never sees it (`access/profileHint.ts`).
  // firmen-u-1 (`api/companies-actions.ts`): the line in this company's log when it is read together with others.
  {
    key: 'access.overview_trail',
    schema: { type: 'enum', values: ['daily', 'each', 'off'] },
    default: 'daily',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    humanOnly: true,
    area: { id: 'A24', label: { en: 'Access', 'de-CH': 'Zugriff' } },
    label: { en: 'Log when read with other companies', 'de-CH': 'Protokoll beim Lesen mit anderen Firmen' },
    description: {
      en: 'Whether the audit log of this company says that somebody read its figures in the overview of all companies. daily (default): the first time each day per person. each: every time. off: never. Whoever reads there sees only what they may read in this company anyway.',
      'de-CH': 'Ob im Protokoll dieser Firma steht, dass jemand ihre Zahlen in der Übersicht aller Firmen gelesen hat. daily (Standard): beim ersten Mal am Tag je Person. each: jedes Mal. off: nie. Wer dort liest, sieht nur, was er oder sie in dieser Firma ohnehin lesen darf.',
    },
  },
  {
    key: 'access.profile_hint',
    schema: { type: 'enum', values: ['once', 'off'] },
    default: 'once',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'A24', label: { en: 'Access', 'de-CH': 'Zugriff' } },
    label: { en: 'Point to the Team profile', 'de-CH': 'Auf das Profil Team hinweisen' },
    description: {
      en: 'once (default): when a second person is invited to this book, whoever manages settings sees one notice with a preview of the Team profile, until they close it. off: no notice. Nothing is applied by the notice.',
      'de-CH': 'once (Standard): Wird eine zweite Person in dieses Buch eingeladen, sieht, wer Einstellungen verwaltet, einmal einen Hinweis mit der Vorschau des Profils Team, bis er geschlossen wird. off: kein Hinweis. Der Hinweis übernimmt nichts.',
    },
  },
  // D291 (owner, 18.12.2026, question card): an agent restore, as a setting that ships OFF. `off` (default) is today:
  // `restore_backup` by a governed seat is refused `person_only` (re-cut 4.2, T8). `on`: the local agent seat (never a
  // token, never a plugin call) may restore a bundle this ledger recorded of the book whose setting it is, read in that
  // book's ROOT book (`agentRestoreRefusal`), while its own seat there is active and its role holds
  // `manage_data_export` (H1 of the small-settings critic). D304 point 4 (owner, 20.12.2026): no owner seat needed, the
  // book may be any book on the install, and switched on by a person holding `manage_members` it wins over
  // `access.agent_setup` = `person_only` (which the Team, Gruppe and Grossbetrieb profiles set). Each such restore
  // names a reason and lands in the copy's audit chain with the agent as actor and the book owner as the one it acts
  // for. Human-only and owner-only to switch on: an agent never widens itself.
  {
    key: 'access.agent_restore',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_members',
    dialCapability: 'customize',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'A24', label: { en: 'Access', 'de-CH': 'Zugriff' } },
    label: { en: 'Agent may restore a backup', 'de-CH': 'Agent darf ein Backup wiederherstellen' },
    description: {
      en: 'off (default): only a person restores a backup. on: the agent may restore a backup of this book recorded on this install into a new book, with a reason, while its own seat here is active and may back up the book; the restore names the agent and the book owner it acts for. It needs a person seated as owner of this book (without one the agent is refused); the new book seats only that owner and the agent, in its role from here. It takes the books from the backup and roles, rights and settings from this book as they stand now (the document start numbers, the bank account per currency and the inventory account come from the backup, with its bookings), and nothing runs by itself there until a person switches it on. The Team, Gruppe and Grossbetrieb profiles set «What the agent may set up on access» to person_only; if you switch this on, the agent still restores. Only a person can change this.',
      'de-CH': 'off (Standard): Nur eine Person stellt ein Backup wieder her. on: Der Agent darf ein hier erfasstes Backup dieses Buchs mit Grund in ein neues Buch wiederherstellen, solange sein Sitz hier aktiv ist und das Buch sichern darf; die Wiederherstellung nennt den Agenten und, für wen er handelt: die Inhaberin oder den Inhaber des Buchs. Dafür braucht das Buch eine eingetragene Inhaberin oder einen eingetragenen Inhaber (sonst wird der Agent abgelehnt); im neuen Buch sitzen nur sie oder er und der Agent, mit seiner Rolle von hier. Die Buchhaltung kommt aus dem Backup, Rollen, Rechte und Einstellungen aus diesem Buch, wie sie jetzt gelten (die Startnummern der Belege, das Bankkonto je Währung und das Lagerkonto kommen mit den Buchungen aus dem Backup), und dort läuft nichts von selbst, bis eine Person es einschaltet. Die Profile Team, Gruppe und Grossbetrieb stellen «Was der Agent am Zugriff einrichtet» auf person_only; schaltest du das hier ein, stellt der Agent trotzdem wieder her. Nur eine Person kann das ändern.',
    },
  },
  // G04 item 18 (23.12.2026): a backup holds what a person once let the agent do alone. Read HERE, in the source, when a backup of
  // it is restored on this install; the bundle never decides it, and a bundle of a company that is not here gets the default.
  // Human-only: an agent never widens itself, so it does not choose how its rights come back either.
  {
    key: 'access.restore_agent_powers',
    schema: { type: 'enum', values: ['off', 'ask', 'as_backup'] },
    default: 'off',
    owningCapability: 'manage_members',
    dialCapability: 'customize',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'A24', label: { en: 'Access', 'de-CH': 'Zugriff' } },
    label: { en: 'Agent rights after a restore', 'de-CH': 'Rechte des Agenten nach dem Wiederherstellen' },
    description: {
      en: 'What a company restored from a backup of this one lets the agent do on its own. off (default): everything a person had opened to the agent beyond the start of a new company lands switched off, the restore says how many rights that are, and a person switches them on again one by one. ask: the restore asks each time. as_backup: it lands as in the backup. In every case the agent asks again before each kind of act it once ran alone, and those are counted too. It works only when this company is on the same install; a backup from elsewhere lands switched off, unless the person who restores it says otherwise. Only a person can change this.',
      'de-CH': 'Was der Agent in einer Firma, die aus einer Sicherung dieser hier wiederhergestellt wird, von selbst darf. off (Standard): Alles, was eine Person dem Agenten über den Anfang einer neuen Firma hinaus geöffnet hat, kommt ausgeschaltet zurück; das Wiederherstellen sagt, wie viele Rechte das sind, und eine Person schaltet sie einzeln wieder ein. ask: Beim Wiederherstellen wird jedes Mal gefragt. as_backup: Es kommt zurück wie in der Sicherung. In jedem Fall fragt der Agent vor jeder Art Handlung wieder nach, die er früher allein ausgeführt hat, und auch diese sind mitgezählt. Das geht nur, wenn diese Firma auf derselben Installation ist; eine Sicherung von anderswo kommt ausgeschaltet zurück, ausser die Person, die wiederherstellt, sagt es anders. Nur eine Person kann das ändern.',
    },
  },
  // US-A24.19: the grant ceiling. `own_rights`: a member who is not an owner invites to, assigns or defines only a
  // role whose rights she holds herself. Human only (an agent never widens what it may grant).
  {
    key: 'access.grant_ceiling',
    schema: { type: 'enum', values: ['off', 'own_rights'] },
    default: 'off',
    owningCapability: 'manage_members',
    dialCapability: 'customize',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'A24', label: { en: 'Access', 'de-CH': 'Zugriff' } },
    label: { en: 'Grants up to your own rights', 'de-CH': 'Vergeben nur bis zu den eigenen Rechten' },
    description: {
      en: 'off (default): whoever manages members may give any role. own_rights: a member who is not an owner may invite to, assign or define only a role whose rights she holds herself; the refusal names the rights.',
      'de-CH': 'off (Standard): wer Mitglieder verwaltet, darf jede Rolle vergeben. own_rights: wer nicht Inhaber ist, lädt nur mit einer Rolle ein, weist nur eine Rolle zu und legt nur eine Rolle an, deren Rechte sie selbst hat; die Ablehnung nennt die Rechte.',
    },
  },
  // US-A24.54, Sicherheit sod-action-pairs: the pairs that should not sit in one role. Each pair names two
  // rights or two action ids (`post+review`, `create_vendor_bill+approve_vendor_bill`). The five-pair template is
  // the default; it does nothing while `access.sod_mode` is `off`.
  {
    key: 'access.sod_rules',
    schema: { type: 'string', maxLength: 2000 },
    default: SOD_RULES_TEMPLATE,
    owningCapability: 'manage_members',
    dialCapability: 'customize',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'A24', label: { en: 'Access', 'de-CH': 'Zugriff' } },
    label: { en: 'Pairs that should not sit in one role', 'de-CH': 'Paare, die nicht in eine Rolle gehören' },
    description: {
      en: 'A comma-separated list of pairs, each two rights or action ids joined by +. The template of five: supplier payment details and payment release, supplier bill entry and approval, posting and review sign-off, member management and payroll, settings and the agent dial. Read only while the mode is warn or refuse.',
      'de-CH': 'Eine Liste von Paaren, durch Kommas getrennt, je zwei Rechte oder Aktions-IDs mit + verbunden. Die Vorlage mit fünf Paaren: Zahlungsangaben des Lieferanten und Zahlungsfreigabe, Lieferantenrechnung erfassen und freigeben, Buchen und Prüfen, Mitglieder verwalten und Lohn, Einstellungen und Agenten-Regler. Gilt nur, wenn der Modus warnen oder ablehnen ist.',
    },
  },
  {
    key: 'access.sod_mode',
    schema: { type: 'enum', values: ['off', 'warn', 'refuse'] },
    default: 'off',
    owningCapability: 'manage_members',
    dialCapability: 'customize',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'A24', label: { en: 'Access', 'de-CH': 'Zugriff' } },
    label: { en: 'Conflicting rights in one role', 'de-CH': 'Unverträgliche Rechte in einer Rolle' },
    description: {
      en: 'off (default): nothing is checked. warn: a role save or assignment that combines a pair goes through and names the conflict; the member list marks it. refuse: it is refused, naming the pair. The owner role never conflicts.',
      'de-CH': 'off (Standard): nichts wird geprüft. warn: eine Rolle oder Zuweisung mit einem Paar wird gespeichert und nennt den Konflikt; die Mitgliederliste zeigt ihn. refuse: sie wird abgelehnt, mit dem Paar. Die Rolle Inhaber steht nie im Konflikt.',
    },
  },
  // D281 decision 2, layer 2: action rights per role. `on`: a role may block single actions (the verb id is the
  // action id, `po_send`); a block stops the action at the one door for every caller of that role. `off`: no
  // block is read, today's behaviour, and the blocks a role carries wait unused.
  {
    key: 'access.action_rights',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_members',
    dialCapability: 'customize',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'A24', label: { en: 'Access', 'de-CH': 'Zugriff' } },
    label: { en: 'Action rights per role', 'de-CH': 'Aktionsrechte je Rolle' },
    description: {
      en: 'off (default): a role is its rights. on: a role may also block single actions by their ID (po_send, release_payment_batch); a blocked action is refused for every member of that role, by hand, by the agent, by a token and when a proposal is approved.',
      'de-CH': 'off (Standard): eine Rolle ist ihre Rechte. on: eine Rolle kann zusätzlich einzelne Aktionen über ihre ID sperren (po_send, release_payment_batch); eine gesperrte Aktion lehnt TILL für jedes Mitglied dieser Rolle ab, von Hand, beim Agenten, mit einem Token und bei der Freigabe eines Vorschlags.',
    },
  },
  // A24 US-A24.32: look at the book as a role sees it. A read that only narrows (`core/access/roleView.ts`).
  {
    key: 'access.preview_as_role',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_members',
    dialCapability: 'customize',
    area: { id: 'A24', label: { en: 'Access', 'de-CH': 'Zugriff' } },
    label: { en: 'View as a role', 'de-CH': 'Als Rolle ansehen' },
    description: {
      en: 'off (default): no view. on: whoever manages access can look at the Studio as a role sees it, and the agent can read as that role (asRole beside any read). The view shows never more than the person may see and changes nothing.',
      'de-CH': 'off (Standard): keine Ansicht. on: wer den Zugriff verwaltet, kann das Studio ansehen, wie eine Rolle es sieht, und der Agent kann als diese Rolle lesen (asRole bei jeder Leseaktion). Die Ansicht zeigt nie mehr, als die Person sehen darf, und ändert nichts.',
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
  // D284 point 4, D287 point 5 (owner, 17.12.2026): THE AGENT'S TWO MONEY PATHS, one setting. `allowed` (default,
  // today, the profile Einzelperson): the agent may approve a purchase order with its own `post` right, and on the
  // owner's word (D209) it may transmit a payment run and mark one paid. `person_only` (the profiles Team, Mehrere
  // Firmen and Grossbetrieb): a governed seat is refused `person_only` on those three acts however it reaches them
  // (directly, under the dial, on the owner's word, under a decision grant); a person's click still does them.
  // Human-only and owned by `manage_agent_dial`, like the other agent grants. Read by `../agent/moneyRelease.ts`.
  {
    key: 'agent.money_release',
    schema: { type: 'enum', values: ['allowed', 'person_only'] },
    default: 'allowed',
    owningCapability: 'manage_agent_dial',
    dialCapability: 'customize',
    humanOnly: true,
    area: { id: 'A26', label: { en: 'Agent', 'de-CH': 'Agent' } },
    label: { en: 'Agent and money release', 'de-CH': 'Agent und Geldfreigabe' },
    description: {
      en: 'allowed (default): the agent may approve a purchase order, and on your word transmit a payment run or mark it paid. person_only: these three always need a person\'s click. Only a person can change this.',
      'de-CH': 'allowed (Standard): Der Agent darf eine Bestellung freigeben und auf dein Wort einen Zahlungslauf übermitteln oder als bezahlt markieren. person_only: Diese drei brauchen immer den Klick einer Person. Nur eine Person kann das ändern.',
    },
  },
  // D281 `act-control-settings` (owner, 17.12.2026): who changes a setting that can weaken a control (four eyes, an
  // approval threshold, the IBAN confirmation, the agent's money release). `as_built` (default, today): the right that
  // owns each key (a payer changes the payment-run four eyes). `manage_settings`: such a key also needs the settings
  // right, so whoever runs the controlled act cannot loosen its control alone (`../access/controlSettings.ts`).
  {
    key: 'access.control_settings_owner',
    schema: { type: 'enum', values: ['as_built', 'manage_settings'] },
    default: 'as_built',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    moneyPath: true,
    humanOnly: true,
    area: { id: 'A24', label: { en: 'Access', 'de-CH': 'Zugriff' } },
    label: { en: 'Who changes control settings', 'de-CH': 'Wer Kontroll-Einstellungen ändert' },
    description: {
      en: 'as_built (default): each control setting (four eyes, approval thresholds, IBAN confirmation, the agent\'s money release) is changed by whoever holds its own right. manage_settings: it also needs the settings right. Only a person can change this.',
      'de-CH': 'as_built (Standard): Jede Kontroll-Einstellung (Vier Augen, Freigabe-Schwellen, IBAN-Bestätigung, Geldfreigabe des Agenten) ändert, wer ihr eigenes Recht hat. manage_settings: Sie braucht zusätzlich das Einstellungsrecht. Nur eine Person kann das ändern.',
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
  // dateien-5 (`data/receiptsFolder.ts`): what the files in the auditor's folder are called.
  {
    key: 'files.receipts_folder_names',
    schema: { type: 'enum', values: ['day_number_partner', 'number_day_partner', 'partner_day_number'] },
    default: 'day_number_partner',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'N02', label: { en: 'Receipts', 'de-CH': 'Belege' } },
    label: { en: 'File names in the receipts folder', 'de-CH': 'Dateinamen im Belegordner' },
    description: {
      en: 'How the files are named when the receipts of a period are put into one folder, so also how they sort there. day_number_partner (default): day, booking number, supplier. number_day_partner: the number first. partner_day_number: the supplier first.',
      'de-CH': 'Wie die Dateien heissen, wenn die Belege eines Zeitraums in einen Ordner gelegt werden, und damit auch, wie sie dort sortiert sind. day_number_partner (Standard): Tag, Buchungsnummer, Lieferant. number_day_partner: die Nummer zuerst. partner_day_number: der Lieferant zuerst.',
    },
  },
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
  // An unknown field INSIDE a line or a nested object, for every seat. Unlike the two above it REFUSES by default:
  // the field dropped there is usually the money (an order line whose price had another name silently took the
  // catalogue price), and an answer that says ok hides it.
  {
    key: 'mcp.unknown_nested_fields',
    schema: { type: 'enum', values: ['refuse', 'warn', 'ignore'] },
    default: 'refuse',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'N01', label: { en: 'Agents', 'de-CH': 'Agenten' } },
    label: { en: 'Unknown fields inside a line', 'de-CH': 'Unbekannte Felder in einer Zeile' },
    description: {
      en: 'What happens when a line or a nested object of a call carries a field the tool does not know (unitPreis instead of unitPriceMinor): refuse and name it, writing nothing (default), warn, or ignore. The field would otherwise be dropped, the price included.',
      'de-CH': 'Was geschieht, wenn eine Zeile oder ein verschachteltes Objekt ein Feld enthält, das das Werkzeug nicht kennt (unitPreis statt unitPriceMinor): ablehnen, es nennen und nichts schreiben (Standard), warnen oder übergehen. Sonst fiele das Feld weg, auch ein Preis.',
    },
  },
  // G00 US-G00.8: a new own field needs a name and a type. The English name is a second question most companies never ask.
  {
    key: 'customization.field_label_en',
    schema: { type: 'enum', values: ['from_german', 'own'] },
    default: 'from_german',
    owningCapability: 'manage_custom_fields',
    dialCapability: 'customize',
    area: { id: 'G00', label: { en: 'Custom fields', 'de-CH': 'Eigene Felder' } },
    label: { en: 'English name of a custom field', 'de-CH': 'Englischer Name eines eigenen Feldes' },
    description: {
      en: 'from_german (default): a field without an English name shows the German one until it gets its own. own: a field is refused until it has an English name.',
      'de-CH': 'from_german (Standard): Ein Feld ohne englischen Namen zeigt den deutschen, bis es einen eigenen bekommt. own: Ein Feld braucht einen englischen Namen.',
    },
  },
  // G00 US-G00.10 (the owner's picks of 24.12.2026): what a new record asks of its own fields, and what an empty compulsory one does.
  {
    key: 'customization.field_place',
    schema: { type: 'enum', values: ['later', 'group'] },
    default: 'later',
    owningCapability: 'manage_custom_fields',
    dialCapability: 'customize',
    area: { id: 'G00', label: { en: 'Custom fields', 'de-CH': 'Eigene Felder' } },
    label: { en: 'Custom fields on a new record', 'de-CH': 'Eigene Felder auf einem neuen Datensatz' },
    description: {
      en: 'later (default): a new record asks for the compulsory custom fields only, right below the name; the open record shows all of them. group: a new record shows all of them in a group of their own.',
      'de-CH': 'later (Standard): Ein neuer Datensatz fragt nur nach den eigenen Pflichtfeldern, gleich unter dem Namen; der offene zeigt alle. group: Ein neuer Datensatz zeigt alle in einer eigenen Gruppe.',
    },
  },
  {
    key: 'customization.required_missing',
    schema: { type: 'enum', values: ['mark', 'stop'] },
    default: 'mark',
    owningCapability: 'manage_custom_fields',
    dialCapability: 'customize',
    area: { id: 'G00', label: { en: 'Custom fields', 'de-CH': 'Eigene Felder' } },
    label: { en: 'Empty compulsory custom field', 'de-CH': 'Leeres eigenes Pflichtfeld' },
    description: {
      en: 'mark (default): the record is stored and the empty field is marked until somebody fills it. stop: a contact, a project or a bill is not created without it, and a quote or an invoice does not go out. What TILL makes by itself, such as a recurring invoice, is always marked.',
      'de-CH': 'mark (Standard): Der Datensatz wird gespeichert, und das leere Feld ist markiert, bis es jemand ausfüllt. stop: Ein Kontakt, ein Projekt oder eine Kreditorenrechnung entsteht nicht ohne es, und eine Offerte oder Rechnung geht nicht hinaus. Was TILL selbst erstellt, etwa eine Serienrechnung, wird immer markiert.',
    },
  },
  // A price on a line is unitPriceMinor and a quantity quantityMilli on every document; a verb that has an older
  // name for it still takes it, and says so to an agent, whose next call can use the common one.
  {
    key: 'mcp.old_field_names',
    schema: { type: 'enum', values: ['agent', 'everyone', 'silent'] },
    default: 'agent',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'N01', label: { en: 'Agents', 'de-CH': 'Agenten' } },
    label: { en: 'Name older field names in the answer', 'de-CH': 'Ältere Feldnamen in der Antwort nennen' },
    description: {
      en: 'An older field name (unitPriceRappen, qty) works like the common one (unitPriceMinor, quantityMilli). agent (default): the answer names the common one to an agent. everyone: to every caller. silent: to nobody.',
      'de-CH': 'Ein älterer Feldname (unitPriceRappen, qty) gilt wie der gemeinsame (unitPriceMinor, quantityMilli). agent (Standard): Die Antwort nennt einem Agenten den gemeinsamen. everyone: allen. silent: niemandem.',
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
  // D361 (security, 25.12.2026): the longest text one field of a call may carry, at every door and for every seat.
  // File contents are exempt (`src/api/input-boundary.ts`, job 4). The default is generous for typed text (about
  // seven printed pages in one field). It bounds the length of one field and nothing else: how long a call may take
  // is not its promise.
  {
    key: 'mcp.text_max_length',
    schema: { type: 'integer', min: 1000, max: 1000000 },
    default: 20000,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'N01', label: { en: 'Agents', 'de-CH': 'Agenten' } },
    label: { en: 'Longest text in one field', 'de-CH': 'Längster Text in einem Feld' },
    description: {
      en: 'How many characters one text field of a call may carry (a description, a note, a letter text). A longer text is refused and nothing is written. Uploaded files are not counted. 20000 by default.',
      'de-CH': 'Wie viele Zeichen ein Textfeld eines Aufrufs enthalten darf (eine Beschreibung, eine Notiz, ein Brieftext). Ein längerer Text wird abgelehnt, und nichts wird geschrieben. Hochgeladene Dateien zählen nicht. Standard: 20000.',
    },
  },
  // D361 (security, 26.12.2026): a search text is matched against every row, so it is held shorter than other text
  // (`src/api/input-boundary.ts`, job 5). The default is generous for a search box.
  {
    key: 'mcp.search_max_length',
    schema: { type: 'integer', min: 50, max: 2000 },
    default: 200,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'N01', label: { en: 'Agents', 'de-CH': 'Agenten' } },
    label: { en: 'Longest search text', 'de-CH': 'Längster Suchtext' },
    description: {
      en: 'How many characters a search field of a call may carry (the search box of a list, the global search). A longer search is refused. The limit for one text field still applies to everything. 200 by default.',
      'de-CH': 'Wie viele Zeichen ein Suchfeld eines Aufrufs enthalten darf (das Suchfeld einer Liste, die globale Suche). Eine längere Suche wird abgelehnt. Die Grenze für ein Textfeld gilt weiterhin für alles. Standard: 200.',
    },
  },
  // D361 (security, 26.12.2026): the stall clock (`src/api/stall-clock.ts`). TILL works on one thread, so one command
  // that computes without end holds the book for everybody. A watcher counts the seconds in which a command kept the
  // process busy (a wait for the bank or the keychain is not busy) and acts after this many. Commands that are long by
  // nature (backup, restore, a copy of a book) are not watched.
  {
    key: 'server.stall_seconds',
    schema: { type: 'integer', min: 0, max: 86400 },
    default: 120,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'N01', label: { en: 'Agents', 'de-CH': 'Agenten' } },
    label: { en: 'Stalled command: after how many busy seconds', 'de-CH': 'Hängender Befehl: nach wie vielen Rechensekunden' },
    description: {
      en: 'After how many seconds of uninterrupted computing one command counts as stalled. TILL then writes its name to the log and, if the next setting allows it, restarts. Waiting for the bank or another program does not count, and neither do backups, restores and copies of a book. 120 by default, 0 turns the watch off. A value from 1 to 29 counts as 30.',
      'de-CH': 'Nach wie vielen Sekunden ununterbrochenen Rechnens ein Befehl als hängend gilt. TILL schreibt dann seinen Namen ins Protokoll und startet neu, wenn die nächste Einstellung es erlaubt. Warten auf die Bank oder ein anderes Programm zählt nicht, Sicherungen, Wiederherstellungen und Kopien eines Buchs auch nicht. Standard: 120, 0 schaltet die Überwachung aus. Ein Wert von 1 bis 29 gilt als 30.',
    },
  },
  {
    key: 'server.stall_action',
    schema: { type: 'enum', values: ['end_if_restarted', 'log'] },
    default: 'end_if_restarted',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'N01', label: { en: 'Agents', 'de-CH': 'Agenten' } },
    label: { en: 'Stalled command: what TILL does', 'de-CH': 'Hängender Befehl: was TILL tut' },
    description: {
      en: 'What happens when a command is stalled. "end_if_restarted" ends TILL where something starts it again at once (the TILL app, a server installation), so everybody can work again; the stalled command had written nothing. Anywhere else, and with "log", TILL only writes the command\'s name to the log.',
      'de-CH': 'Was geschieht, wenn ein Befehl hängt. «end_if_restarted» beendet TILL dort, wo es sofort wieder gestartet wird (die TILL-App, eine Server-Installation), damit alle weiterarbeiten können; der hängende Befehl hat nichts geschrieben. Überall sonst und mit «log» schreibt TILL nur den Namen des Befehls ins Protokoll.',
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
  // A restored mail account knows letters its new folder may not hold yet. Removing them takes the drafts and field values of
  // their threads along, so that is a person's choice, like the mail settings above it.
  {
    key: 'mail.letters_not_arrived',
    schema: { type: 'enum', values: ['keep', 'remove'] },
    default: 'keep',
    owningCapability: 'mail.write',
    dialCapability: 'customize',
    humanOnly: true,
    area: { id: 'E04', label: { en: 'Mail', 'de-CH': 'Mail' } },
    label: { en: 'Messages from the backup that are not in the mail folder', 'de-CH': 'Nachrichten aus dem Backup, die im Mail-Ordner fehlen' },
    description: {
      en: 'After a restore the mail program may still be fetching. Messages that have not arrived in the new mail folder stay listed with their drafts and fields until they do (default), or are removed at the next read. A message that arrived in this folder and is deleted there always leaves the list. One you deleted between the backup and the restore stays: remove once, then keep again.',
      'de-CH': 'Nach dem Zurückspielen lädt dein Mail-Programm vielleicht noch. Nachrichten, die im neuen Mail-Ordner noch fehlen, bleiben mit ihren Entwürfen und Feldern in der Liste, bis sie da sind (Standard), oder werden beim nächsten Einlesen entfernt. Eine Nachricht, die in diesem Ordner angekommen ist und dort gelöscht wird, verlässt die Liste immer. Eine, die du zwischen Backup und Zurückspielen gelöscht hast, bleibt: einmal entfernen, dann wieder behalten.',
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
  // Invoice build (22.12.2026), A11 US-A11.7: the Swico S1 text of the payment part is for a machine and stands in the
  // code; `on` prints it as well, under «Zusätzliche Informationen». Frozen with the invoice at its issue.
  {
    key: 'invoices.print_billing_info',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'issue',
    dialCapability: 'customize',
    area: { id: 'A11', label: { en: 'Invoices', 'de-CH': 'Rechnungen' } },
    label: { en: 'Print the billing information', 'de-CH': 'Rechnungsinformationen drucken' },
    description: {
      en: 'The payment part carries the invoice number, dates and VAT for the software of your customer (Swico) in its QR code. off (default): in the code only. on: printed beside it as well.',
      'de-CH': 'Der Zahlteil trägt Rechnungsnummer, Daten und MWST für die Software deiner Kundschaft (Swico) im QR-Code. off (Standard): nur im Code. on: auch daneben gedruckt.',
    },
  },
  // Owner's pick of 24.12.2026 («Always in the dialog»), A11 US-A11.35: the booking stands on the window that issues an
  // invoice or a credit note. `on_request`: behind an icon. What is booked is the same either way.
  {
    key: 'documents.booking_before_issue',
    schema: { type: 'enum', values: ['always', 'on_request'] },
    default: 'always',
    owningCapability: 'issue',
    dialCapability: 'customize',
    area: { id: 'A11', label: { en: 'Invoices', 'de-CH': 'Rechnungen' } },
    label: { en: 'Booking before issuing', 'de-CH': 'Buchung vor dem Ausstellen' },
    description: {
      en: 'always (default): when you issue an invoice or a credit note, the accounts and amounts it will book stand in the window. on_request: they come when you press the icon. What is booked is the same either way, and only people who may read the books see it.',
      'de-CH': 'always (Standard): Beim Ausstellen einer Rechnung oder Gutschrift stehen die Konten und Beträge der Buchung im Fenster. on_request: Sie kommen auf Klick. Gebucht wird in beiden Fällen dasselbe, und nur wer die Buchhaltung lesen darf, sieht sie.',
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
  // --- D346 (A11 US-A11.30 to .34): what is asked before an invoice goes out (`sales/issueChecks.ts`) --------------
  // Every question is off in every book, so an issue answers what it answered before. Money path: they decide whether an
  // invoice leaves and what the person is told before it does. No U3 pin: the default is the behaviour there was.
  {
    key: 'invoices.date_check',
    schema: { type: 'enum', values: ['off', 'warn'] },
    default: 'off',
    owningCapability: 'issue',
    dialCapability: 'customize',
    moneyPath: true,
    area: { id: 'A11', label: { en: 'Invoices', 'de-CH': 'Rechnungen' } },
    label: { en: 'Dates that look wrong', 'de-CH': 'Daten, die nicht stimmen können' },
    description: {
      en: 'off (default): an invoice is issued with the dates it has. warn: it is issued and the answer names a due date before the issue date and a supply date more than a year away from it.',
      'de-CH': 'off (Standard): Eine Rechnung wird mit den Daten ausgestellt, die sie hat. warn: Sie wird ausgestellt, und die Antwort nennt ein Fälligkeitsdatum vor dem Rechnungsdatum und ein Leistungsdatum, das mehr als ein Jahr davon entfernt liegt.',
    },
  },
  // VAT benchmark of 26.12.2026, V7: a line keeps the account it was written with (`written_account_id`,
  // `sales/writtenAccount.ts`), and the issue read the account of the day. Under Saldosteuersatz by account that moved a
  // sale to another Tätigkeit without a word. The four keys decide where revenue is booked: `issue`, human-only.
  {
    key: 'invoices.draft_account_change',
    schema: { type: 'enum', values: ['ask_across_activities', 'ask', 'follow', 'keep'] },
    default: 'ask_across_activities',
    owningCapability: 'issue',
    dialCapability: 'customize',
    moneyPath: true,
    humanOnly: true,
    area: { id: 'A11', label: { en: 'Invoices', 'de-CH': 'Rechnungen' } },
    label: { en: "Revenue account changed since the draft", 'de-CH': "Ertragskonto seit dem Entwurf geändert" },
    description: {
      en: "What the issue does when a line would book on another revenue account today than when it was written, for example because its item was moved. ask_across_activities (default): the account of today, except where the Saldo T\u00e4tigkeiten are attributed by account and the two accounts are not in the same T\u00e4tigkeit: then the issue asks. ask: always asks. follow: always the account of today. keep: always the account the line was written with. One issue can say keep or follow for itself (draftAccount), which is audited. Lines written before TILL kept this account, and lines whose account was archived since, are not asked about and book on the account of today.",
      'de-CH': "Was beim Ausstellen geschieht, wenn eine Position heute auf ein anderes Ertragskonto gebucht würde als beim Schreiben, zum Beispiel weil der Artikel verlegt wurde. ask_across_activities (Standard): das heutige Konto, ausser die Saldo-Tätigkeiten sind über die Konten zugeordnet und die beiden Konten liegen nicht in derselben Tätigkeit: dann fragt TILL nach. ask: fragt immer nach. follow: immer das heutige Konto. keep: immer das Konto, mit dem die Position geschrieben wurde. Eine einzelne Ausstellung kann keep oder follow selbst angeben (draftAccount), das wird protokolliert. Bei Positionen aus der Zeit, bevor TILL dieses Konto festhielt, und bei einem seither archivierten Konto wird nicht gefragt: Es gilt das heutige Konto.",
    },
  },
  {
    key: 'invoices.draft_account_copy',
    schema: { type: 'enum', values: ['source', 'own_day'] },
    default: 'source',
    owningCapability: 'issue',
    dialCapability: 'customize',
    moneyPath: true,
    humanOnly: true,
    area: { id: 'A11', label: { en: 'Invoices', 'de-CH': 'Rechnungen' } },
    label: { en: "Revenue account of a copied line", 'de-CH': "Ertragskonto einer kopierten Position" },
    description: {
      en: "Which account a copy counts as written with, when a document is duplicated or a quote or an order becomes an order or an invoice. source (default): the one its source line booked or was written with, so a change made in between is noticed. own_day: the account of the day of the copy.",
      'de-CH': "Welches Konto bei einer Kopie als das ursprüngliche gilt, wenn ein Beleg dupliziert oder aus einer Offerte oder einem Auftrag ein Auftrag oder eine Rechnung wird. source (Standard): das Konto, auf das die Vorlage gebucht oder mit dem sie geschrieben wurde; eine Änderung dazwischen fällt so auf. own_day: das Konto am Tag der Kopie.",
    },
  },
  {
    key: 'invoices.draft_account_agent_answer',
    schema: { type: 'enum', values: ['person_only', 'agent_audited'] },
    default: 'person_only',
    owningCapability: 'issue',
    dialCapability: 'customize',
    moneyPath: true,
    humanOnly: true,
    area: { id: 'A11', label: { en: 'Invoices', 'de-CH': 'Rechnungen' } },
    label: { en: "Who says which revenue account is right", 'de-CH': "Wer sagt, welches Ertragskonto gilt" },
    description: {
      en: "Who may answer the question about a changed revenue account for one issue (draftAccount). person_only (default): a person; an agent proposes the issue and a person approves it. That covers taking an item's new account into a draft too, except while masterdata.drafts is refresh. agent_audited: an agent may do both, recorded under its name.",
      'de-CH': "Wer die Frage nach einem geänderten Ertragskonto für eine einzelne Ausstellung beantworten darf (draftAccount). person_only (Standard): eine Person; ein Agent schlägt die Ausstellung vor und eine Person gibt sie frei. Das gilt auch, wenn das neue Konto eines Artikels in einen Entwurf übernommen wird, ausser masterdata.drafts steht auf refresh. agent_audited: auch ein Agent darf beides, protokolliert unter seinem Namen.",
    },
  },
  {
    key: 'invoices.draft_account_default_change',
    schema: { type: 'enum', values: ['ask', 'follow'] },
    default: 'ask',
    owningCapability: 'issue',
    dialCapability: 'customize',
    moneyPath: true,
    humanOnly: true,
    area: { id: 'A11', label: { en: 'Invoices', 'de-CH': 'Rechnungen' } },
    label: { en: "Default revenue account changed since the draft", 'de-CH': "Standard-Ertragskonto seit dem Entwurf geändert" },
    description: {
      en: "Whether a new default revenue account (invoices.default_revenue_account) counts as a change for lines without an account of their own. ask (default): yes, treated like a moved item. follow: no, such a line books on the account that applies on the issue day, without a question, also when its item was given an account of its own since; this applies to lines written from then on.",
      'de-CH': "Ob ein neues Standard-Ertragskonto (invoices.default_revenue_account) für Positionen ohne eigenes Konto als Änderung zählt. ask (Standard): ja, wie bei einem verlegten Artikel. follow: nein, eine solche Position wird ohne Nachfrage auf das Konto gebucht, das am Ausstellungstag gilt, auch wenn ihr Artikel inzwischen ein eigenes Konto erhalten hat; das gilt für Positionen, die ab dann geschrieben werden.",
    },
  },
  {
    key: 'invoices.duplicate_check',
    schema: { type: 'enum', values: ['off', 'warn'] },
    default: 'off',
    owningCapability: 'issue',
    dialCapability: 'customize',
    moneyPath: true,
    area: { id: 'A11', label: { en: 'Invoices', 'de-CH': 'Rechnungen' } },
    label: { en: 'The same invoice a second time', 'de-CH': 'Dieselbe Rechnung ein zweites Mal' },
    description: {
      en: 'off (default): nothing is compared. warn: when the customer already has an issued invoice with the same reference, net amount and currency, the new one is issued and the answer names the earlier one. A cancelled invoice does not count.',
      'de-CH': 'off (Standard): Nichts wird verglichen. warn: Hat der Kunde schon eine ausgestellte Rechnung mit derselben Referenz, demselben Nettobetrag und derselben Währung, wird die neue ausgestellt und die Antwort nennt die frühere. Eine stornierte Rechnung zählt nicht.',
    },
  },
  {
    key: 'invoices.reference_required',
    schema: { type: 'enum', values: ['off', 'warn', 'reason', 'refuse'] },
    default: 'off',
    owningCapability: 'issue',
    dialCapability: 'customize',
    moneyPath: true,
    area: { id: 'A11', label: { en: 'Invoices', 'de-CH': 'Rechnungen' } },
    label: { en: 'Invoice without the customer\'s reference', 'de-CH': 'Rechnung ohne Referenz des Kunden' },
    description: {
      en: 'What happens when an invoice to a customer who needs their own number on it has none. off (default): it is issued. warn: it is issued and the answer says so. reason: it is issued only with a reason. refuse: it is not issued until the number stands on it.',
      'de-CH': 'Was geschieht, wenn auf einer Rechnung die Nummer fehlt, die der Kunde darauf braucht. off (Standard): Sie wird ausgestellt. warn: Sie wird ausgestellt, und die Antwort sagt es. reason: Sie wird nur mit einem Grund ausgestellt. refuse: Sie wird erst ausgestellt, wenn die Nummer darauf steht.',
    },
  },
  {
    key: 'invoices.reference_required_for',
    schema: { type: 'enum', values: ['marked', 'all'] },
    default: 'marked',
    owningCapability: 'issue',
    dialCapability: 'customize',
    moneyPath: true,
    area: { id: 'A11', label: { en: 'Invoices', 'de-CH': 'Rechnungen' } },
    label: { en: 'Who needs a reference', 'de-CH': 'Wer eine Referenz braucht' },
    description: {
      en: 'marked (default): only customers marked as needing their reference. all: every customer, except those marked as not needing one. Read only when an invoice without a reference is asked about.',
      'de-CH': 'marked (Standard): nur Kunden, bei denen steht, dass sie ihre Referenz brauchen. all: alle Kunden, ausser jene, bei denen steht, dass sie keine brauchen. Zählt nur, wenn nach einer fehlenden Referenz gefragt wird.',
    },
  },
  {
    key: 'invoices.cost_centre_required',
    schema: { type: 'enum', values: ['off', 'warn', 'reason', 'refuse'] },
    default: 'off',
    owningCapability: 'issue',
    dialCapability: 'customize',
    moneyPath: true,
    area: { id: 'A11', label: { en: 'Invoices', 'de-CH': 'Rechnungen' } },
    label: { en: 'Invoice without a cost centre', 'de-CH': 'Rechnung ohne Kostenstelle' },
    description: {
      en: 'What happens when a line of an invoice has no cost centre, neither its own nor the invoice\'s. off (default): it is issued. warn: it is issued and the answer names the lines. reason: it is issued only with a reason. refuse: it is not issued until every line has one.',
      'de-CH': 'Was geschieht, wenn eine Position einer Rechnung keine Kostenstelle hat, weder eine eigene noch die der Rechnung. off (Standard): Sie wird ausgestellt. warn: Sie wird ausgestellt, und die Antwort nennt die Positionen. reason: Sie wird nur mit einem Grund ausgestellt. refuse: Sie wird erst ausgestellt, wenn jede Position eine hat.',
    },
  },
  // A11 US-A11.7 (owner, 23.12.2026): MWSTG Art. 26 Abs. 2 lit. a wants the supplier's VAT number on an invoice that
  // shows VAT. The figures are right without it, so the issue names the gap (`vat_number_missing`) and goes through.
  {
    key: 'invoices.issue_without_vat_number',
    schema: { type: 'enum', values: ['allow', 'refuse'] },
    default: 'allow',
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    humanOnly: true,
    area: { id: 'A11', label: { en: 'Invoices', 'de-CH': 'Rechnungen' } },
    label: { en: 'Invoice without your VAT number', 'de-CH': 'Rechnung ohne deine MWST-Nummer' },
    description: {
      en: 'allow (default): an invoice that shows VAT is issued even when your VAT number is not on file, and the missing number is named before and after. refuse: it is not issued until the number is filled in. A credit note is always issued: it says what its invoice said.',
      'de-CH': 'allow (Standard): Eine Rechnung mit MWST wird auch ausgestellt, wenn deine MWST-Nummer noch fehlt, und die fehlende Nummer wird vorher und nachher genannt. refuse: Sie wird erst ausgestellt, wenn die Nummer eingetragen ist. Eine Gutschrift wird immer ausgestellt: Sie sagt, was ihre Rechnung gesagt hat.',
    },
  },
  // K0 fix-rule-cancel (configuration benchmark M10, D172): a stored automation rule fires as its author, so a rule
  // naming `transition_document { to: cancelled }` reversed an ISSUED invoice or credit note at night, unattended, and
  // `void_vendor_bill` / `void_vendor_credit` / `void_supplier_prepayment` reversed a posted vendor bill, vendor credit
  // or supplier prepayment the same way (the prepayment: lane ruling R4, the same class of act gets the same setting). A reversal of
  // a posted document is an outward, statutory act (the customer holds the invoice, its VAT is declared) that no verb
  // takes back. Inside a rule firing or its retry (`automation/cancelPosted.ts`, read at the engine):
  // `refuse` (default): refused `posted_cancel_not_automatable`, the run fails visibly in the Verlauf.
  // `propose` (coordinator ruling 20.12.2026, D306): nothing is reversed; the rule drafts a Vorschlag (A26, drafted as
  // `system`) that a PERSON releases, and the release reverses as that person. The run settles ok and names the
  // Vorschlag. `allow`: a rule reverses unattended, as before K0.
  // Drafts and non-posting documents (quotes, orders) are not concerned; a person cancels under every value.
  // A D278 EXCEPTION: the default is not the behaviour before K0 but the owner's Fix row (G24 §K0). A new key, so no
  // U3 pin: every book takes the default. Money path, person only.
  {
    key: 'automation.cancel_posted',
    schema: { type: 'enum', values: ['refuse', 'propose', 'allow'] },
    default: 'refuse',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'A11', label: { en: 'Invoices', 'de-CH': 'Rechnungen' } },
    label: { en: 'Automation may reverse bookings', 'de-CH': 'Automation darf Buchungen stornieren' },
    description: {
      en: 'Applies when a rule takes back an issued invoice or credit note, a posted vendor bill, a vendor credit or its set-off (also by discarding the payment run that made it), a supplier prepayment, a journal entry, a delivery note, a stock adjustment, a depreciation run or a private share. Not a reminder letter that sending takes back because the customer was given more time. refuse (default): an automation rule never reverses them; its run fails and says why, and a person cancels. propose: the rule reverses nothing and drafts a Vorschlag instead; a person releases it, and only then the reversal posts, in that person\'s name. allow: a rule reverses them unattended, and the reversal posts at once.',
      'de-CH': 'Gilt, wenn eine Regel etwas davon zurücknimmt: eine ausgestellte Rechnung oder Gutschrift, eine gebuchte Kreditorenrechnung, eine Lieferantengutschrift oder ihre Verrechnung (auch wenn sie den Zahlungslauf verwirft, der sie gemacht hat), eine Anzahlung an einen Lieferanten, eine Buchung, einen Lieferschein, eine Lagerkorrektur, einen Abschreibungslauf oder einen Privatanteil. Nicht für eine Mahnung, die beim Versand zurückgenommen wird, weil der Kunde mehr Zeit hat. refuse (Standard): Eine Automationsregel storniert sie nie; ihr Lauf schlägt fehl und sagt warum, und eine Person storniert. propose: Die Regel storniert nichts und legt einen Vorschlag an; eine Person gibt ihn frei, und erst dann wird die Stornobuchung gebucht, in ihrem Namen. allow: Eine Regel storniert sie unbeaufsichtigt, und die Stornobuchung wird sofort gebucht.',
    },
  },
  // Ruling S15 (D172): the one switch the scheduler asks before any step in a book (`automation/schedulerSwitch.ts`).
  // HUMAN-ONLY and money path: on lets every step a person switched on run, several of which book.
  {
    key: 'automation.scheduler',
    schema: { type: 'enum', values: ['on', 'off'] },
    default: 'on',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'G01', label: { en: 'Automations', 'de-CH': 'Automationen' } },
    label: { en: 'TILL works in this book by itself', 'de-CH': 'TILL arbeitet in diesem Buch von selbst' },
    description: {
      en: 'on (default): while TILL runs, it does by itself what you switched on in this book: automation rules on a schedule, automatic and repeated bookings, recurring invoices, the bank download, the receipt folder, proposals for new rules. off: none of it runs by itself here; you can still start each one by hand. A book the agent restored from a backup starts with off, so it does not work beside the original. Only a person can change this.',
      'de-CH': 'on (Standard): Solange TILL läuft, erledigt es von selbst, was du in diesem Buch eingeschaltet hast: Automationsregeln nach Zeitplan, automatische und wiederkehrende Buchungen, wiederkehrende Rechnungen, den Bankabruf, den Belegordner, Vorschläge für neue Regeln. off: Hier läuft nichts davon von selbst; von Hand kannst du alles weiterhin starten. Ein Buch, das der Agent aus einem Backup wiederhergestellt hat, beginnt mit off, damit es nicht neben dem Original arbeitet. Nur eine Person kann das ändern.',
    },
  },
  // M01 US-M01.7: may the clock start the timed rules of a book (`automation/timedRules.ts`). HUMAN-ONLY and money path: a
  // rule may book. It opens the one gate for the scheduler's step; whatever a rule does stays its author's right.
  {
    key: 'automations.scheduler_role',
    schema: { type: 'enum', values: ['tick', 'none'] },
    default: 'tick',
    owningCapability: 'manage_automations',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'G01', label: { en: 'Automations', 'de-CH': 'Automationen' } },
    label: { en: 'Rules on a schedule run by themselves', 'de-CH': 'Regeln nach Zeitplan laufen von selbst' },
    description: {
      en: 'tick (default): while TILL runs, it starts the rules that are due, also when several people work in this book. Each rule still acts with the rights of the person who wrote it. none: TILL starts none by itself. A person does, with the button on the Automations page, or the agent within its rights and the approval settings. Only a person can change this.',
      'de-CH': 'tick (Standard): Solange TILL läuft, startet es die fälligen Regeln, auch wenn mehrere Personen in diesem Buch arbeiten. Jede Regel handelt weiterhin mit den Rechten der Person, die sie geschrieben hat. none: TILL startet keine von selbst. Das macht eine Person mit dem Knopf auf der Seite Automatisierungen, oder der Agent mit seinen Rechten und den Freigabe-Einstellungen. Nur eine Person kann das ändern.',
    },
  },
  // A11 US-A11.14: the bank account an invoice of a currency is paid into, as `CHF=<bankAccountId>,EUR=<id>`
  // (empty: the one creditor IBAN of the company profile). Read ONCE at issue; an issued invoice keeps the
  // account it was issued with whatever this says later. Names this book's own accounts, so it never travels in
  // a configuration package.
  {
    key: 'invoices.bank_account_by_currency',
    portable: 'book',
    runtime: true,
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
  // A11 US-A11.36 (rows bk-us-cust, bk-us-doc): may a customer, or one invoice, be paid into an account of its own? The
  // benchmark's own word: off in existing books, so off everywhere. It only opens the choosing (`set_invoice_account`):
  // what was chosen before it was turned back stays in force until it is taken away, so money never changes its way alone.
  {
    key: 'invoices.bank_account_choice',
    schema: { type: 'enum', values: ['per_currency', 'per_customer', 'per_invoice'] },
    default: 'per_currency',
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'A11', label: { en: 'Invoices', 'de-CH': 'Rechnungen' } },
    label: { en: 'Choosing the account of an invoice', 'de-CH': 'Wahl des Kontos einer Rechnung' },
    description: {
      en: 'per_currency (default): one bank account per currency for all invoices. per_customer: a customer can have an account of their own. per_invoice: a single draft invoice too. Going back opens no new choice; accounts already chosen stay until you take them away.',
      'de-CH': 'per_currency (Standard): ein Bankkonto je Währung für alle Rechnungen. per_customer: Ein Kunde kann ein eigenes Konto haben. per_invoice: zusätzlich ein einzelner Rechnungsentwurf. Stellst du zurück, ist keine neue Wahl möglich; gewählte Konten bleiben, bis du sie entfernst.',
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
  // D03 US-D03.54: what a credit note on an order's invoice does to the order when nobody says so. `none` (default, today):
  // the order stays billed. `bill_again`, `goods_back`: as the call would say it. `ask`: the call has to say it.
  {
    key: 'sales_orders.credit_effect',
    schema: { type: 'enum', values: ['none', 'bill_again', 'goods_back', 'ask'] },
    default: 'none',
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'D03', label: { en: 'Sales orders', 'de-CH': 'Aufträge' } },
    label: { en: 'Credit note on an order', 'de-CH': 'Gutschrift zu einem Auftrag' },
    description: {
      en: 'What a credit note does to the order when nobody chooses. none (default): the order stays billed. bill_again: what is credited can be billed again. goods_back: the goods came back, nothing is billed again. ask: it has to be chosen each time.',
      'de-CH': 'Was eine Gutschrift im Auftrag bewirkt, wenn niemand wählt. none (Standard): Der Auftrag bleibt verrechnet. bill_again: Das Gutgeschriebene lässt sich nochmals verrechnen. goods_back: Die Ware ist zurück, nichts wird nochmals verrechnet. ask: Es muss jedes Mal gewählt werden.',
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
      en: 'When the goods of an order carry more than one VAT rate. order_goods_ratio (default): the shipping or packing charge is split by the net amounts of the goods it goes with: the whole order\'s goods when the charge bills once (sales_orders.shipping_billed_on = first_invoice, as the order confirmation shows it), the goods on each invoice when each bills its share (each_invoice). normal_rate: the whole charge at the normal rate; not together with each_invoice, an order with several rates is then not invoiced (shipping_rules_conflict). The earlier behaviour (the first invoice\'s goods only, under first_invoice) was a defect and is not offered.',
      'de-CH': 'Wenn die Ware eines Auftrags mehrere MWST-Sätze hat. order_goods_ratio (Standard): Versand- oder Verpackungskosten werden nach den Nettobeträgen der Ware aufgeteilt, zu der sie gehören: der Ware des ganzen Auftrags, wenn die Kosten einmal verrechnet werden (sales_orders.shipping_billed_on = first_invoice, so wie die Auftragsbestätigung sie zeigt), der Ware der jeweiligen Rechnung, wenn jede Rechnung ihren Anteil verrechnet (each_invoice). normal_rate: die ganzen Kosten zum Normalsatz; nicht zusammen mit each_invoice, ein Auftrag mit mehreren Sätzen wird dann nicht verrechnet (shipping_rules_conflict). Das frühere Verhalten (unter first_invoice nur die Ware der ersten Rechnung) war ein Fehler und wird nicht angeboten.',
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
  // D03 US-D03.44 (row lg-use-dn-lot): who names the lot or serial number of a slip line. `ask` (default): the call does, and
  // a call that names none is refused with the choices on the shelf. `first_expired`: the note takes what expires first.
  {
    key: 'delivery_notes.lot_pick',
    schema: { type: 'enum', values: ['ask', 'first_expired'] },
    default: 'ask',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D03', label: { en: 'Sales orders', 'de-CH': 'Aufträge' } },
    label: { en: 'Lot on the delivery note', 'de-CH': 'Charge auf dem Lieferschein' },
    description: {
      en: 'ask (default): you pick the lot or serial number of each line. first_expired: the delivery note takes what expires first by itself, never goods on hold or past their date.',
      'de-CH': 'ask (Standard): Du wählst Charge oder Seriennummer je Zeile. first_expired: Der Lieferschein nimmt von selbst, was zuerst abläuft, nie gesperrte oder abgelaufene Ware.',
    },
  },
  // D03 US-D03.52: a quote's title, reference, headings, texts and subtotals on the order made from it. `carry` (default)
  // takes them along to the confirmation and the invoice, `leave` takes the intro and the closing text only.
  {
    key: 'sales_orders.quote_texts',
    schema: { type: 'enum', values: ['carry', 'leave'] },
    default: 'carry',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D03', label: { en: 'Sales orders', 'de-CH': 'Aufträge' } },
    label: { en: 'Texts of the quote on the order', 'de-CH': 'Texte der Offerte im Auftrag' },
    description: {
      en: 'carry (default): title, reference, headings, texts and subtotals of the quote stand on the confirmation and the invoice. leave: only the introduction and the closing text.',
      'de-CH': 'carry (Standard): Titel, Referenz, Überschriften, Texte und Zwischensummen der Offerte stehen auf der Auftragsbestätigung und der Rechnung. leave: nur Einleitung und Schlusstext.',
    },
  },
  // D03 US-D03.49: a ship day far back sets the tax rate of the invoice. `warn` (default) books it as before and says so,
  // `refuse` asks for one audited exception (`allowOldShipDay` with a reason), `off` says nothing.
  {
    key: 'delivery_notes.old_ship_day',
    schema: { type: 'enum', values: ['off', 'warn', 'refuse'] },
    default: 'warn',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D03', label: { en: 'Sales orders', 'de-CH': 'Aufträge' } },
    label: { en: 'Delivery date far back', 'de-CH': 'Lieferdatum weit zurück' },
    description: {
      en: 'warn (default): the delivery is booked and you are told, because the date sets the VAT rate. refuse: only with a reason. off: nothing is said.',
      'de-CH': 'warn (Standard): Die Lieferung wird gebucht und du siehst einen Hinweis, denn das Datum bestimmt den MWST-Satz. refuse: nur mit Grund. off: kein Hinweis.',
    },
  },
  {
    key: 'delivery_notes.ship_day_days',
    schema: { type: 'integer', min: 0, max: 3650, unit: 'days' },
    default: 92,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D03', label: { en: 'Sales orders', 'de-CH': 'Aufträge' } },
    label: { en: 'Far back means more than', 'de-CH': 'Weit zurück heisst mehr als' },
    description: {
      en: 'Days between the delivery date and today from which the date counts as far back (default 92, a VAT quarter).',
      'de-CH': 'Tage zwischen Lieferdatum und heute, ab denen das Datum als weit zurück gilt (Standard 92, ein MWST-Quartal).',
    },
  },
  // D03 US-D03.48: an order for an archived customer. `warn` (default) makes it as before and says so, `ask` wants a reason
  // first, as an invoice and a quote do (US-C00.10).
  {
    key: 'sales_orders.archived_contact',
    schema: { type: 'enum', values: ['warn', 'ask'] },
    default: 'warn',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D03', label: { en: 'Sales orders', 'de-CH': 'Aufträge' } },
    label: { en: 'Order for an archived customer', 'de-CH': 'Auftrag für archivierten Kunden' },
    description: {
      en: 'warn (default): the order is made and you are told. ask: a reason first, as for an invoice.',
      'de-CH': 'warn (Standard): Der Auftrag entsteht und du siehst einen Hinweis. ask: zuerst ein Grund, wie bei einer Rechnung.',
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
  // D03 US-D03.37 (D349, row orders-prom): the day asked for beside the day promised. Neither is the Leistungsdatum.
  {
    key: 'sales_orders.wanted_date',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D03', label: { en: 'Sales orders', 'de-CH': 'Aufträge' } },
    label: { en: 'Date the customer asked for', 'de-CH': 'Wunschtermin des Kunden' },
    description: {
      en: 'off (default): an order has one date, the delivery date. on: the date the customer asked for stands beside it.',
      'de-CH': 'off (Standard): Ein Auftrag hat einen Termin, den Liefertermin. on: Der Wunschtermin des Kunden steht daneben.',
    },
  },
  // D03 US-D03.37 (D349, row orders-date): a promised day per line, which decides whose turn it is for the goods.
  {
    key: 'sales_orders.line_dates',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D03', label: { en: 'Sales orders', 'de-CH': 'Aufträge' } },
    label: { en: 'Delivery date per line', 'de-CH': 'Liefertermin pro Position' },
    description: {
      en: 'off (default): one delivery date for the whole order. on: each line can have its own; without one it follows the order.',
      'de-CH': 'off (Standard): ein Liefertermin für den ganzen Auftrag. on: Jede Position kann einen eigenen haben, sonst gilt der des Auftrags.',
    },
  },
  // US-D03.55 (row stock-days): goods with fewer days left than the customer needs. Off reads no number and says nothing.
  {
    key: 'delivery_notes.days_left',
    schema: { type: 'enum', values: ['off', 'warn', 'refuse'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D03', label: { en: 'Sales orders', 'de-CH': 'Aufträge' } },
    label: { en: 'Days left the customer needs', 'de-CH': 'Resthaltbarkeit pro Kunde' },
    description: {
      en: 'off (default): nobody checks it. warn: a lot with fewer days left than the customer needs is not picked by itself, and the delivery tells you. refuse: such a lot leaves only with a reason.',
      'de-CH': 'off (Standard): Niemand prüft es. warn: Eine Charge mit weniger Tagen, als der Kunde braucht, wird nicht vorgeschlagen, und die Lieferung sagt es dir. refuse: Eine solche Charge geht nur mit Grund hinaus.',
    },
  },
  // US-D03.40 (row orders-undo): one line of a Lieferschein taken back; off is the whole note or nothing.
  {
    key: 'delivery_notes.reverse_lines',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'D03', label: { en: 'Sales orders', 'de-CH': 'Aufträge' } },
    label: { en: 'Take back single lines of a delivery', 'de-CH': 'Einzelne Positionen einer Lieferung stornieren' },
    description: {
      en: 'off (default): a delivery note is taken back as a whole. on: you can take back single lines; the others stay delivered.',
      'de-CH': 'off (Standard): Ein Lieferschein wird als Ganzes storniert. on: Du kannst einzelne Positionen stornieren, die anderen bleiben geliefert.',
    },
  },
  // US-D03.39 (row orders-both): one act for two. The invoice stays a draft; off is today.
  {
    key: 'sales_orders.deliver_and_invoice',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'D03', label: { en: 'Sales orders', 'de-CH': 'Aufträge' } },
    label: { en: 'Deliver and invoice in one step', 'de-CH': 'Ausliefern und Rechnung in einem Schritt' },
    description: {
      en: 'off (default): you deliver, then create the invoice. on: when you deliver you can also create the invoice, as a draft. If one of the two is not possible, neither happens.',
      'de-CH': 'off (Standard): Du lieferst aus und erstellst danach die Rechnung. on: Beim Ausliefern kannst du die Rechnung gleich miterstellen, als Entwurf. Geht eines von beiden nicht, geschieht keines.',
    },
  },
  // US-D03.42 (row orders-swap): what may stand in for an item. Off is today: nothing is kept and nothing offered.
  {
    key: 'items.substitutes',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D00', label: { en: 'Items', 'de-CH': 'Artikel' } },
    label: { en: 'Offer another item', 'de-CH': 'Ersatzartikel anbieten' },
    description: {
      en: 'off (default): an item names no other. on: an item names others that can stand in for it, and the order line offers them with what is free.',
      'de-CH': 'off (Standard): Ein Artikel nennt keinen anderen. on: Ein Artikel nennt andere, die für ihn einspringen können, und die Auftragszeile bietet sie an, mit dem, was frei ist.',
    },
  },
  // US-D03.43 (D350, row orders-call): a total quantity agreed with a customer and called off over time. Off is today.
  {
    key: 'sales_orders.call_off',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D03', label: { en: 'Sales orders', 'de-CH': 'Aufträge' } },
    label: { en: 'Agree a total quantity', 'de-CH': 'Abrufaufträge' },
    description: {
      en: 'off (default): every order stands by itself. on: you agree a total quantity and a price with a customer, and each call-off becomes an order at that price.',
      'de-CH': 'off (Standard): Jeder Auftrag steht für sich. on: Du vereinbarst mit einem Kunden eine Gesamtmenge und einen Preis, und jeder Abruf wird ein Auftrag zu diesem Preis.',
    },
  },
  {
    key: 'sales_orders.call_off_over',
    schema: { type: 'enum', values: ['refuse', 'warn'] },
    default: 'refuse',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D03', label: { en: 'Sales orders', 'de-CH': 'Aufträge' } },
    label: { en: 'More than was agreed', 'de-CH': 'Mehr als vereinbart' },
    description: {
      en: 'refuse (default): a call-off over the agreed quantity or outside its days needs a reason from a person who may allow it. warn: it goes through and says so.',
      'de-CH': 'refuse (Standard): Ein Abruf über die vereinbarte Menge oder ausserhalb der Laufzeit braucht eine Begründung von jemandem, der das erlauben darf. warn: Er geht durch und sagt es dir.',
    },
  },
  // US-D03.41 (row orders-pick): one picking list for several orders. A read; off is today.
  {
    key: 'sales_orders.picking_list',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D03', label: { en: 'Sales orders', 'de-CH': 'Aufträge' } },
    label: { en: 'One picking list for several orders', 'de-CH': 'Eine Rüstliste für mehrere Aufträge' },
    description: {
      en: 'off (default): you pick each order by itself. on: you tick several orders and get one list, place by place, with what each order gets.',
      'de-CH': 'off (Standard): Du rüstest jeden Auftrag für sich. on: Du wählst mehrere Aufträge aus und bekommst eine Liste, Platz für Platz, mit dem, was jeder Auftrag erhält.',
    },
  },
  // US-D03.38 (D349, row orders-calc): a day that can be kept, read from the stock timeline. Off is today.
  {
    key: 'sales_orders.date_proposal',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D03', label: { en: 'Sales orders', 'de-CH': 'Aufträge' } },
    label: { en: 'Propose a delivery date', 'de-CH': 'Liefertermin vorschlagen' },
    description: {
      en: 'off (default): you enter the delivery date yourself. on: the order proposes the first day all goods are free, after what other orders were promised.',
      'de-CH': 'off (Standard): Du trägst den Liefertermin selbst ein. on: Der Auftrag schlägt den ersten Tag vor, an dem alle Waren frei sind, nach Abzug von allem, was anderen Aufträgen versprochen ist.',
    },
  },
  {
    key: 'sales_orders.handling_days',
    schema: { type: 'integer', min: 0, max: 60 },
    default: 0,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D03', label: { en: 'Sales orders', 'de-CH': 'Aufträge' } },
    label: { en: 'Days for packing and the way', 'de-CH': 'Tage für Verpacken und Weg' },
    description: {
      en: 'Calendar days added to a proposed delivery date after the goods are there. 0 (default): the day the goods are free.',
      'de-CH': 'Kalendertage, die ein vorgeschlagener Liefertermin nach dem Tag liegt, an dem die Waren da sind. 0 (Standard): der Tag, an dem die Waren frei sind.',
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
  // --- D00, the item page (D324) --------------------------------------------------------------------
  // What everybody's item page is until they choose for themselves (`items.page_layout`, a person's preference with the
  // very same values). It decides what is shown and never what is booked.
  {
    key: 'items.page_layout_default',
    schema: { type: 'enum', values: ['workspace', 'classic'] },
    default: 'workspace',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D00', label: { en: 'Items', 'de-CH': 'Artikel' } },
    label: { en: 'Item page (company default)', 'de-CH': 'Artikelseite (Vorgabe der Firma)' },
    description: {
      en: 'For everybody who has not chosen for themselves. workspace (default): the page with boxes and tabs, stored at once. classic: the form as before.',
      'de-CH': 'Für alle, die nicht selbst gewählt haben. workspace (Standard): die Seite mit Boxen und Registern, sofort gespeichert. classic: das Formular wie bisher.',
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
  // D00 US-D00.54 (G0, D289): how an open draft takes an item change that came after its fill. MONEY PATH (it
  // decides whether a draft's price and VAT code follow the item): human-only, drafted under `issue` on the dial.
  {
    key: 'masterdata.drafts',
    schema: { type: 'enum', values: ['off', 'hint', 'refresh'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'D00', label: { en: 'Items', 'de-CH': 'Artikel' } },
    label: { en: 'Item changes on drafts', 'de-CH': 'Artikeländerungen in Entwürfen' },
    description: {
      en: 'hint: a draft shows «Stammdaten geändert» when a price, VAT code or account it filled from an item has changed, and you take it with one click. refresh: the change is taken when the draft opens. off (default): drafts keep what they were filled with and show nothing. A value you typed is never changed.',
      'de-CH': 'hint: Ein Entwurf zeigt «Stammdaten geändert», wenn sich ein Preis, MWST-Code oder Konto, das er vom Artikel übernommen hat, geändert hat, und du übernimmst es mit einem Klick. refresh: Die Änderung wird beim Öffnen übernommen. off (Standard): Entwürfe behalten, was sie übernommen haben, und zeigen nichts. Ein getippter Wert ändert sich nie.',
    },
  },
  // D00 G1 (US-D00.37, D289): more units per item with a factor to the stock unit. MONEY PATH (a line's quantity
  // converts to stock by the stamped factor and its price converts exactly or is refused): human-only, under `issue`.
  {
    key: 'items.units',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'D00', label: { en: 'Items', 'de-CH': 'Artikel' } },
    label: { en: 'Several units per item', 'de-CH': 'Mehrere Einheiten pro Artikel' },
    description: {
      en: 'off (default): an item has one unit, as today. on: an item carries further units with a factor to its stock unit (a box of 12), and one unit each to buy, sell, price and ship in. A line stamps the factor it was filled with; a quantity or price that does not convert exactly is refused.',
      'de-CH': 'off (Standard): Ein Artikel hat eine Einheit, wie heute. on: Ein Artikel hat weitere Einheiten mit einem Faktor zur Lagereinheit (ein Karton zu 12) und je eine Einheit für Einkauf, Verkauf, Preis und Versand. Eine Position hält den Faktor fest, mit dem sie gefüllt wurde; eine Menge oder ein Preis, die nicht genau aufgehen, werden abgelehnt.',
    },
  },
  // D00 US-D00.37 («gilt ab», 24.12.2026): what a new factor without a day means. MONEY PATH (prices and stock quantities of
  // the lines written from then on convert by it): human-only, under `issue`, like `items.units`.
  {
    key: 'items.unit_change_from',
    schema: { type: 'enum', values: ['correct', 'today'] },
    default: 'correct',
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'D00', label: { en: 'Items', 'de-CH': 'Artikel' } },
    label: { en: 'A new unit factor without a day', 'de-CH': 'Neuer Einheitenfaktor ohne Datum' },
    description: {
      en: 'correct (default): the factor so far was wrong, the new one replaces it for every day. today: the new factor holds from today on, earlier days keep the old one. A change with a day of its own always holds from that day.',
      'de-CH': 'correct (Standard): Der bisherige Faktor war falsch, der neue ersetzt ihn für jeden Tag. today: Der neue Faktor gilt ab heute, frühere Tage behalten den alten. Eine Änderung mit eigenem Datum gilt immer ab diesem Datum.',
    },
  },
  // D00 G1 (US-D00.37, row kopf-uom-site): the company's own conversions between units. MONEY PATH (a line in such a
  // unit converts its quantity to stock and its price by that factor): human-only, under `issue`.
  {
    key: 'items.units_by_company',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'D00', label: { en: 'Items', 'de-CH': 'Artikel' } },
    label: { en: 'Own unit conversions of the company', 'de-CH': 'Eigene Umrechnungen der Firma' },
    description: {
      en: 'off (default): a unit converts by the item\'s own factor or the shared standards (kg, g). on: the company keeps its own table (1 crate = 6 bottles), read after the item\'s own factor and before the standards. Needs items.units.',
      'de-CH': 'off (Standard): Eine Einheit rechnet mit dem Faktor des Artikels oder den gemeinsamen Standards (kg, g) um. on: Die Firma führt eine eigene Tabelle (1 Harass = 6 Flaschen), gelesen nach dem Faktor des Artikels und vor den Standards. Braucht items.units.',
    },
  },
  // D00 G1 (US-D00.48, row preis-approve): a price row waits for a second person. MONEY PATH: human-only, under `issue`.
  {
    key: 'items.price.approval',
    schema: { type: 'enum', values: ['off', 'by_other'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'D00', label: { en: 'Items', 'de-CH': 'Artikel' } },
    label: { en: 'Price changes checked by a second person', 'de-CH': 'Preisänderungen prüft eine zweite Person' },
    description: {
      en: 'off (default): a list price is in force when it is entered. by_other: a new list price waits until another person accepts it; until then the old price stays in force.',
      'de-CH': 'off (Standard): Ein Listenpreis gilt, sobald er erfasst ist. by_other: Ein neuer Listenpreis wartet, bis eine andere Person ihn annimmt; bis dahin gilt der alte Preis.',
    },
  },
  // D00 G1 (US-D00.48, row ort-price-site): price lists scoped to a warehouse. MONEY PATH: human-only, under `issue`.
  {
    key: 'items.price.site_scope',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'D00', label: { en: 'Items', 'de-CH': 'Artikel' } },
    label: { en: 'Price lists per warehouse', 'de-CH': 'Preislisten pro Lager' },
    description: {
      en: 'off (default): price lists belong to a customer or a segment. on: a list can also belong to a warehouse; it prices after the customer and before the item price.',
      'de-CH': 'off (Standard): Preislisten gehören zu einem Kunden oder einem Segment. on: Eine Liste kann auch zu einem Lager gehören; sie gilt nach dem Kunden und vor dem Artikelpreis.',
    },
  },
  // D00 US-D00.4: which list prices a customer in several segments that each have one. MONEY PATH: human-only.
  {
    key: 'items.price.segment_order',
    schema: { type: 'enum', values: ['contact_order', 'lowest_price'] },
    default: 'contact_order',
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'D00', label: { en: 'Items', 'de-CH': 'Artikel' } },
    label: { en: 'Price for a customer in several segments', 'de-CH': 'Preis bei mehreren Segmenten' },
    description: {
      en: 'contact_order (default): the first segment on the customer whose price list has the item decides. lowest_price: the lowest of these list prices applies; prices in different currencies are not compared. A price list of the customer still comes first.',
      'de-CH': 'contact_order (Standard): Es gilt das erste Segment der Kundin, dessen Preisliste den Artikel führt. lowest_price: Es gilt der tiefste dieser Listenpreise; Preise in verschiedenen Währungen werden nicht verglichen. Eine eigene Preisliste der Kundin geht vor.',
    },
  },
  // D00 G1 (US-D00.48, row preis-credit): what an unlinked return line is priced at. MONEY PATH: human-only.
  {
    key: 'items.price.credit',
    schema: { type: 'enum', values: ['same', 'own'] },
    default: 'same',
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'D00', label: { en: 'Items', 'de-CH': 'Artikel' } },
    label: { en: 'Price of a return without an invoice', 'de-CH': 'Preis einer Rücknahme ohne Rechnung' },
    description: {
      en: 'same (default): a return line is priced like a sale. own: a credit line that names no invoice line takes the item credit price when it has one. A credit of an invoice always credits the invoiced price.',
      'de-CH': 'same (Standard): Eine Rücknahme wird wie ein Verkauf bepreist. own: Eine Gutschriftposition ohne Rechnungsposition nimmt den Rücknahmepreis des Artikels, wenn er einen hat. Eine Gutschrift zu einer Rechnung schreibt immer den verrechneten Preis gut.',
    },
  },
  // D00 G1 (US-D00.48, row preis-kit): what a set (an item with components) is priced at when no list row answers.
  // MONEY PATH: human-only, under `issue`.
  {
    key: 'items.price.kit_mode',
    schema: { type: 'enum', values: ['own', 'sum', 'sum_discounted'] },
    default: 'own',
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'D00', label: { en: 'Items', 'de-CH': 'Artikel' } },
    label: { en: 'Price of a set', 'de-CH': 'Preis eines Sets' },
    description: {
      en: 'own (default): a set is priced at its own sales price, as today. sum: at the sum of its components, each at its sales price times its quantity, rounded once. sum_discounted: that sum less the set discount (kitDiscountBp on the item). A list price for the set still wins.',
      'de-CH': 'own (Standard): Ein Set kostet seinen eigenen Verkaufspreis, wie heute. sum: die Summe seiner Bestandteile, je Verkaufspreis mal Menge, einmal gerundet. sum_discounted: diese Summe abzüglich des Set-Rabatts (kitDiscountBp am Artikel). Ein Listenpreis für das Set geht vor.',
    },
  },
  // D04.4a (spec D04 §4.9): price rules, drafts only. MONEY PATH: human-only, under `issue`.
  {
    key: 'items.price.rules',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'D04', label: { en: 'Price rules', 'de-CH': 'Preisregeln' } },
    label: { en: 'Price rules', 'de-CH': 'Preisregeln' },
    description: {
      en: 'off (default): prices come from items and price lists only, as today. on: discounts and surcharges can be written as rules and tried on any price. No quote, order or invoice uses a rule yet.',
      'de-CH': 'off (Standard): Preise kommen nur aus Artikeln und Preislisten, wie heute. on: Rabatte und Zuschläge lassen sich als Regeln erfassen und an jedem Preis ausprobieren. Noch keine Offerte, kein Auftrag und keine Rechnung verwendet eine Regel.',
    },
  },
  {
    key: 'items.price.combine_customer',
    schema: { type: 'enum', values: ['best', 'chain', 'sum'] },
    default: 'best',
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'D04', label: { en: 'Price rules', 'de-CH': 'Preisregeln' } },
    label: { en: 'Several customer discounts', 'de-CH': 'Mehrere Kundenrabatte' },
    description: {
      en: 'best (default): of several customer discounts the one with the lowest price counts. chain: one after the other, each on the price left by the one before. sum: the percents are added and taken off once. Needs items.price.rules.',
      'de-CH': 'best (Standard): Von mehreren Kundenrabatten gilt der mit dem tiefsten Preis. chain: einer nach dem anderen, jeder auf den Preis nach dem vorherigen. sum: Die Prozente werden zusammengezählt und einmal abgezogen. Braucht items.price.rules.',
    },
  },
  {
    key: 'items.price.combine_discount',
    schema: { type: 'enum', values: ['best', 'chain', 'sum'] },
    default: 'best',
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'D04', label: { en: 'Price rules', 'de-CH': 'Preisregeln' } },
    label: { en: 'Several promotions and quantity discounts', 'de-CH': 'Mehrere Aktionen und Mengenrabatte' },
    description: {
      en: 'best (default): of several discounts the one with the lowest price counts. chain: one after the other, each on the price left by the one before. sum: the percents are added and taken off once. The customer discount is worked out before. Needs items.price.rules.',
      'de-CH': 'best (Standard): Von mehreren Rabatten gilt der mit dem tiefsten Preis. chain: einer nach dem anderen, jeder auf den Preis nach dem vorherigen. sum: Die Prozente werden zusammengezählt und einmal abgezogen. Der Kundenrabatt wird vorher gerechnet. Braucht items.price.rules.',
    },
  },
  {
    key: 'items.price.customer_discount_on_own',
    schema: { type: 'enum', values: ['no', 'yes'] },
    default: 'no',
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'D04', label: { en: 'Price rules', 'de-CH': 'Preisregeln' } },
    label: { en: 'Customer discount on the customer\'s own price', 'de-CH': 'Kundenrabatt auf den eigenen Preis der Kundschaft' },
    description: {
      en: 'no (default): a price agreed in the customer\'s own price list is final for customer discounts. yes: the customer discount is taken off that price too. Promotions act on it either way. Needs items.price.rules.',
      'de-CH': 'no (Standard): Ein Preis aus der eigenen Preisliste der Kundschaft bleibt vom Kundenrabatt unberührt. yes: Der Kundenrabatt geht auch von diesem Preis ab. Aktionen wirken in beiden Fällen. Braucht items.price.rules.',
    },
  },
  {
    key: 'items.price.round',
    schema: { type: 'enum', values: ['rappen', 'five'] },
    default: 'rappen',
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'D04', label: { en: 'Price rules', 'de-CH': 'Preisregeln' } },
    label: { en: 'Rounding of a price changed by a rule', 'de-CH': 'Rundung eines Preises nach einer Regel' },
    description: {
      en: 'rappen (default): a price that a rule has changed is rounded to one Rappen. five: to 5 Rappen, in CHF only, and never so that a discount raises a price. A price no rule has changed stays as it is. Needs items.price.rules.',
      'de-CH': 'rappen (Standard): Ein Preis, den eine Regel verändert hat, wird auf einen Rappen gerundet. five: auf 5 Rappen, nur in CHF, und nie so, dass ein Rabatt einen Preis erhöht. Ein Preis, den keine Regel verändert hat, bleibt, wie er ist. Braucht items.price.rules.',
    },
  },
  // D00 slice G3 (US-D00.44, .45, .46; D289, D278 no prison): every key ships at today's behaviour. MONEY PATH (each
  // decides what may post at a warehouse or on a line): human-only, drafted under `issue` on the dial.
  {
    key: 'items.site_records',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'D00', label: { en: 'Items', 'de-CH': 'Artikel' } },
    label: { en: 'Item values per warehouse', 'de-CH': 'Artikelwerte pro Lager' },
    description: {
      en: 'on: an item keeps its own stock type, purchase block, negative-stock rule and reorder values per warehouse, and a warehouse where it is not kept refuses a new movement. off (default): one value per item, exactly as before; existing rows are kept, hidden and ignored.',
      'de-CH': 'on: Ein Artikel hat pro Lager eine eigene Lagerart, Einkaufssperre, Regel für negativen Bestand und eigene Werte zum Nachbestellen, und ein Lager, in dem er nicht geführt wird, lehnt eine neue Bewegung ab. off (Standard): ein Wert pro Artikel wie bisher; bestehende Zeilen bleiben erhalten, verborgen und unbeachtet.',
    },
  },
  {
    key: 'inventory.negative_by_site',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'J01', label: { en: 'Stock', 'de-CH': 'Lager' } },
    label: { en: 'Negative stock per warehouse', 'de-CH': 'Negativer Bestand pro Lager' },
    description: {
      en: 'on: an item\'s warehouse row may allow or forbid negative stock there, ahead of the company rule. off (default): the company rule applies everywhere.',
      'de-CH': 'on: Die Lagerzeile eines Artikels darf negativen Bestand dort erlauben oder verbieten, vor der Firmenregel. off (Standard): Die Firmenregel gilt überall.',
    },
  },
  // D00 slice G3 (US-D00.46, D172, D287): may a person override a `refuse` block once? off (default, today): no
  // override, a blocked line is refused. by_right: a holder of `override_item_block` overrides one line per call,
  // audited once. by_right_reason: the same, and the override carries a reason (the company asked for reasons, D287).
  {
    key: 'items.blocks.override',
    schema: { type: 'enum', values: ['off', 'by_right', 'by_right_reason'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'D00', label: { en: 'Items', 'de-CH': 'Artikel' } },
    label: { en: 'Override an item block', 'de-CH': 'Artikelsperre übersteuern' },
    description: {
      en: 'by_right: a person with the right override_item_block may write one line of an item that is blocked for sale or purchase (refuse), once per call; the override is audited and the line carries the block warning. by_right_reason: the same, with a reason. off (default): a blocked line is refused, exactly as before.',
      'de-CH': 'by_right: Wer das Recht override_item_block hat, darf eine Zeile eines für Verkauf oder Einkauf gesperrten Artikels (refuse) einmal pro Aufruf schreiben; die Übersteuerung wird protokolliert und die Zeile trägt den Sperrhinweis. by_right_reason: dasselbe, mit Grund. off (Standard): Eine gesperrte Zeile wird abgelehnt, wie bisher.',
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
  // D00 US-D00.25: what putting a field back does when the field was changed again since. Recording is not a choice.
  // Human-only: an agent may not decide for itself that a person's later value is overwritten unseen.
  {
    key: 'items.history.restore_changed',
    schema: { type: 'enum', values: ['confirm', 'confirm_reason', 'refuse'] },
    default: 'confirm',
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    humanOnly: true,
    area: { id: 'D00', label: { en: 'Items', 'de-CH': 'Artikel' } },
    label: { en: 'Put back over a later change', 'de-CH': 'Zurücksetzen über eine spätere Änderung' },
    description: {
      en: 'What happens when a field of an item is put back from its history and was changed again since: ask first, ask first with a reason, or refuse.',
      'de-CH': 'Was geschieht, wenn ein Feld eines Artikels aus dem Verlauf zurückgesetzt wird und seither wieder geändert wurde: zuerst fragen, zuerst fragen mit Grund, oder ablehnen.',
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
  // US-D00.71 (owner, 23.12.2026): automatic item numbers. Off in every book; an existing item is never renumbered. The
  // ranges name this book's own categories and prefixes, so neither key travels in a package.
  {
    key: 'items.number.auto',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D00', label: { en: 'Items', 'de-CH': 'Artikel' } },
    portable: 'book',
    label: { en: 'Automatic item numbers', 'de-CH': 'Automatische Artikelnummern' },
    description: {
      en: 'on: a new item without a number gets the next one of its range (items.number.ranges). A typed number stays. off: an item only has the number you type. No item that exists gets another number.',
      'de-CH': 'Ein neuer Artikel ohne Nummer erhält die nächste seines Nummernkreises. Eine eingetippte Nummer bleibt. Bestehende Artikel behalten ihre Nummer.',
    },
  },
  {
    key: 'items.number.ranges',
    schema: { type: 'string', maxLength: 4000 },
    default: '*=####',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D00', label: { en: 'Items', 'de-CH': 'Artikel' } },
    portable: 'book',
    label: { en: 'Item number ranges', 'de-CH': 'Nummernkreise für Artikelnummern' },
    description: {
      en: 'The ranges new items take their number from, joined by commas: <for>=<prefix><####>[@<start>]. <for> is * (every item), product, service or category:<id>; each # is one digit. Example: *=A-####, service=D-###@100. A category goes before a kind, a kind before *. A number is never given twice.',
      'de-CH': 'Woher ein neuer Artikel seine Nummer nimmt. Eine Kategorie geht der Art vor, die Art dem Kreis für alle Artikel. Keine Nummer wird zweimal vergeben.',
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
    ofTheBooks: true,
    area: { id: 'J06', label: { en: 'Stock', 'de-CH': 'Lager' } },
    label: { en: 'Inventory account', 'de-CH': 'Konto für den Lagerbestand' },
    description: {
      en: 'The account number the inventory valuation and landed costs are posted to (default 1200 Vorräte Handelswaren). Before the first posted valuation, its balance is the inventory value the books already hold. While a valuation or landed costs stand on it, it cannot be changed. With other entries on it, or once a closed year or a filed VAT return keeps them there, a change takes a reason: a book with two inventory accounts gets no stock valuation for now. Only a person makes that change, by hand.',
      'de-CH': 'Die Kontonummer, auf die Lagerbewertung und Landkosten gebucht werden (Standard 1200 Vorräte Handelswaren). Vor der ersten gebuchten Bewertung gilt sein Saldo als der Lagerwert, den die Buchhaltung schon führt. Solange eine Bewertung oder Landkosten darauf stehen, lässt es sich nicht ändern. Stehen andere Buchungen darauf oder hält ein abgeschlossenes Jahr oder eine eingereichte MWST-Abrechnung sie fest, braucht die Änderung einen Grund: Ein Buch mit zwei Lagerkonten bekommt vorerst keine Lagerbewertung. Diese Änderung macht nur ein Mensch, von Hand.',
    },
  },
  // Whether writing stock down, or taking a write-down back, needs a reason. Who and when are always kept.
  {
    key: 'valuation.writedown_reason_required',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'J06', label: { en: 'Stock', 'de-CH': 'Lager' } },
    label: { en: 'Require a reason to write stock down', 'de-CH': 'Grund für eine Abwertung am Lager verlangen' },
    description: {
      en: 'off (default): the reason is optional. on: a write-down, and taking one back, is refused without a reason.',
      'de-CH': 'off (Standard): Der Grund ist freiwillig. on: Eine Abwertung und ihre Aufhebung werden ohne Grund abgelehnt.',
    },
  },
  // J06 §12 (critic of the freight repair, 22.12.2026): what the next valuation run does with an amount an earlier run left
  // wrong on the stock account (freight booked twice, a run taken back out of order). Money path, human only.
  {
    key: 'inventory.run_correction',
    schema: { type: 'enum', values: ['book', 'name'] },
    default: 'book',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'J06', label: { en: 'Stock', 'de-CH': 'Lager' } },
    label: { en: 'Amounts an earlier valuation left wrong', 'de-CH': 'Beträge, die eine frühere Bewertung falsch stehen liess' },
    description: {
      en: 'When an earlier stock valuation left a wrong amount on the inventory account, for example freight booked twice, the next valuation corrects it and names the reason (default), or only names it and leaves the books as they are.',
      'de-CH': 'Hat eine frühere Lagerbewertung einen falschen Betrag auf dem Lagerkonto stehen lassen, zum Beispiel doppelt gebuchte Fracht, korrigiert ihn die nächste Bewertung und nennt den Grund (Standard), oder sie nennt ihn nur und lässt die Bücher, wie sie sind.',
    },
  },
  // J06 §12.1 (D332): what a run books or records reaches every later day a run was posted for too.
  {
    key: 'inventory.earlier_day_run',
    schema: { type: 'enum', values: ['refuse', 'name'] },
    default: 'refuse',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'J06', label: { en: 'Stock', 'de-CH': 'Lager' } },
    label: { en: 'Valuations posted or reversed out of order', 'de-CH': 'Bewertungen ausser der Reihe' },
    description: {
      en: 'A valuation for a day before one already booked, or the reversal of one that a later valuation built on. refuse (default): it is not booked, whatever its amount, and TILL names the valuations to reverse first. name: it is booked, and the later day can show a difference until that day is valued again.',
      'de-CH': 'Eine Bewertung für einen Tag vor einer gebuchten, oder das Storno einer Bewertung, auf der eine spätere aufbaut. refuse (Standard): Sie wird nicht gebucht, egal bei welchem Betrag, und TILL nennt die Bewertungen, die zuerst storniert werden. name: Sie wird gebucht, und der spätere Tag kann eine Differenz zeigen, bis er neu bewertet ist.',
    },
  },
  // J06 §10 (D334): each «Berechnen» leaves a draft, and a draft holds the year. No money: nothing is booked either way.
  {
    key: 'inventory.recalculated_draft',
    schema: { type: 'enum', values: ['replace', 'keep'] },
    default: 'replace',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'J06', label: { en: 'Stock', 'de-CH': 'Lager' } },
    label: { en: 'Calculating a stock valuation again', 'de-CH': 'Lagerbewertung neu berechnen' },
    description: {
      en: 'What happens to the draft a person calculated just before for the same day. replace (default): it is discarded when the new one is there. keep: every calculation stays as a draft of its own. A draft of another person or of an agent, and one that waits for a decision, always stays.',
      'de-CH': 'Was mit dem Entwurf geschieht, den eine Person gerade für denselben Tag berechnet hat. replace (Standard): Er wird verworfen, sobald der neue da ist. keep: Jede Berechnung bleibt als eigener Entwurf. Der Entwurf einer anderen Person oder eines Agenten und einer, der auf einen Entscheid wartet, bleibt immer.',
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
  // D01 §12: which acts the automation event `stock.low_stock_reached` listens to. Read by `core/stock/lowStockEvents.ts`.
  {
    key: 'stock.low_stock_from',
    schema: { type: 'enum', values: ['every_movement', 'manual_movement'] },
    default: 'every_movement',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D01', label: { en: 'Stock', 'de-CH': 'Lager' } },
    label: { en: 'Low stock event comes from', 'de-CH': 'Ereignis «Mindestbestand erreicht» kommt aus' },
    description: {
      en: 'every_movement (default): a delivery, a till sale, a count or any other movement that takes an item to its reorder point runs the rules on low stock. manual_movement: only a movement booked by hand does.',
      'de-CH': 'every_movement (Standard): Jede Bewegung, die einen Artikel auf den Mindestbestand bringt, startet die Regeln dazu: Lieferung, Kassenverkauf, Inventur und alle anderen. manual_movement: Nur eine von Hand gebuchte Bewegung startet sie.',
    },
  },
  // D01 §13 (item plan A07): what the one stock read `item_stock` takes off, and what an order over the free quantity does.
  {
    key: 'stock.reservation',
    schema: { type: 'enum', values: ['order_confirmed', 'off'] },
    default: 'order_confirmed',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    // Off, nothing is taken off what is free, so `stock.oversell` would refuse nothing: a person's choice, like that rule.
    humanOnly: true,
    area: { id: 'D01', label: { en: 'Stock', 'de-CH': 'Lager' } },
    label: { en: 'Reserved from', 'de-CH': 'Reserviert ab' },
    description: {
      en: 'order_confirmed (default): the open quantity of a confirmed order is reserved and is not free any more. off: nothing is reserved.',
      'de-CH': 'order_confirmed (Standard): Die offene Menge eines bestätigten Auftrags ist reserviert und nicht mehr frei. off: Es wird nichts reserviert.',
    },
  },
  {
    key: 'stock.inspection_days',
    schema: { type: 'integer', min: -1, max: 60, unit: 'days' },
    default: 1,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D01', label: { en: 'Stock', 'de-CH': 'Lager' } },
    label: { en: 'Goods in inspection are ready after', 'de-CH': 'Ware in Prüfung ist bereit nach' },
    description: {
      en: 'Days after which goods waiting for inspection are counted when somebody asks what is free on a day (default 1). -1: they are never counted before they are accepted.',
      'de-CH': 'Tage, nach denen Ware in Prüfung mitzählt, wenn jemand fragt, was an einem Tag frei ist (Standard 1). -1: Sie zählt erst, wenn sie angenommen ist.',
    },
  },
  // J04 US-J04.9 (row stock-two): how many people count each line. 1 is today.
  {
    key: 'stock.counts_per_line',
    schema: { type: 'integer', min: 1, max: 5 },
    default: 1,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'J04', label: { en: 'Stock', 'de-CH': 'Lager' } },
    label: { en: 'People who count each line', 'de-CH': 'Personen, die jede Zeile zählen' },
    description: {
      en: '1 (default): one count per line. 2 or more: a new stocktake has a figure for a line only when that many people counted the same.',
      'de-CH': '1 (Standard): Jede Zeile wird einmal gezählt. 2 oder mehr: Bei einer neuen Inventur gilt eine Zahl erst, wenn so viele Personen dasselbe gezählt haben.',
    },
  },
  // J01 US-J01.14 (row stock-lot): goods of one lot go into another. Off is today.
  {
    key: 'stock.lot_merge',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'J01', label: { en: 'Stock', 'de-CH': 'Lager' } },
    label: { en: 'Merge lots', 'de-CH': 'Chargen zusammenlegen' },
    description: {
      en: 'off (default): goods keep the lot they came with. on: goods of one lot can be put into another lot of the same item that does not expire later. Quantity and value stay the same, and both lots show it.',
      'de-CH': 'off (Standard): Ware behält die Charge, mit der sie kam. on: Ware einer Charge lässt sich in eine andere Charge desselben Artikels umbuchen, die nicht später abläuft. Menge und Wert bleiben gleich, und beide Chargen zeigen es.',
    },
  },
  // J01 US-J01.19 to .22: from which lot an order takes its goods, and what happens to goods named for another order.
  // Both a person's choice, like `stock.reservation`: off, or on warn, goods promised to one customer go to another.
  {
    key: 'stock.lot_reservation',
    schema: { type: 'enum', values: ['off', 'named', 'first_expired'] },
    default: 'first_expired',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    humanOnly: true,
    area: { id: 'J01', label: { en: 'Stock', 'de-CH': 'Lager' } },
    label: { en: 'Orders reserve lots', 'de-CH': 'Aufträge reservieren Chargen' },
    description: {
      en: 'first_expired (default): goods of a lot named for an order are kept for it; for the rest TILL plans the lot that expires first and lasts long enough. named: only what a person names. off: an order reserves the item and no lot.',
      'de-CH': 'first_expired (Standard): Ware einer Charge, die für einen Auftrag bestimmt ist, bleibt für ihn; für den Rest plant TILL die Charge, die zuerst abläuft und lang genug hält. named: Nur was eine Person bestimmt. off: Ein Auftrag reserviert den Artikel, keine Charge.',
    },
  },
  {
    key: 'stock.lot_reserved_for_other',
    schema: { type: 'enum', values: ['refuse', 'warn'] },
    default: 'refuse',
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    humanOnly: true,
    area: { id: 'J01', label: { en: 'Stock', 'de-CH': 'Lager' } },
    label: { en: 'Issuing goods named for another order', 'de-CH': 'Ware ausgeben, die für einen anderen Auftrag bestimmt ist' },
    description: {
      en: 'refuse (default): goods of a lot that a person named for another order do not leave; a person with the right override_item_block may deliver them once, with a reason. warn: they leave, and the answer names the order.',
      'de-CH': 'refuse (Standard): Ware einer Charge, die für einen anderen Auftrag bestimmt ist, geht nicht hinaus; wer das Recht override_item_block hat, darf sie einmal liefern, mit Grund. warn: Sie geht hinaus, und die Antwort nennt den Auftrag.',
    },
  },
  // J01 US-J01.16 (row lot-md-edit): whether a lot keeps its number once goods moved under it. Read by `lotUpdate`.
  {
    key: 'inventory.lot.number_change',
    schema: { type: 'enum', values: ['before_first_movement', 'always'] },
    default: 'before_first_movement',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'J01', label: { en: 'Stock', 'de-CH': 'Lager' } },
    label: { en: 'Changing a lot number', 'de-CH': 'Chargennummer ändern' },
    description: {
      en: 'before_first_movement (default): a lot number can be changed until the first movement names the lot. always: it can be changed at any time; the change is kept in the history of the lot.',
      'de-CH': 'before_first_movement (Standard): Eine Chargennummer lässt sich ändern, bis die erste Bewegung die Charge nennt. always: Sie lässt sich jederzeit ändern; die Änderung steht im Verlauf der Charge.',
    },
  },
  // J01 US-J01.16 (row lot-md-number-auto): who names a new lot. Read by `lotCreate`.
  {
    key: 'inventory.lot.numbering',
    schema: { type: 'enum', values: ['manual', 'counter', 'day'] },
    default: 'manual',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'J01', label: { en: 'Stock', 'de-CH': 'Lager' } },
    label: { en: 'Lot numbers', 'de-CH': 'Chargennummern' },
    description: {
      en: 'manual (default): you type the number of a new lot. counter: a lot without a number takes the next number of its item, built from the pattern. day: it takes the day as YYMMDD, with -2, -3 when that is taken. A number you type is always kept.',
      'de-CH': 'manual (Standard): Du gibst die Nummer einer neuen Charge ein. counter: Eine Charge ohne Nummer erhält die nächste Nummer ihres Artikels nach dem Muster. day: Sie erhält den Tag als JJMMTT, mit -2, -3, wenn dieser vergeben ist. Eine Nummer, die du eingibst, bleibt immer.',
    },
  },
  // J01 US-J01.16: the pattern `inventory.lot.numbering` = counter builds a number from. Checked when stored (`lotNumberPatternProblem`, a rule in `./settings.ts`).
  {
    key: 'inventory.lot.number_pattern',
    schema: { type: 'string', maxLength: 40 },
    default: '{n:5}',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'J01', label: { en: 'Stock', 'de-CH': 'Lager' } },
    label: { en: 'Pattern of counted lot numbers', 'de-CH': 'Muster der gezählten Chargennummern' },
    description: {
      en: 'Used when lot numbers are counted. {n} is the counter, {n:5} the counter with five digits; {yyyy}, {yy}, {mm} and {dd} are the day. Example: C{yy}-{n:4} gives C26-0001. The pattern needs the counter, takes no other {word}, and the number it builds is at most 60 characters.',
      'de-CH': 'Gilt, wenn Chargennummern gezählt werden. {n} ist der Zähler, {n:5} der Zähler mit fünf Stellen; {yyyy}, {yy}, {mm} und {dd} sind der Tag. Beispiel: C{yy}-{n:4} ergibt C26-0001. Das Muster braucht den Zähler, kennt kein anderes {Wort}, und die Nummer daraus hat höchstens 60 Zeichen.',
    },
  },
  // J01 US-J01.16 (row lot-md-origin): whether the origin of a lot stays once goods moved under it. Read by `lotUpdate`.
  {
    key: 'inventory.lot.origin_change',
    schema: { type: 'enum', values: ['free', 'before_first_movement'] },
    default: 'free',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'J01', label: { en: 'Stock', 'de-CH': 'Lager' } },
    label: { en: 'Changing the country of origin of a lot', 'de-CH': 'Ursprungsland einer Charge ändern' },
    description: {
      en: 'free (default): the country of origin can be changed at any time; the change is kept in the history of the lot. before_first_movement: it stays once a movement names the lot.',
      'de-CH': 'free (Standard): Das Ursprungsland lässt sich jederzeit ändern; die Änderung steht im Verlauf der Charge. before_first_movement: Es bleibt, sobald eine Bewegung die Charge nennt.',
    },
  },
  // J01 US-J01.17 (row lot-date-best): what the last day of a new lot is (LIV, SR 817.022.16, Art. 13 and Anhang 8). Read by `lotCreate`.
  {
    key: 'inventory.lot.day_kind',
    schema: { type: 'enum', values: ['best_before', 'use_by'] },
    default: 'best_before',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'J01', label: { en: 'Stock', 'de-CH': 'Lager' } },
    label: { en: 'Last day of a new lot', 'de-CH': 'Letzter Tag einer neuen Charge' },
    description: {
      en: 'best_before (default): the last day of a new lot is its best-before day. use_by: it is its use-by day. A lot keeps the kind it was created with, and each lot can be changed on its own.',
      'de-CH': 'best_before (Standard): Der letzte Tag einer neuen Charge ist ihr Mindesthaltbarkeitsdatum («mindestens haltbar bis»). use_by: Er ist ihr Verbrauchsdatum («zu verbrauchen bis»). Eine Charge behält die Art, mit der sie angelegt wurde, und jede Charge lässt sich einzeln umstellen.',
    },
  },
  // J01 US-J01.17 (rows lot-date-life, lot-date-item-days, lot-date-round): a new lot takes its days from `lot_item_days`. Read by `lotCreate`.
  {
    key: 'inventory.lot.shelf_life',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'J01', label: { en: 'Stock', 'de-CH': 'Lager' } },
    label: { en: 'Days of a new lot from its item', 'de-CH': 'Tage einer neuen Charge aus dem Artikel' },
    description: {
      en: 'off (default): you enter the days of a lot. on: a new lot takes the days its item names (shelf life, best before, sell by, sell from, retest), counted from the day it was made or, without one, from today. A day you enter is kept.',
      'de-CH': 'off (Standard): Du gibst die Tage einer Charge ein. on: Eine neue Charge erhält die Tage, die ihr Artikel nennt (Haltbarkeit, Mindesthaltbarkeit, Verkaufen bis, Verkaufen ab, Nachprüfung), gerechnet ab dem Tag der Herstellung oder ohne diesen ab heute. Ein Tag, den du eingibst, bleibt.',
    },
  },
  // J01 US-J01.17 (row lot-date-min): a warning when a lot arrives with too few days. Read by `lotCreate` and `lotUpdate`.
  {
    key: 'inventory.lot.min_remaining',
    schema: { type: 'enum', values: ['off', 'warn'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'J01', label: { en: 'Stock', 'de-CH': 'Lager' } },
    label: { en: 'Too few days left on a lot', 'de-CH': 'Zu wenig Resttage einer Charge' },
    description: {
      en: 'off (default): nothing is said. warn: when the last day of a lot leaves fewer days than its item asks for, TILL says so and stores the lot.',
      'de-CH': 'off (Standard): Es wird nichts gemeldet. warn: Bleiben bis zum letzten Tag einer Charge weniger Tage, als ihr Artikel verlangt, meldet TILL das und speichert die Charge.',
    },
  },
  // J01 US-J01.17 (row lot-date-warn): how many days before its last day a lot is marked and raised. 30 was fixed before.
  {
    key: 'stock.expiry_warning_days',
    schema: { type: 'integer', min: 0, max: 3650, unit: 'days' },
    default: 30,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'J01', label: { en: 'Stock', 'de-CH': 'Lager' } },
    label: { en: 'Warn before a lot expires', 'de-CH': 'Vor dem Ablauf einer Charge melden' },
    description: {
      en: 'Days before the last day of a lot from which the lot is marked in the list and raised as an alert, while goods of it are in stock (default 30).',
      'de-CH': 'Tage vor dem letzten Tag einer Charge, ab denen sie in der Liste markiert und als Hinweis gemeldet wird, solange Ware davon am Lager ist (Standard 30).',
    },
  },
  // J02 US-J02.9 (row stock-job): goods taken for a job. Off is today.
  {
    key: 'stock.on_projects',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'J02', label: { en: 'Stock', 'de-CH': 'Lager' } },
    label: { en: 'Take goods for a project', 'de-CH': 'Ware für ein Projekt entnehmen' },
    description: {
      en: 'off (default): a stock movement names no project. on: goods that leave the store or come back can name a project, and the project shows what they cost, by the valuation method of the store. Nothing extra is booked. Goods bought for the project and then taken from the store count once.',
      'de-CH': 'off (Standard): Eine Lagerbewegung nennt kein Projekt. on: Ware, die das Lager verlässt oder zurückkommt, kann ein Projekt nennen, und das Projekt zeigt, was sie kostet, nach der Bewertungsmethode des Lagers. Es wird nichts zusätzlich gebucht. Ware, die für das Projekt gekauft und dann aus dem Lager genommen wurde, zählt einmal.',
    },
  },
  {
    key: 'stock.project_billing',
    schema: { type: 'enum', values: ['by_hand', 'propose'] },
    default: 'by_hand',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'J02', label: { en: 'Stock', 'de-CH': 'Lager' } },
    label: { en: 'Bill goods taken for a project', 'de-CH': 'Ware auf Projekten verrechnen' },
    description: {
      en: 'by_hand (default): you add the goods to the invoice yourself. propose: goods taken for a customer project stand with the open hours and expenses until they are billed, at the sale price for this customer and with the VAT code of the item. Fixed-fee and internal projects are left out. Needs «Take goods for a project».',
      'de-CH': 'by_hand (Standard): Du setzt die Ware selbst auf die Rechnung. propose: Ware für ein Kundenprojekt steht bei den offenen Stunden und Spesen, bis sie verrechnet ist, zum Verkaufspreis für diesen Kunden und mit dem MWST-Code des Artikels. Projekte zum Festpreis und interne Projekte bleiben weg. Braucht «Ware für ein Projekt entnehmen».',
    },
  },
  // J02 US-J02.10 (row stock-dep): containers with a deposit. Off is today.
  {
    key: 'containers.deposits',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'J02', label: { en: 'Stock', 'de-CH': 'Lager' } },
    label: { en: 'Containers with a deposit', 'de-CH': 'Gebinde mit Pfand' },
    description: {
      en: 'off (default): a container is an item like any other. on: you say which items are containers and what travels in them; their price on an invoice is a deposit without VAT that stands as a debt, and TILL knows what each customer still has.',
      'de-CH': 'off (Standard): Ein Gebinde ist ein Artikel wie jeder andere. on: Du sagst, welche Artikel Gebinde sind und was darin reist; ihr Preis auf der Rechnung ist ein Pfand ohne MWST und steht als Schuld in den Büchern, und TILL weiss, was jeder Kunde noch hat.',
    },
  },
  {
    key: 'containers.missing',
    schema: { type: 'enum', values: ['warn', 'refuse', 'off'] },
    default: 'warn',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'J02', label: { en: 'Stock', 'de-CH': 'Lager' } },
    label: { en: 'Containers missing on an invoice', 'de-CH': 'Fehlende Gebinde auf der Rechnung' },
    description: {
      en: 'What happens when an invoice is issued with fewer containers than its goods travel in. warn (default): it is issued and says so. refuse: it is not issued. off: nothing is said.',
      'de-CH': 'Was gilt, wenn du eine Rechnung mit weniger Gebinden ausstellst, als ihre Ware braucht. warn (Standard): Sie wird ausgestellt und sagt es. refuse: Sie wird nicht ausgestellt. off: Es wird nichts gesagt.',
    },
  },
  {
    key: 'containers.follow',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'J02', label: { en: 'Stock', 'de-CH': 'Lager' } },
    label: { en: 'Containers come by themselves', 'de-CH': 'Gebinde kommen von selbst' },
    description: {
      en: 'off (default): an invoice draft says which containers are missing and you add them. on: they come onto the draft with the goods and follow their quantity, with their deposit. A number you change by hand stays.',
      'de-CH': 'off (Standard): Der Rechnungsentwurf sagt, welche Gebinde fehlen, und du ergänzt sie. on: Sie kommen mit der Ware auf den Entwurf und folgen ihrer Menge, mit ihrem Pfand. Eine Zahl, die du von Hand änderst, bleibt.',
    },
  },
  {
    key: 'containers.outer',
    schema: { type: 'enum', values: ['full', 'started'] },
    default: 'full',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'J02', label: { en: 'Stock', 'de-CH': 'Lager' } },
    label: { en: 'When a pallet counts', 'de-CH': 'Ab wann eine Palette zählt' },
    description: {
      en: 'A container that carries other containers, such as a pallet of crates. full (default): it is proposed when it is full, and a few crates travel without one. started: a started one counts too.',
      'de-CH': 'Ein Gebinde, das andere Gebinde trägt, etwa eine Palette mit Harassen. full (Standard): Es wird vorgeschlagen, wenn es voll ist; ein paar Harasse reisen ohne. started: Auch ein angefangenes zählt.',
    },
  },
  {
    key: 'containers.deposit_account',
    schema: { type: 'string', maxLength: 10 },
    default: '2210',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'J02', label: { en: 'Stock', 'de-CH': 'Lager' } },
    label: { en: 'Account for deposits charged', 'de-CH': 'Konto für verrechnete Pfandgelder' },
    description: {
      en: 'The liability account an invoice books the deposit of a container to. 2210 by default; if the chart has none, it is made at the first use. An invoice already issued keeps its account.',
      'de-CH': 'Das Schuldkonto, auf das eine Rechnung das Pfand eines Gebindes bucht. Standard: 2210; fehlt es im Kontenplan, wird es beim ersten Gebrauch angelegt. Eine ausgestellte Rechnung behält ihr Konto.',
    },
  },
  {
    key: 'containers.kept_account',
    schema: { type: 'string', maxLength: 10 },
    default: '',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'J02', label: { en: 'Stock', 'de-CH': 'Lager' } },
    label: { en: 'Revenue account for kept deposits', 'de-CH': 'Ertragskonto für behaltenes Pfand' },
    description: {
      en: 'The revenue account a deposit goes to when the container does not come back. Empty (default): the revenue account for lines without an item.',
      'de-CH': 'Das Ertragskonto für ein Pfand, dessen Gebinde nicht zurückkommt. Leer (Standard): das Ertragskonto für Positionen ohne Artikel.',
    },
  },
  {
    key: 'containers.return_note',
    schema: { type: 'enum', values: ['draft', 'issue'] },
    default: 'draft',
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'J02', label: { en: 'Stock', 'de-CH': 'Lager' } },
    label: { en: 'Credit note for containers that come back', 'de-CH': 'Gutschrift für zurückgebrachte Gebinde' },
    description: {
      en: 'draft (default): the credit note that pays the deposit back waits as a draft. issue: it is issued at once.',
      'de-CH': 'draft (Standard): Die Gutschrift, die das Pfand zurückzahlt, wartet als Entwurf. issue: Sie wird sofort ausgestellt.',
    },
  },
  // J02 US-J02.7 (row stock-ask): a place asks, another sends. Off is today.
  {
    key: 'stock.requests',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'J02', label: { en: 'Stock', 'de-CH': 'Lager' } },
    label: { en: 'Request goods from another location', 'de-CH': 'Ware von einem anderen Lagerort anfordern' },
    description: {
      en: 'off (default): goods are moved without being asked for. on: a location requests goods, another one sends them, and both see what is still open.',
      'de-CH': 'off (Standard): Ware wird ohne Anforderung umgelagert. on: Ein Lagerort fordert Ware an, ein anderer schickt sie, und beide sehen, was noch offen ist.',
    },
  },
  // J02 US-J02.8 (row stock-rep): a movement that repeats is offered, never booked by itself. Off is today.
  {
    key: 'stock.repeats',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'J02', label: { en: 'Stock', 'de-CH': 'Lager' } },
    label: { en: 'Stock movements that repeat', 'de-CH': 'Wiederkehrende Lagerbewegungen' },
    description: {
      en: 'off (default): you enter every movement yourself. on: you write down what goes in, out or to another place every week, for example, and TILL shows when it is due. Nothing is booked until you book the day.',
      'de-CH': 'off (Standard): Du erfasst jede Bewegung selbst. on: Du hältst fest, was zum Beispiel jede Woche ein- oder ausgeht oder umgelagert wird, und TILL zeigt, wann es fällig ist. Gebucht wird erst, wenn du den Tag buchst.',
    },
  },
  {
    key: 'stock.oversell',
    schema: { type: 'enum', values: ['off', 'warn', 'refuse'] },
    default: 'warn',
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    humanOnly: true,
    area: { id: 'D01', label: { en: 'Stock', 'de-CH': 'Lager' } },
    label: { en: 'Confirming more than is free', 'de-CH': 'Mehr bestätigen als frei ist' },
    description: {
      en: 'off: an order is confirmed whatever is free. warn (default): it is confirmed and names the items. refuse: it stays a draft; a person with the right override_item_block may make one exception, with a reason.',
      'de-CH': 'off: Ein Auftrag wird bestätigt, egal was frei ist. warn (Standard): Er wird bestätigt und nennt die Artikel. refuse: Er bleibt ein Entwurf; wer das Recht override_item_block hat, darf eine Ausnahme machen, mit Grund.',
    },
  },
  {
    key: 'sales_orders.backorder_after_reserved',
    schema: { type: 'boolean' },
    default: true,
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    area: { id: 'D03', label: { en: 'Sales orders', 'de-CH': 'Aufträge' } },
    label: { en: 'Backlog counts what earlier orders take', 'de-CH': 'Rückstand rechnet frühere Aufträge ab' },
    description: {
      en: 'off: the backlog of a line is taken against everything on the shelf, so two orders can count the same goods. on (default): what orders due earlier take, and blocked lots, are taken off first.',
      'de-CH': 'off: Der Rückstand einer Zeile rechnet mit allem im Regal, zwei Aufträge können dieselbe Ware zählen. on (Standard): Was früher fällige Aufträge brauchen und gesperrte Chargen gehen zuerst weg.',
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
      en: 'on: TILL asks the npm registry whether a newer version is out and whether we warn about yours, once a day or as releases.update_interval says. ask (default): the Studio asks once. off: TILL never asks.',
      'de-CH': 'on: TILL fragt bei npm nach, ob es eine neuere Version gibt und ob wir vor deiner warnen, einmal am Tag oder wie releases.update_interval sagt. ask (Standard): Das Studio fragt einmal. off: TILL fragt nie.',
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
  // O01 §2d (owner, 24.12.2026, «Warnings inside TILL»): whether this company sees the publisher's warnings about
  // published versions. They come with the version check. It opens no connection of its own: with the check at ask or off nothing is asked.
  // Human-only: a warning tells the person about wrong figures, so an agent never silences it.
  {
    key: 'releases.warnings',
    schema: { type: 'enum', values: ['on', 'off'] },
    default: 'on',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'O00', label: { en: 'Updates', 'de-CH': 'Updates' } },
    label: { en: 'Warnings about this version', 'de-CH': 'Warnungen zu dieser Version' },
    description: {
      en: 'on (default): when we warn about the version you run and the error touches this company, TILL shows one line and your agent hears of it. The warnings arrive with the search for new versions; while releases.update_check is off or not answered, none arrive. off: nothing is shown and your agent does not hear of them in this company. What TILL asks npm stays the same.',
      'de-CH': 'on (Standard): Warnen wir vor der Version, die du nutzt, und betrifft der Fehler dieses Unternehmen, zeigt TILL eine Zeile und dein Agent erfährt es. Die Warnungen kommen mit der Suche nach neuen Versionen; ist releases.update_check aus oder nicht beantwortet, kommen keine. off: In diesem Unternehmen wird nichts gezeigt und dein Agent erfährt nichts davon. Was TILL bei npm fragt, bleibt gleich.',
    },
    humanOnly: true,
    portable: 'computer',
  },
  // O01 §2d, the pick of 25.12.2026 («the system should know if the system is affected, and if not, don't say anything»):
  // whether a warning also shows where its condition does not hold in this company. Off by default: then nothing is said.
  // Human-only like releases.warnings: what a person is told about wrong figures is theirs to set.
  {
    key: 'releases.warnings_unaffected',
    schema: { type: 'enum', values: ['on', 'off'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'O00', label: { en: 'Updates', 'de-CH': 'Updates' } },
    label: { en: 'Warnings also when not affected', 'de-CH': 'Warnungen auch, wenn nicht betroffen' },
    description: {
      en: 'off (default): a warning about the version you run shows only when TILL finds that it touches this company, or cannot tell. on: it also shows, as a calm line, when TILL finds that it does not.',
      'de-CH': 'off (Standard): Eine Warnung zu deiner Version erscheint nur, wenn TILL feststellt, dass sie dieses Unternehmen betrifft, oder es nicht erkennen kann. on: Sie erscheint auch als ruhige Zeile, wenn TILL feststellt, dass sie es nicht betrifft.',
    },
    humanOnly: true,
    portable: 'computer',
  },
  // O01 §2d, the owner's pick of 26.12.2026 («TILL repairs it by itself») and his answer on how: «other options must be a
  // setting». How the version that repairs a warning installs. Human-only: it lets TILL replace its own program and
  // restart, so an agent's change is a Vorschlag a person approves. Not portable: it is about this computer's install.
  {
    key: 'releases.repair_install',
    schema: { type: 'enum', values: ['quiet', 'next_start', 'off'] },
    default: 'quiet',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'O00', label: { en: 'Updates', 'de-CH': 'Updates' } },
    label: { en: 'Install repairs by itself', 'de-CH': 'Korrekturen selbst installieren' },
    description: {
      en: 'Only small versions that repair an error or a security hole we warned about. quiet (default): TILL installs the repair when nobody has worked for releases.repair_quiet_minutes, and restarts once. next_start: when TILL is next started, never while it runs. off: nothing installs by itself, you update with one click. A backup is made first; if the new version does not start, the old one runs again.',
      'de-CH': 'Nur kleine Versionen, die einen Fehler oder eine Lücke beheben, vor der wir gewarnt haben. quiet (Standard): TILL installiert die Korrektur, wenn seit releases.repair_quiet_minutes niemand gearbeitet hat, und startet einmal neu. next_start: wenn TILL das nächste Mal gestartet wird, nie im Betrieb. off: Nichts installiert sich von selbst, du aktualisierst mit einem Klick. Vorher entsteht eine Sicherung; startet die neue Version nicht, läuft die alte wieder.',
    },
    humanOnly: true,
    portable: 'computer',
  },
  // How long nobody (no person, no agent, no job) must have asked anything before `quiet` counts the moment as quiet.
  // Human-only like releases.repair_install: it decides when TILL restarts.
  {
    key: 'releases.repair_quiet_minutes',
    schema: { type: 'integer', min: 1, max: 240 },
    default: 10,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'O00', label: { en: 'Updates', 'de-CH': 'Updates' } },
    label: { en: 'Quiet minutes before a repair installs', 'de-CH': 'Ruhige Minuten, bevor sich eine Korrektur installiert' },
    description: {
      en: 'With releases.repair_install at quiet: how many minutes without a request of a person or an agent, and without a running job, count as a quiet moment. 10 by default.',
      'de-CH': 'Mit releases.repair_install auf quiet: wie viele Minuten ohne Anfrage einer Person oder eines Agenten und ohne laufenden Auftrag als ruhiger Moment gelten. Standard 10.',
    },
    humanOnly: true,
    portable: 'computer',
  },
  // How long the new version has to answer with its version after the switch, before TILL starts the old one again
  // (O01 §2e). Human-only like the two above: it decides when an install counts as failed.
  {
    key: 'releases.repair_answer_seconds',
    schema: { type: 'integer', min: 20, max: 600 },
    default: 90,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'O00', label: { en: 'Updates', 'de-CH': 'Updates' } },
    label: { en: 'Seconds a repair has to start', 'de-CH': 'Sekunden, die eine Korrektur zum Starten hat' },
    description: {
      en: 'After a repair installed by itself, the new version has to answer with its version within this many seconds. If it does not, TILL starts the old version again and installs nothing by itself for that repair. 90 by default; raise it on a slow computer.',
      'de-CH': 'Nachdem sich eine Korrektur selbst installiert hat, muss die neue Version innert so vielen Sekunden mit ihrer Version antworten. Tut sie das nicht, startet TILL die alte Version wieder und installiert diese Korrektur nicht mehr von selbst. Standard 90; auf einem langsamen Computer höher stellen.',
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
    schema: { type: 'enum', values: ['warn', 'allow', 'refuse'] },
    default: 'warn',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'B01', label: { en: 'Time tracking', 'de-CH': 'Zeiterfassung' } },
    label: { en: 'Overlapping entries', 'de-CH': 'Überschneidende Einträge' },
    description: { en: 'Two entries of one person at the same time. warn (default): saved, and named at the entry and before the hours are billed. allow: saved without a word. refuse: not saved.', 'de-CH': 'Zwei Einträge einer Person zur gleichen Zeit. warn (Standard): gespeichert, und beim Eintrag und vor dem Verrechnen genannt. allow: gespeichert ohne Hinweis. refuse: nicht gespeichert.' },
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
  // US-B00.14 and US-B00.15: extra work agreed later, and the Kostendach while time is recorded.
  {
    key: 'projects.addition_raises_ceiling',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'on',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    moneyPath: true,
    area: { id: 'B00', label: { en: 'Projects', 'de-CH': 'Projekte' } },
    label: { en: 'An addition raises the ceiling', 'de-CH': 'Nachtrag erhöht das Kostendach' },
    description: {
      en: 'on (default): extra work agreed later raises the agreed ceiling too. off: only the budget. An addition can differ.',
      'de-CH': 'on (Standard): Ein Nachtrag erhöht auch das Kostendach. off: nur das Budget. Ein Nachtrag kann abweichen.',
    },
  },
  {
    key: 'projects.estimate_follows_work',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'on',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'B00', label: { en: 'Projects', 'de-CH': 'Projekte' } },
    label: { en: 'An estimate goes down with the work', 'de-CH': 'Schätzung sinkt mit der Arbeit' },
    description: {
      en: 'on (default): hours and cost that come in after an estimate use up what is still to come. Bills, material and expenses stay in the end as estimated until more comes in, so when they fall, more is left to come. off: the estimate stays as typed until somebody types a new one.',
      'de-CH': 'on (Standard): Stunden und Kosten, die nach einer Schätzung dazukommen, brauchen den Rest auf. Rechnungen, Material und Spesen bleiben am Schluss wie geschätzt, bis mehr dazukommt: Sinken sie, steigt der Rest. off: Die Schätzung bleibt stehen, bis jemand eine neue erfasst.',
    },
  },
  {
    key: 'projects.first_budget_lock',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'B00', label: { en: 'Projects', 'de-CH': 'Projekte' } },
    label: { en: 'First budget stays fixed', 'de-CH': 'Erstes Budget bleibt fest' },
    description: {
      en: 'off (default): the first budget and the ceiling can be corrected, and every change is kept. on: once the project runs they stay, and more work is an addition.',
      'de-CH': 'off (Standard): Das erste Budget und das Kostendach lassen sich korrigieren, jede Änderung bleibt lesbar. on: Sobald das Projekt läuft, bleiben sie stehen, und mehr Arbeit ist ein Nachtrag.',
    },
  },
  {
    key: 'projects.ceiling_entry',
    schema: { type: 'enum', values: ['off', 'block'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'B00', label: { en: 'Projects', 'de-CH': 'Projekte' } },
    label: { en: 'Time beyond the ceiling', 'de-CH': 'Zeit über dem Kostendach' },
    description: {
      en: 'off (default): billable time is always recorded. block: once the ceiling is used up, billable time needs a reason.',
      'de-CH': 'off (Standard): Verrechenbare Zeit wird immer erfasst. block: Ist das Kostendach erreicht, braucht verrechenbare Zeit einen Grund.',
    },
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
  // US-B02.35: the Kostendach on the invoice from hours, and when it asks for attention.
  {
    key: 'billing.project_ceiling',
    schema: { type: 'enum', values: ['cut', 'hold', 'warn'] },
    default: 'cut',
    owningCapability: 'billing.generate',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'B02', label: { en: 'Billing time', 'de-CH': 'Zeit verrechnen' } },
    label: { en: 'Hours beyond the ceiling', 'de-CH': 'Stunden über dem Kostendach' },
    description: {
      en: 'cut (default): the invoice shows the hours and takes off what goes beyond the agreed ceiling. hold: only the hours within the ceiling go on the invoice, the others stay open. warn: all hours are billed, with a warning. One invoice can differ, with a reason.',
      'de-CH': 'cut (Standard): Die Rechnung zeigt die Stunden und zieht ab, was über das vereinbarte Kostendach geht. hold: Nur die Stunden bis zum Kostendach kommen auf die Rechnung, die anderen bleiben offen. warn: Alle Stunden werden verrechnet, mit einem Hinweis. Eine Rechnung kann abweichen, mit Grund.',
    },
  },
  {
    key: 'billing.ceiling_alert_percent',
    schema: { type: 'integer', min: 0, max: 100, unit: 'percent' },
    default: 80,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'B02', label: { en: 'Billing time', 'de-CH': 'Zeit verrechnen' } },
    label: { en: 'Warn at this share of the ceiling', 'de-CH': 'Warnung ab diesem Anteil des Kostendachs' },
    description: {
      en: 'When the recorded work of a project reaches this share of its ceiling, it stands in the open points. 80 by default, 0 turns it off.',
      'de-CH': 'Erreicht die erfasste Arbeit eines Projekts diesen Anteil des Kostendachs, steht es in den Pendenzen. Standard 80, 0 schaltet es aus.',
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
      en: 'off (default). on: the hours invoice names its project in its note (Projekt: name), next to the customer\'s reference.',
      'de-CH': 'off (Standard). on: Die Stundenrechnung nennt ihr Projekt in der Notiz (Projekt: Name), neben der Referenz der Kundschaft.',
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
    // US-E02.14 (spesen-1): a private part on the company card larger than what the claim owes the person.
    key: 'spesen.person_debt',
    schema: { type: 'enum', values: ['next_claim', 'paid_in', 'refuse'] },
    default: 'next_claim',
    owningCapability: 'spesen.approve',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'E02', label: { en: 'Staff and expenses', 'de-CH': 'Spesen und Personal' } },
    label: { en: 'When a person owes the company', 'de-CH': 'Wenn eine Person der Firma schuldet' },
    description: {
      en: 'What happens when the private part of a card bill is larger than the claim. next_claim (default): the next reimbursement keeps it back. paid_in: the person pays it back. refuse: such a claim cannot be submitted. Each approval can choose differently.',
      'de-CH': 'Was geschieht, wenn der private Teil einer Kartenrechnung grösser ist als die Abrechnung. next_claim (Standard): die nächste Rückerstattung behält ihn zurück. paid_in: die Person zahlt ihn zurück. refuse: eine solche Abrechnung lässt sich nicht einreichen. Jede Genehmigung kann es anders wählen.',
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
      en: 'warn (default): the same amount, currency and day as another line warns, and whoever approves also sees when another person claims it from the same merchant. off: no warning.',
      'de-CH': 'warn (Standard): gleicher Betrag, gleiche Währung und gleicher Tag wie eine andere Position warnt. Wer genehmigt, sieht auch, wenn eine andere Person dasselbe beim selben Anbieter abrechnet. off: keine Warnung.',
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
  // --- D352 (D02 §7f): what a buyer wants to know before an order goes out. Every default is the behaviour before. ---
  {
    key: 'purchasing.order_by',
    schema: { type: 'enum', values: ['off', 'calendar', 'weekday'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Last day to order', 'de-CH': 'Bestellen bis' },
    description: {
      en: 'off (default): no day. calendar: a draft order and a request say the last day to order, the needed day less the lead time. weekday: the same, and a Saturday or Sunday goes back to Friday.',
      'de-CH': 'off (Standard): kein Tag. calendar: Ein Bestellentwurf und ein Bedarf nennen den letzten Bestelltag, den benötigten Tag minus Lieferfrist. weekday: ebenso, und ein Samstag oder Sonntag geht auf den Freitag zurück.',
    },
  },
  {
    key: 'purchasing.order_by_safety_days',
    schema: { type: 'integer', min: 0, max: 365, unit: 'days' },
    default: 0,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Safety days before the last day to order', 'de-CH': 'Reservetage vor dem letzten Bestelltag' },
    description: {
      en: '0 (default): the last day to order is the needed day less the lead time. Otherwise it is this many days earlier.',
      'de-CH': '0 (Standard): Der letzte Bestelltag ist der benötigte Tag minus Lieferfrist. Sonst liegt er um so viele Tage früher.',
    },
  },
  // --- D353 (D02 §7g): an order on hold. ---
  {
    key: 'purchasing.order_hold',
    schema: { type: 'enum', values: ['off', 'send_and_receive', 'send'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Put an order on hold', 'de-CH': 'Bestellung anhalten' },
    description: {
      en: 'off (default): no holds. send_and_receive: an order can be put on hold with a reason; until it is released it is not sent and no goods are received for it. send: it is not sent, goods still come in.',
      'de-CH': 'off (Standard): kein Anhalten. send_and_receive: Eine Bestellung lässt sich mit Grund anhalten; bis zur Freigabe wird sie nicht gesendet und kein Wareneingang dazu erfasst. send: Sie wird nicht gesendet, Ware kommt weiterhin herein.',
    },
  },
  {
    key: 'purchasing.order_hold_release',
    schema: { type: 'enum', values: ['anyone', 'other_person', 'approver'] },
    default: 'anyone',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Who releases a held order', 'de-CH': 'Wer eine angehaltene Bestellung freigibt' },
    description: {
      en: 'anyone (default): everybody who may edit orders. other_person: not the one who put it on hold. approver: only who may also book. Under the last two an agent or an automation cannot release it.',
      'de-CH': 'anyone (Standard): alle, die Bestellungen bearbeiten dürfen. other_person: nicht, wer sie angehalten hat. approver: nur wer auch buchen darf. Bei den letzten beiden kann kein Agent und keine Automatisierung freigeben.',
    },
  },
  {
    key: 'purchasing.minimum_order',
    schema: { type: 'enum', values: ['show', 'refuse', 'refuse_reason', 'off'] },
    default: 'show',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Order below the supplier minimum', 'de-CH': 'Bestellung unter dem Mindestbestellwert' },
    description: {
      en: 'show (default): a draft says what is missing to the minimum of its supplier; nothing is said until you enter one. refuse: it is not sent, only a person can send it anyway, once; an agent can then no longer lower a minimum. refuse_reason: the same, with a reason. off: say nothing.',
      'de-CH': 'show (Standard): Ein Entwurf sagt, was bis zum Mindestbestellwert des Lieferanten fehlt; ohne erfassten Wert erscheint nichts. refuse: Er wird nicht gesendet, nur eine Person kann ihn einmalig trotzdem senden; ein Agent kann dann keinen Mindestbestellwert mehr senken. refuse_reason: ebenso, mit Begründung. off: nichts sagen.',
    },
  },
  {
    key: 'purchasing.bonus_progress',
    schema: { type: 'boolean' },
    default: false,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'A55', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Show how far you are towards the yearly bonus', 'de-CH': 'Stand zum Jahresbonus zeigen' },
    description: {
      en: 'Off (default): the supplier page says nothing about a bonus. On: it shows the volume billed this year, the step reached and what is missing to the next, and you enter the agreement there.',
      'de-CH': 'Aus (Standard): Die Seite des Lieferanten sagt nichts zum Bonus. Ein: Sie zeigt das verrechnete Volumen des Jahres, die erreichte Stufe und was bis zur nächsten fehlt, und du erfasst dort die Vereinbarung.',
    },
  },
  {
    key: 'purchasing.break_hint_percent',
    schema: { type: 'integer', min: 0, max: 100, unit: 'percent' },
    default: 0,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Say when the next price step is near', 'de-CH': 'Auf die nächste Preisstaffel hinweisen' },
    description: {
      en: '0 (default): no hint. Otherwise an order line says when a few pieces more reach a cheaper price, if at most this share of the step is missing. Needs quantity breaks in supplier prices.',
      'de-CH': '0 (Standard): kein Hinweis. Sonst sagt eine Position, wenn wenige Stück mehr einen günstigeren Preis erreichen, sofern höchstens dieser Anteil der Staffel fehlt. Braucht Staffelpreise der Lieferanten.',
    },
  },
  {
    key: 'purchasing.last_prices_shown',
    schema: { type: 'integer', min: 0, max: 20 },
    default: 0,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Last prices beside the price', 'de-CH': 'Letzte Preise beim Preisfeld' },
    description: {
      en: '0 (default): none. Otherwise an order line shows as many of the last prices of its item, from this supplier and from others.',
      'de-CH': '0 (Standard): keine. Sonst zeigt eine Position so viele der letzten Preise ihres Artikels, von diesem Lieferanten und von anderen.',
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
      en: 'off (default): an order changes no supplier price. on_send: when an order is sent, a price becomes the new supplier price from that day when somebody or a paper of the supplier stated it. Prices that TILL filled or converted, and agreed prices, do not.',
      'de-CH': 'off (Standard): Eine Bestellung ändert keinen Lieferantenpreis. on_send: Beim Senden wird ein Preis zum neuen Lieferantenpreis ab diesem Tag, wenn jemand oder ein Papier des Lieferanten ihn genannt hat. Preise, die TILL gefüllt oder umgerechnet hat, und vereinbarte Preise nicht.',
    },
  },
  // D02 7e: a price is per its unit, so the form moves both or neither.
  {
    key: 'purchasing.typed_price_on_change',
    schema: { type: 'enum', values: ['clear', 'keep'] },
    default: 'clear',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Typed price when supplier or item changes', 'de-CH': 'Getippter Preis bei anderem Lieferanten oder Artikel' },
    description: {
      en: 'clear (default): the order form empties the typed price and shows the one of the new supplier or item. keep: the price stays, together with the unit it was typed for.',
      'de-CH': 'clear (Standard): Das Bestellformular leert den getippten Preis und zeigt den des neuen Lieferanten oder Artikels. keep: Der Preis bleibt, zusammen mit der Einheit, für die er getippt wurde.',
    },
  },
  // ek-po-dates: which lines give an order its worked-out day.
  {
    key: 'purchasing.expected_day',
    schema: { type: 'enum', values: ['every_line', 'filled_price'] },
    default: 'every_line',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Expected day of an order', 'de-CH': 'Erwarteter Liefertag einer Bestellung' },
    description: {
      en: 'every_line (default): the longest lead time of all lines, also of those with a typed price, worked out again at every edit. filled_price: only lines whose price TILL filled count, as before, so an edit with typed prices has no day. A typed day always stays.',
      'de-CH': 'every_line (Standard): die längste Lieferfrist aller Zeilen, auch bei getipptem Preis, bei jeder Änderung neu gerechnet. filled_price: nur Zeilen, deren Preis TILL gefüllt hat, wie bisher; eine Änderung mit getippten Preisen hat dann keinen Tag. Ein getippter Tag bleibt immer.',
    },
  },
  // D02 7e: whose word teaches. Every word is stored under both values, so a company can switch later.
  {
    key: 'purchasing.learn_price_word',
    schema: { type: 'enum', values: ['named', 'own'] },
    default: 'named',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Whose word teaches a supplier price', 'de-CH': 'Wessen Wort einen Lieferantenpreis lehrt' },
    description: {
      en: 'named (default): the word of a person or a paper of the supplier, also when an agent passes it on and names whose word it is. own: only a price a person entered with their own seat.',
      'de-CH': 'named (Standard): das Wort einer Person oder ein Papier des Lieferanten, auch wenn ein Agent es weitergibt und sagt, von wem es ist. own: nur ein Preis, den eine Person selbst eingegeben hat.',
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
  // Walk 10, Geld 10 (D186, D172): which bank accounts the money at hand counts (`moneyAtHand`), for the Übersicht's
  // Reichweite, Frei verfügbar and Tiefpunkt, the forecast's `money_at_hand` scope and the Insights liquidity chart
  // alike. A payment plan is per account and never reads it. Nothing books.
  {
    key: 'liquidity.money_at_hand',
    schema: { type: 'enum', values: ['all_accounts', 'base_currency'] },
    default: 'all_accounts',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'A40', label: { en: 'Payment timing', 'de-CH': 'Zahlungsplanung' } },
    label: { en: 'Money at hand', 'de-CH': 'Verfügbares Geld' },
    description: {
      en: 'all_accounts (default): runway, free cash and the low point count every bank account, a foreign-currency one at its book value. base_currency: only the accounts in the base currency.',
      'de-CH': 'all_accounts (Standard): Reichweite, Frei verfügbar und Tiefpunkt zählen jedes Bankkonto, ein Fremdwährungskonto zum Buchwert. base_currency: nur die Konten in der Buchwährung.',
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
  // Ruling S44 (22.12.2026): a request with a line nobody has a price for (no cost stated, no supplier price, no item cost).
  // `always` (default): it waits for an approval whatever the amount limit says, and also where approvals are off.
  // `by_limit`: the unknown part counts CHF 0.00 against the limit, the behaviour before the ruling.
  {
    key: 'requisitions.unpriced_approval',
    schema: { type: 'enum', values: ['always', 'by_limit'] },
    default: 'always',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    humanOnly: true,
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Requisition without a price', 'de-CH': 'Anforderung ohne Preis' },
    description: {
      en: 'always (default): a requisition with a line nobody has a price for needs approval, whatever the amount limit. by_limit: the missing price counts as CHF 0.00 against the limit.',
      'de-CH': 'always (Standard): Eine Anforderung mit einer Zeile, für die niemand einen Preis hat, braucht eine Freigabe, egal wie hoch der Betrag für die Freigabe ist. by_limit: Der fehlende Preis zählt als CHF 0.00.',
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
  // D00 US-D00.45 (ort-safety): how a warehouse's own safety stock enters its reorder line. Read only for a warehouse
  // row that sets one, so with items.site_records off (default) it changes nothing.
  {
    key: 'purchasing.reorder_safety_stock',
    schema: { type: 'enum', values: ['keep_aside', 'in_point'] },
    default: 'keep_aside',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Safety stock when reordering', 'de-CH': 'Sicherheitsbestand beim Nachbestellen' },
    description: {
      en: 'keep_aside (default): the safety stock of a warehouse comes on top of its reorder point. With point 6 and safety stock 2 the warehouse is filled up to 8. in_point: the reorder point already holds it; the higher of the two counts. Read while items.site_records is on.',
      'de-CH': 'keep_aside (Standard): Der Sicherheitsbestand eines Lagers kommt zum Meldebestand dazu. Bei Meldebestand 6 und Sicherheitsbestand 2 wird das Lager bis 8 aufgefüllt. in_point: Er ist im Meldebestand schon enthalten; der höhere der beiden Werte zählt. Gelesen, solange items.site_records auf on steht.',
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
  // What an item fills on a purchase line, of an order or of a bill (`itemPurchaseFill.ts`, `poTaxCode.ts`). D228's
  // name. `all` (default): the item's expense account and input VAT code (else the purchase twin of its sales code,
  // never the sales code), on an order also its text and the supplier's article number. `account_and_vat`: account and
  // code only, the text stays as typed. `none`: nothing, a filled item field does nothing; a VAT-registered book then
  // needs the code on the line (`tax_code_required`). Money path: it decides the expense account and the Vorsteuer code.
  {
    key: 'items.purchase_line.fill',
    schema: { type: 'enum', values: ['all', 'account_and_vat', 'none'] },
    default: 'all',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    humanOnly: true,
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'What picking an item fills on a purchase line', 'de-CH': 'Was die Artikelwahl im Einkauf ausfüllt' },
    description: {
      en: 'all (default): the expense account and the input VAT code come from the item, on an order also the text and the supplier article number. account_and_vat: only the account and the VAT code. none: nothing; you state both yourself.',
      'de-CH': 'all (Standard): Aufwandkonto und MWST-Code Einkauf kommen vom Artikel, in der Bestellung auch Text und Artikelnummer des Lieferanten. account_and_vat: nur Konto und MWST-Code. none: nichts; du gibst beides selbst an.',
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
  // D284 point 5 (owner, 17.12.2026, Freigaben dec-6 `eng-threshold`): ONE comparison for every approval threshold
  // (bill, payment run, order, order change, requisition). `from` (default) is «ab», this amount and more (`>=`);
  // `above` is «über», more than this amount (`>`). Read by `reachesThresholdIn` (`./thresholdRule.ts`).
  {
    key: 'approvals.threshold_rule',
    schema: { type: 'enum', values: ['from', 'above'] },
    default: 'from',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    moneyPath: true,
    humanOnly: true,
    area: { id: 'D284', label: { en: 'Approvals', 'de-CH': 'Freigaben' } },
    label: { en: 'Approval thresholds count', 'de-CH': 'Freigabe-Schwellen gelten' },
    description: {
      en: 'from (default): an amount equal to a threshold needs an approval too (from this amount). above: only an amount higher than the threshold. Applies to bills, payment runs, orders, order changes and requisitions alike.',
      'de-CH': 'from (Standard): Ein Betrag genau auf der Schwelle braucht auch eine Freigabe (ab diesem Betrag). above: nur ein Betrag über der Schwelle. Gilt für Rechnungen, Zahlungsläufe, Bestellungen, Bestelländerungen und Anforderungen gleich.',
    },
  },
  // Owner, 26.12.2026: a second person approves a cancellation, off by default (`../access/secondPerson.ts`).
  {
    key: 'approvals.cancel_bookings',
    schema: { type: 'enum', values: ['off', 'other_person'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    moneyPath: true,
    humanOnly: true,
    area: { id: 'D284', label: { en: 'Approvals', 'de-CH': 'Freigaben' } },
    label: { en: 'A second person approves cancelling', 'de-CH': 'Stornieren gibt eine zweite Person frei' },
    description: {
      en: 'off (default): whoever has the right cancels at once. other_person: whoever cancels a booking asks, and it is taken back only when another person with the right to cancel approves the request. What an agent proposes needs two people too, and a rule only proposes.',
      'de-CH': 'off (Standard): Wer das Recht hat, storniert sofort. other_person: Wer eine Buchung storniert, stellt eine Anfrage, und storniert wird erst, wenn eine andere Person mit dem Recht zum Stornieren sie freigibt. Auch einen Vorschlag des Agenten geben zwei Personen frei, und eine Regel schlägt nur vor.',
    },
  },
  // D281 `sod-amend-self`, `sod-one-key` (owner, 17.12.2026): "not the same person" for an order and an order change.
  // `off` (default, today): whoever holds `post` approves, the person who entered it too. `other_person`: the approval
  // of an order is refused to the person who created it, the approval of an order change to the person who entered
  // it. The same two values as every other per-kind four-eyes key (`../access/fourEyes.ts`).
  {
    key: 'purchasing.approve_by_other',
    schema: { type: 'enum', values: ['off', 'other_person'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    moneyPath: true,
    humanOnly: true,
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Order approved by another person', 'de-CH': 'Bestellung gibt eine andere Person frei' },
    description: {
      en: 'off (default): whoever may approve approves an order or an order change, also the person who entered it. other_person: the person who created the order, or entered the order change, may not approve it.',
      'de-CH': 'off (Standard): Wer freigeben darf, gibt eine Bestellung oder Bestelländerung frei, auch wer sie erfasst hat. other_person: Wer die Bestellung erstellt oder die Änderung erfasst hat, darf sie nicht freigeben.',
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
  // ek-line-unit: what a NEED counted in the main unit (the reorder list, a requisition, a drop shipment) becomes on an
  // order to a supplier who prices per carton. `whole_units` (default): whole cartons, rounded up, both quantities said.
  // `loose`: the exact quantity in the main unit at the carton price divided by its factor. Read only while
  // `purchasing.purchase_units` is on. One differing case: the drafted line is edited (`po_upsert`).
  {
    key: 'purchasing.need_rounding',
    schema: { type: 'enum', values: ['whole_units', 'loose'] },
    default: 'whole_units',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Need in whole purchase units', 'de-CH': 'Bedarf in ganzen Einkaufseinheiten' },
    description: {
      en: 'whole_units (default): a need of 10 pieces orders 1 carton of 12. loose: it orders 10 pieces, at the carton price divided by 12. Applies to the reorder list, a requisition and a drop shipment, while purchase units are on. A line you type counts as you type it.',
      'de-CH': 'whole_units (Standard): Ein Bedarf von 10 Stück bestellt 1 Karton zu 12. loose: Er bestellt 10 Stück zum Kartonpreis geteilt durch 12. Gilt für Nachbestellen, Anforderung und Streckengeschäft, solange die Einkaufseinheiten eingeschaltet sind. Eine Position, die du selbst erfasst, zählt so, wie du sie erfasst.',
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
  // D354 buy-places: one order for several branches. Off (default): the whole order goes to one place.
  {
    key: 'purchasing.line_places',
    schema: { type: 'boolean' },
    default: false,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Delivery place per line', 'de-CH': 'Lieferort pro Position' },
    description: {
      en: 'On: each order line can go to its own storage location. The order prints the addresses, and each branch receives its own lines. A line of a blanket order can name the agreed place too: a call-off says when it goes elsewhere. Off (default): the whole order goes to one place.',
      'de-CH': 'Ein: Jede Bestellposition kann an einen eigenen Lagerort gehen. Die Bestellung druckt die Adressen, und jede Filiale nimmt ihre eigenen Positionen an. Auch die Position einer Rahmenbestellung kann den vereinbarten Ort nennen: Ein Abruf sagt, wenn er an einen anderen geht. Aus (Standard): Die ganze Bestellung geht an einen Ort.',
    },
  },
  // D02 7h: a call-off line that names no agreement line draws on the first one of its item. Where the item stands on
  // lines that differ in price, unit or place, this says whether that is named. The line drawn on is the same in all three.
  {
    key: 'purchasing.agreement_line_unnamed',
    schema: { type: 'enum', values: ['warn', 'silent', 'refuse'] },
    default: 'warn',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Call-off that does not say which blanket order line', 'de-CH': 'Abruf ohne Angabe der Rahmenposition' },
    description: {
      en: 'For an item that stands on several lines of a blanket order with different prices, units or places. warn (default): the call-off takes the first line and says so. silent: it takes the first line and says nothing. refuse: it is not saved until it names the line; a line added by hand in the order form cannot name it yet, «Call off» on the blanket order and an agent can.',
      'de-CH': 'Für einen Artikel, der auf mehreren Positionen einer Rahmenbestellung mit verschiedenen Preisen, Einheiten oder Orten steht. warn (Standard): Der Abruf nimmt die erste Position und sagt es. silent: Er nimmt die erste und sagt nichts. refuse: Er wird erst gespeichert, wenn er die Position nennt; eine von Hand hinzugefügte Position im Bestellformular kann das noch nicht, «Abrufen» auf der Rahmenbestellung und ein Agent schon.',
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
  // --- D353 (US-A55.8): the supplier's yes before goods go back. ---
  {
    key: 'supplier_returns.agreement',
    schema: { type: 'enum', values: ['off', 'optional', 'required', 'required_reason'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    humanOnly: true,
    moneyPath: true,
    area: { id: 'D02', label: { en: 'Purchasing', 'de-CH': 'Einkauf' } },
    label: { en: 'Agree a return with the supplier first', 'de-CH': 'Rücksendung zuerst vereinbaren' },
    description: {
      en: 'off (default): a return is sent without asking. optional: you can record that you asked and what the supplier answered. required: goods are sent only once the supplier has agreed; one return can be sent anyway, recorded in the audit trail. required_reason: sending anyway also needs a reason.',
      'de-CH': 'off (Standard): Eine Rücksendung geht ohne Rückfrage raus. optional: Du kannst festhalten, dass du gefragt hast und was der Lieferant geantwortet hat. required: Ware geht erst zurück, wenn der Lieferant zugesagt hat; eine einzelne Rücksendung lässt sich trotzdem senden, das steht im Protokoll. required_reason: Trotzdem senden braucht zusätzlich einen Grund.',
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
      en: 'value (default): in one copy the same real value always gets the same fake value (an IBAN, a name), drawn with a secret key made for that copy and never stored, so links between entries still hold. row: every row gets its own fake value, drawn with the same secret key; two contacts with the same IBAN then show two different ones. Only a person can change this.',
      'de-CH': 'value (Standard): In einer Kopie erhält derselbe echte Wert immer denselben Ersatzwert (eine IBAN, ein Name), gezogen mit einem geheimen Schlüssel, der nur für diese Kopie entsteht und nie gespeichert wird; Verknüpfungen zwischen Einträgen bleiben so erhalten. row: Jede Zeile erhält ihren eigenen Ersatzwert, gezogen mit demselben geheimen Schlüssel; zwei Kontakte mit derselben IBAN zeigen dann zwei verschiedene. Nur eine Person kann das ändern.',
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
  // D344 part 2: more time on an invoice, one reminder changed, an amount held back.
  ...RECEIVABLE_SETTINGS,
  // D344 (erp-open): what TILL asks and checks when a customer payment is recorded or taken off an invoice, one module.
  ...PAYMENT_CHECK_SETTINGS,
  // D285 (Kostenrechnung) and D283 point 5 (OR Art. 959a Abs. 4): the confirmed Fix rows' keys, one module.
  ...KOSTENRECHNUNG_SETTINGS,
  // A46 K2: the company's own Konzernkonto keys (the group keys are `GROUP_HOLDER_SETTINGS`, resolved below).
  ...GROUP_COMPANY_SETTINGS,
  // D257 item 1 (owner, 30.11.2026): the book's areas of the menu, chosen on "Anlegen" by the Betriebsart.
  ...BOOK_AREA_SETTINGS,
  // US-A24.30, start-1 (22.12.2026): whether the menu leaves out a page a person cannot open.
  ...MENU_SETTINGS,
  // A04 (owner, 02.12.2026): the opening-balance step's difference account.
  ...OPENING_SETTINGS,
  // The Einrichten hub (owner pick 02.12.2026): the business questions of "Dein Betrieb" and the hub's own keys.
  ...SETUP_SETTINGS,
  ...FIRST_RUN_SETTINGS,
  // --- A25 §11, the page Prüfung (D311, 22.12.2026) -------------------------------------------------
  // What TILL looks for in `review_checks`. A check only points at an entry, so a wrong one costs a look and a missing
  // one costs a mistake nobody saw: only a person switches them (`humanOnly`), never the seat whose entries they check.
  {
    key: 'review.check_receipt',
    schema: { type: 'boolean' },
    default: true,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    humanOnly: true,
    area: { id: 'A25', label: { en: 'Review', 'de-CH': 'Prüfung' } },
    label: { en: 'Check for: no receipt', 'de-CH': 'Prüfen auf: kein Beleg' },
    description: {
      en: 'On (default): the review page points at an entry that needs a receipt and has none, by the rule of the Bank list. Off: it does not look for it.',
      'de-CH': 'Ein (Standard): Die Prüfung zeigt auf eine Buchung, die einen Beleg braucht und keinen hat, nach der Regel der Bankliste. Aus: Sie sucht nicht danach.',
    },
  },
  {
    key: 'review.check_account',
    schema: { type: 'boolean' },
    default: true,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    humanOnly: true,
    area: { id: 'A25', label: { en: 'Review', 'de-CH': 'Prüfung' } },
    label: { en: 'Check for: another account', 'de-CH': 'Prüfen auf: anderes Konto' },
    description: {
      en: 'On (default): the review page points at a supplier booked at least three times before, never on this account. Off: it does not look for it.',
      'de-CH': 'Ein (Standard): Die Prüfung zeigt auf eine Buchung, deren Lieferant schon mindestens dreimal gebucht wurde, nie auf dieses Konto. Aus: Sie sucht nicht danach.',
    },
  },
  {
    key: 'review.check_tax',
    schema: { type: 'boolean' },
    default: true,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    humanOnly: true,
    area: { id: 'A25', label: { en: 'Review', 'de-CH': 'Prüfung' } },
    label: { en: 'Check for: other VAT', 'de-CH': 'Prüfen auf: andere MWST' },
    description: {
      en: 'On (default): the review page points at a supplier booked at least three times before, never with this tax code. Off: it does not look for it.',
      'de-CH': 'Ein (Standard): Die Prüfung zeigt auf eine Buchung, deren Lieferant schon mindestens dreimal gebucht wurde, nie mit diesem Steuercode. Aus: Sie sucht nicht danach.',
    },
  },
  {
    key: 'review.check_foreign_supplier',
    schema: { type: 'boolean' },
    default: true,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    humanOnly: true,
    area: { id: 'A25', label: { en: 'Review', 'de-CH': 'Prüfung' } },
    label: { en: 'Check for: from abroad without Bezugsteuer', 'de-CH': 'Prüfen auf: Ausland ohne Bezugsteuer' },
    description: {
      en: 'On (default): the review page points at software, hosting or advertising (accounts 657x, 660x, 661x) of a supplier with an address abroad and without a Swiss MWST number that was booked without a Bezugsteuer code. Only in a company registered for MWST. Off: it does not look for it.',
      'de-CH': 'Ein (Standard): Die Prüfung zeigt auf Software, Hosting oder Werbung (Konten 657x, 660x, 661x) von einem Lieferanten mit Adresse im Ausland und ohne Schweizer MWST-Nummer, die ohne Bezugsteuer-Code gebucht ist. Nur bei einer Firma, die MWST abrechnet. Aus: Sie sucht nicht danach.',
    },
  },
  {
    key: 'review.check_no_code',
    schema: { type: 'boolean' },
    default: true,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    humanOnly: true,
    area: { id: 'A25', label: { en: 'Review', 'de-CH': 'Prüfung' } },
    label: { en: 'Check for: no VAT code', 'de-CH': 'Prüfen auf: ohne MWST-Code' },
    description: {
      en: 'On (default): the review page points at income without a VAT code and, under the effective method, at a cost typed by hand, by the agent, from the bank or from an import without one. Quiet for costs of wages and social insurance, depreciation, interest and bank charges and direct taxes, and where somebody said that a cost has no VAT. Off: it does not look for it. The step in the closing follows the same rule and stays.',
      'de-CH': 'Ein (Standard): Die Prüfung zeigt auf Erträge ohne MWST-Code und bei effektiver Abrechnung auf Aufwand ohne Code, der von Hand, vom Agenten, aus der Bank oder aus einem Import gebucht ist. Sie schweigt beim Aufwand für Löhne und Sozialversicherungen, Abschreibungen, Zinsen und Bankspesen, direkte Steuern und dort, wo jemand gesagt hat, dass ein Aufwand keine MWST hat. Aus: Sie sucht nicht danach. Der Schritt im Abschluss folgt derselben Regel und bleibt.',
    },
  },
  {
    key: 'review.check_round',
    schema: { type: 'boolean' },
    default: true,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    humanOnly: true,
    area: { id: 'A25', label: { en: 'Review', 'de-CH': 'Prüfung' } },
    label: { en: 'Check for: round amount', 'de-CH': 'Prüfen auf: runder Betrag' },
    description: {
      en: 'On (default): the review page points at a round amount booked by hand, by the agent or from the bank. Off: it does not look for it.',
      'de-CH': 'Ein (Standard): Die Prüfung zeigt auf einen runden Betrag, der von Hand, vom Agenten oder ab der Bank gebucht wurde. Aus: Sie sucht nicht danach.',
    },
  },
  {
    key: 'review.check_duplicate',
    schema: { type: 'boolean' },
    default: true,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    humanOnly: true,
    area: { id: 'A25', label: { en: 'Review', 'de-CH': 'Prüfung' } },
    label: { en: 'Check for: booked twice', 'de-CH': 'Prüfen auf: doppelt gebucht' },
    description: {
      en: 'On (default): the review page points at the same supplier and amount as an entry of the seven days before. Off: it does not look for it.',
      'de-CH': 'Ein (Standard): Die Prüfung zeigt auf eine Buchung mit gleichem Lieferanten und Betrag wie eine andere in den sieben Tagen davor. Aus: Sie sucht nicht danach.',
    },
  },
  {
    key: 'review.round_from_minor',
    schema: { type: 'integer', min: 10000, max: 100000000 },
    default: 100000,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    humanOnly: true,
    area: { id: 'A25', label: { en: 'Review', 'de-CH': 'Prüfung' } },
    label: { en: 'Round amount: multiples of', 'de-CH': 'Runder Betrag: Vielfache von' },
    description: {
      en: "In Rappen; 100000 (default) is CHF 1'000. The review page points at an entry booked by hand, by the agent or from the bank whose amount is a multiple of it.",
      'de-CH': "In Rappen; 100000 (Standard) sind CHF 1'000. Die Prüfung zeigt auf eine von Hand, vom Agenten oder ab der Bank gebuchte Buchung, deren Betrag ein Vielfaches davon ist.",
    },
  },
  {
    key: 'review.default_view',
    schema: { type: 'enum', values: ['odd', 'list', 'one_by_one'] },
    default: 'odd',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'A25', label: { en: 'Review', 'de-CH': 'Prüfung' } },
    label: { en: 'View of the review page', 'de-CH': 'Ansicht der Prüfung' },
    description: {
      en: 'odd (default): what stands out comes first with its reason, the rest is approved together. list: every entry in one list. one_by_one: one entry at a time beside its receipt. The default for everybody; each person can choose their own in the page gear.',
      'de-CH': 'odd (Standard): Was auffällt, steht zuoberst mit seinem Grund, der Rest wird zusammen freigegeben. list: jede Buchung in einer Liste. one_by_one: eine Buchung nach der anderen neben ihrem Beleg. Gilt für alle; jede Person kann im Zahnrad der Seite selbst wählen.',
    },
  },
  {
    key: 'review.default_after_approve',
    schema: { type: 'enum', values: ['stay', 'next'] },
    default: 'stay',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'A25', label: { en: 'Review', 'de-CH': 'Prüfung' } },
    label: { en: 'After approving', 'de-CH': 'Nach dem Freigeben' },
    description: {
      en: 'stay (default): the list stays as it is. next: the next entry to look at opens at once. The default for everybody; each person can choose their own in the page gear.',
      'de-CH': 'stay (Standard): Die Liste bleibt, wie sie ist. next: Die nächste Buchung zum Ansehen öffnet sich gleich. Gilt für alle; jede Person kann im Zahnrad der Seite selbst wählen.',
    },
  },
  {
    key: 'review.default_row_acts',
    schema: { type: 'enum', values: ['hover', 'always'] },
    default: 'hover',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'A25', label: { en: 'Review', 'de-CH': 'Prüfung' } },
    label: { en: 'Mark and note in the row', 'de-CH': 'Markieren und Notiz in der Zeile' },
    description: {
      en: 'hover (default): the two icons show in the row a person is on, always without a mouse. always: in every row. The default for everybody; each person can choose their own in the page gear.',
      'de-CH': 'hover (Standard): Die beiden Zeichen stehen in der Zeile, auf der jemand ist, ohne Maus immer. always: in jeder Zeile. Gilt für alle; jede Person kann im Zahnrad der Seite selbst wählen.',
    },
  },
  {
    key: 'review.default_vat_column',
    schema: { type: 'enum', values: ['hide', 'show'] },
    default: 'hide',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'A25', label: { en: 'Review', 'de-CH': 'Prüfung' } },
    label: { en: 'VAT in the review list', 'de-CH': 'MWST in der Prüfliste' },
    description: {
      en: 'hide (default): the VAT stands in the opened entry, and as the reason where it is odd. show: a column of its own. The default for everybody; each person can choose their own in the page gear.',
      'de-CH': 'hide (Standard): Die MWST steht in der offenen Buchung, und als Grund, wo sie auffällt. show: eine eigene Spalte. Gilt für alle; jede Person kann im Zahnrad der Seite selbst wählen.',
    },
  },
  {
    key: 'review.default_reason_place',
    schema: { type: 'enum', values: ['right', 'front'] },
    default: 'right',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'A25', label: { en: 'Review', 'de-CH': 'Prüfung' } },
    label: { en: 'Where the reason stands', 'de-CH': 'Wo der Grund steht' },
    description: {
      en: 'right (default): the reason closes the row, after the receipt. front: it stands first, before the date. The same for everybody.',
      'de-CH': 'right (Standard): Der Grund steht am Ende der Zeile, nach dem Beleg. front: Er steht zuerst, vor dem Datum. Gilt für alle.',
    },
  },
  // A08 §11 (reports-2, D311 point 2): how Berichte is laid out for whoever chose nothing themselves (`reports.page_layout`).
  {
    key: 'reports.layout',
    schema: { type: 'enum', values: ['shelf', 'tabs'] },
    default: 'shelf',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'A08', label: { en: 'Reports', 'de-CH': 'Berichte' } },
    label: { en: 'Reports page as', 'de-CH': 'Berichte zeigen als' },
    description: {
      en: 'Shelf (default): the statements and own reports stand beside the open one. Tabs: the statements as tabs above it. Each person can choose their own.',
      'de-CH': 'Regal (Standard): Auswertungen und eigene Berichte stehen neben dem offenen Bericht. Reiter: die Auswertungen als Reiter darüber. Jede Person kann für sich wählen.',
    },
  },
  // The owner's rule of 22.12.2026: what they decide is a default an admin can change. The two `_default` keys hold for
  // whoever chose nothing themselves (`reports.start`, `reports.zero_lines`). None of them changes a figure or a file.
  {
    key: 'reports.start_default',
    schema: { type: 'enum', values: ['balance', 'income', 'trial'] },
    default: 'balance',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'A08', label: { en: 'Reports', 'de-CH': 'Berichte' } },
    label: { en: 'Reports opens on', 'de-CH': 'Berichte öffnet mit' },
    description: {
      en: 'The statement the Reports page shows first: balance sheet (default), income statement or trial balance. Each person can choose their own.',
      'de-CH': 'Die Auswertung, die Berichte zuerst zeigt: Bilanz (Standard), Erfolgsrechnung oder Saldenbilanz. Jede Person kann für sich wählen.',
    },
  },
  {
    key: 'reports.zero_lines_default',
    schema: { type: 'enum', values: ['show', 'hide'] },
    default: 'show',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'A08', label: { en: 'Reports', 'de-CH': 'Berichte' } },
    label: { en: 'Lines without a balance', 'de-CH': 'Zeilen ohne Saldo' },
    description: {
      en: 'Shown (default) or hidden on the Reports page. Totals and files stay the same. Each person can choose their own.',
      'de-CH': 'Zeigen (Standard) oder ausblenden, auf der Seite Berichte. Totale und Dateien bleiben gleich. Jede Person kann für sich wählen.',
    },
  },
  {
    key: 'reports.open_prior_year',
    schema: { type: 'enum', values: ['own_line', 'run_on'] },
    default: 'own_line',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'A08', label: { en: 'Reports', 'de-CH': 'Berichte' } },
    label: { en: 'Last year still open', 'de-CH': 'Vorjahr noch offen' },
    description: {
      en: 'Trial balance and account sheet: income and expense accounts start the new year at zero and the result of the open years is one line of its own (default), or the figures run on until the year is closed.',
      'de-CH': 'Saldenbilanz und Kontoblatt: Ertrags- und Aufwandkonten beginnen das neue Jahr bei null, das Ergebnis der offenen Jahre steht auf einer eigenen Zeile (Standard). Oder die Beträge laufen weiter, bis das Jahr abgeschlossen ist.',
    },
  },
  {
    key: 'reports.trial_closing_entry',
    schema: { type: 'enum', values: ['before', 'after'] },
    default: 'before',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'A08', label: { en: 'Reports', 'de-CH': 'Berichte' } },
    label: { en: 'Closed year in the trial balance', 'de-CH': 'Abgeschlossenes Jahr in der Saldenbilanz' },
    description: {
      en: 'Trial balance and account sheet of a closed year: as it stood before the closing entry (default), or after it, with every income and expense account at zero. The balance sheet always shows the result of the year.',
      'de-CH': 'Saldenbilanz und Kontoblatt eines abgeschlossenen Jahres: Stand vor der Abschlussbuchung (Standard) oder danach, dann stehen alle Ertrags- und Aufwandkonten auf null. Die Bilanz zeigt immer das Ergebnis des Jahres.',
    },
  },
  {
    key: 'reports.overdrawn_bank',
    schema: { type: 'enum', values: ['debt', 'assets'] },
    default: 'debt',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'A08', label: { en: 'Reports', 'de-CH': 'Berichte' } },
    label: { en: 'Overdrawn bank account', 'de-CH': 'Überzogenes Bankkonto' },
    description: {
      en: 'Balance sheet and its key figures: a bank account below zero stands among the short-term debts (default), or it reduces the assets. The law does not let assets and debts be set off against each other (OR 958c), so choose the second only for figures that must match an older report.',
      'de-CH': 'Bilanz und ihre Kennzahlen: Ein Bankkonto unter null steht beim kurzfristigen Fremdkapital (Standard) oder verkleinert die Aktiven. Das Gesetz lässt Aktiven und Schulden nicht verrechnen (OR 958c); wähle das Zweite nur für Zahlen, die zu einem älteren Bericht passen müssen.',
    },
  },
  {
    key: 'reports.closing_total',
    schema: { type: 'enum', values: ['files', 'page'] },
    default: 'files',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'A08', label: { en: 'Reports', 'de-CH': 'Berichte' } },
    label: { en: 'Total at the bottom', 'de-CH': 'Total am Schluss' },
    description: {
      en: 'In the files only (default), or on the page too. The same figure always stands at the top of the balance sheet and the income statement.',
      'de-CH': 'Nur in den Dateien (Standard) oder auch auf der Seite. Dieselbe Zahl steht in Bilanz und Erfolgsrechnung immer zuoberst.',
    },
  },
  {
    key: 'reports.negative_figures',
    schema: { type: 'enum', values: ['loss', 'sign', 'ink'] },
    default: 'loss',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'A08', label: { en: 'Reports', 'de-CH': 'Berichte' } },
    label: { en: 'Minus figures in red', 'de-CH': 'Minusbeträge rot' },
    description: {
      en: 'Only a loss (default), the minus sign of every figure below zero, or none. For the Reports page.',
      'de-CH': 'Nur ein Verlust (Standard), das Minuszeichen jedes Betrags unter null, oder keine. Gilt für die Seite Berichte.',
    },
  },
  // A16 US-A16.21 (owner, 22.12.2026): what everybody starts with on Offene Posten.
  ...OPEN_ITEMS_SETTINGS,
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

assertSettingsRegistry([...SETTINGS, ...GROUP_HOLDER_SETTINGS]);
for (const s of SETTINGS) if (s.holder === 'group') throw new Error(`settings registry: the group key '${s.key}' belongs in GROUP_HOLDER_SETTINGS`);
for (const s of GROUP_HOLDER_SETTINGS) if (s.holder !== 'group') throw new Error(`settings registry: '${s.key}' in GROUP_HOLDER_SETTINGS is no group key`);

/** A46 K2: the group keys (`holder: 'group'`), set by `group_setting_set` only. */
export { GROUP_HOLDER_SETTINGS };

const BY_KEY: ReadonlyMap<string, SettingDef> = new Map([...SETTINGS, ...GROUP_HOLDER_SETTINGS].map((s) => [s.key, s]));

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
  // Goods taken privately were never built (US-R01.8: the correction belongs in Ziffer 415), so the switch did nothing.
  { key: 'cash.private_goods', successor: null, decision: 'gap register 24.12.2026, kasse-5' },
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
  // Owner 23.12.2026: today a hold on a supplier is stored and the supplier still paid; a new book honours it.
  { key: 'creditor_payments.vendor_hold', from: 'off', to: 'honor', decision: 'owner 23.12.2026', generation: 41 },
  // Owner 23.12.2026: today a run says nothing about a supplier's open credit notes; a new book names them.
  { key: 'creditor_payments.open_credits', from: 'off', to: 'name', decision: 'owner 23.12.2026', generation: 45 },
  // D01 §13 (24.12.2026): today two orders can count the same goods and nobody is told; a new book promises goods once.
  { key: 'stock.oversell', from: 'off', to: 'warn', decision: 'D01 §13, 24.12.2026', generation: 50 },
  { key: 'sales_orders.backorder_after_reserved', from: false, to: true, decision: 'D01 §13, 24.12.2026', generation: 51 },
  // Owner 24.12.2026 (bk-pr-notice): today nobody hears of a changed own IBAN; in a new book the owners do.
  { key: 'bank.own_iban_notice', from: 'off', to: 'owners', decision: 'owner 24.12.2026', generation: 52 },
  // The same decision, second half: a new book's run sets the credits off. A book made on generation 45 to 53 keeps naming them.
  { key: 'creditor_payments.open_credits', from: 'name', to: 'apply', decision: 'owner 23.12.2026', generation: 54 },
  // D172 (26.12.2026): today a credit note is set off against a held bill; a new book holds the bill against a set-off too.
  { key: 'bills.hold_stops', from: 'payment', to: 'payment_and_set_off', decision: 'D172, 26.12.2026', generation: 62 },
  // SA-S5: today a typed rate is stored without a word; a new book is told when it is far from the last one.
  { key: 'fx.rate_check_percent', from: 0, to: 10, decision: 'ERP-ERRORS-SALES-2312 number 1', generation: 63 },
  // J01 US-J01.16 (26.12.2026): until now the number of a lot could always be changed; in a new book it stays once a movement names the lot.
  { key: 'inventory.lot.number_change', from: 'always', to: 'before_first_movement', decision: 'J01 US-J01.16, 26.12.2026', generation: 66 },
  // J01 US-J01.19 (26.12.2026): until now an order reserved an item and no lot; in a new book TILL also says from which lot.
  { key: 'stock.lot_reservation', from: 'off', to: 'first_expired', decision: 'J01 US-J01.19, 26.12.2026', generation: 79 },
  // V12 (owner's pick of 26.12.2026): until now moving a supplier bill left its VAT line and named it; a new book takes it along.
  { key: 'bills.reclass_vat_box', from: 'name', to: 'follow', decision: 'owner 26.12.2026', generation: 80 },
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
