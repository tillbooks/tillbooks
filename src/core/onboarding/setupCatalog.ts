/**
 * THE EINRICHTEN HUB'S STATIC CATALOG (owner pick of 02.12.2026, design `docs/ux/einrichten-hub/`): the nine areas,
 * the steps, the outcomes ("Das geht") and the business questions, with what each answer switches on.
 *
 * A LEAF MODULE ON PURPOSE (the `../settings/bookAreas.ts` precedent): it imports only other leaves, holds data and
 * pure functions, and the Studio imports it at runtime for its labels, so the words an agent reads in
 * `setup_status` and the words on the page are one implementation.
 *
 * NOTHING HERE IS STATE. A step's state is computed on every read by `./setupStatus.ts` from the books (the probes
 * in `./setupProbes.ts`) and the stored settings (`setup.*`, `areas.*`). Setup is never a gate and never finished:
 * the catalog only says what exists, what it unlocks and when it matters.
 *
 * MWST (owner rule, D257): B7 is a question with no value until a person answers it, never inferred, never
 * suggested, never the next step; B8 and B9 exist only once B7 is answered yes; they are the last rows of
 * Buchhaltung.
 */

import { BETRIEBSART_DEFS, BOOK_AREAS, type BookArea, type Betriebsart } from '../settings/bookAreas.js';

export interface SetupText {
  readonly 'de-CH': string;
  readonly en: string;
}

const tx = (de: string, en: string): SetupText => ({ 'de-CH': de, en });

// --- the areas ------------------------------------------------------------------------------------------------

/** The nine areas, in the order the hub shows them (Datenübernahme first, shown only to a mover). */
export const SETUP_AREAS = ['migration', 'firma', 'verkauf', 'bank', 'betrieb', 'buchhaltung', 'team', 'sicherheit', 'golive'] as const;
export type SetupArea = (typeof SETUP_AREAS)[number];

export const SETUP_AREA_LABELS: Readonly<Record<SetupArea, SetupText>> = {
  migration: tx('Datenübernahme', 'Data migration'),
  firma: tx('Firma', 'Company'),
  verkauf: tx('Verkauf', 'Sales'),
  bank: tx('Bank und Zahlungen', 'Bank and payments'),
  betrieb: tx('Betrieb', 'Operations'),
  buchhaltung: tx('Buchhaltung', 'Accounting'),
  team: tx('Team und Agent', 'Team and agent'),
  sicherheit: tx('Sicherheit und Daten', 'Security and data'),
  golive: tx('Go-live', 'Go-live'),
};

// --- the questions ---------------------------------------------------------------------------------------------

/** The value a single-choice question holds until it is answered. */
export const UNANSWERED = 'unanswered';

export interface SetupAnswerDef {
  readonly value: string;
  readonly label: SetupText;
}

export interface SetupQuestionDef {
  /** The workspace setting that holds the answer (`setup.<name>`). */
  readonly key: string;
  readonly label: SetupText;
  readonly answers: readonly SetupAnswerDef[];
  /** A set: the stored value is a comma-separated list of answer values (`''` unanswered). */
  readonly multi?: true;
  /** For a multi question: the explicit "none of these" answer, stored as `none`. */
  readonly none?: SetupText;
  /** A follow-up: shown only while its parent's effective answer matches. */
  readonly parent?: { readonly key: string; readonly when: readonly string[] };
  /** Only a person answers it (the MWST question): an agent reads it and tells the person. */
  readonly personOnly?: true;
}

const YES_NO = [
  { value: 'no', label: tx('Nein', 'No') },
  { value: 'yes', label: tx('Ja', 'Yes') },
] as const;

/**
 * The business questions of the card "Dein Betrieb", in screen order, follow-ups after their parent. The
 * Betriebsart (Q1) is not here: it is asked at Anlegen and shown from the areas. MWST (Q12) is the last entry and
 * is rendered in Buchhaltung, never on the card.
 */
export const SETUP_QUESTIONS: readonly SetupQuestionDef[] = [
  {
    key: 'setup.source',
    label: tx('Neu oder Umzug?', 'New or moving?'),
    answers: [
      { value: 'new', label: tx('Neu gegründet', 'Newly founded') },
      { value: 'existing', label: tx('Bestehend, bisher ohne Software', 'Existing, no software so far') },
      { value: 'bexio', label: tx('Umzug von bexio', 'Moving from bexio') },
      { value: 'other', label: tx('Umzug von anderer Software', 'Moving from other software') },
    ],
  },
  {
    key: 'setup.history',
    label: tx('Auch den Verlauf mitnehmen?', 'Bring the history too?'),
    answers: [
      { value: 'yes', label: tx('Ja', 'Yes') },
      { value: 'no', label: tx('Nur Salden und offene Posten', 'Balances and open items only') },
    ],
    parent: { key: 'setup.source', when: ['bexio', 'other'] },
  },
  {
    key: 'setup.sells',
    label: tx('Was verkaufst du?', 'What do you sell?'),
    answers: [
      { value: 'services', label: tx('Dienstleistungen', 'Services') },
      { value: 'goods', label: tx('Waren', 'Goods') },
      { value: 'both', label: tx('Beides', 'Both') },
      { value: 'fees', label: tx('Mitgliederbeiträge und Spenden', 'Membership fees and donations') },
    ],
  },
  { key: 'setup.stock', label: tx('Führst du ein Lager?', 'Do you keep stock?'), answers: YES_NO, parent: { key: 'setup.sells', when: ['goods', 'both'] } },
  {
    key: 'setup.price_groups',
    label: tx('Verschiedene Preise je Kundengruppe?', 'Different prices per customer group?'),
    answers: YES_NO,
    parent: { key: 'setup.sells', when: ['goods', 'both'] },
  },
  {
    key: 'setup.time_billing',
    label: tx('Verrechnest du nach Zeit?', 'Do you bill by time?'),
    answers: YES_NO,
    parent: { key: 'setup.sells', when: ['services', 'both'] },
  },
  {
    key: 'setup.channels',
    label: tx('Wie verkaufst du?', 'How do you sell?'),
    multi: true,
    answers: [
      { value: 'invoice', label: tx('Auf Rechnung', 'On invoice') },
      { value: 'till', label: tx('An der Kasse', 'At the till') },
      { value: 'shop', label: tx('Im Onlineshop', 'In an online shop') },
      { value: 'subscription', label: tx('Im Abo', 'By subscription') },
    ],
  },
  {
    key: 'setup.currencies',
    label: tx('Welche Währungen?', 'Which currencies?'),
    answers: [
      { value: 'chf', label: tx('Nur CHF', 'CHF only') },
      { value: 'chf_eur', label: tx('CHF und EUR', 'CHF and EUR') },
      { value: 'more', label: tx('Weitere', 'More') },
    ],
  },
  {
    key: 'setup.suppliers',
    label: tx('Rechnungen von Lieferanten?', 'Bills from suppliers?'),
    answers: [
      { value: 'yes', label: tx('Ja', 'Yes') },
      { value: 'no', label: tx('Selten oder nie', 'Rarely or never') },
    ],
  },
  {
    key: 'setup.purchase_orders',
    label: tx('Mit Bestellungen und Wareneingang?', 'With purchase orders and goods receipt?'),
    answers: YES_NO,
    parent: { key: 'setup.suppliers', when: ['yes'] },
  },
  { key: 'setup.staff', label: tx('Hast du Mitarbeitende?', 'Do you have staff?'), answers: YES_NO },
  {
    key: 'setup.bookkeeper',
    label: tx('Wer führt die Bücher?', 'Who keeps the books?'),
    answers: [
      { value: 'me', label: tx('Ich', 'Me') },
      { value: 'team', label: tx('Jemand im Team', 'Someone in the team') },
      { value: 'fiduciary', label: tx('Ein Treuhänder', 'A fiduciary') },
      { value: 'me_and_fiduciary', label: tx('Ich, Abschluss beim Treuhänder', 'Me, the fiduciary closes the year') },
    ],
  },
  {
    key: 'setup.agent',
    label: tx('Arbeitest du mit einem KI-Agenten?', 'Do you work with an AI agent?'),
    answers: [
      { value: 'yes', label: tx('Ja', 'Yes') },
      { value: 'later', label: tx('Später', 'Later') },
      { value: 'no', label: tx('Nein', 'No') },
    ],
  },
  {
    key: 'setup.connect',
    label: tx('Welche Software anbinden?', 'Which software to connect?'),
    multi: true,
    none: tx('Keine', 'None'),
    answers: [
      { value: 'bank', label: tx('Bank direkt (EBICS)', 'Bank directly (EBICS)') },
      { value: 'till', label: tx('Kassensystem', 'Till system') },
      { value: 'payroll', label: tx('Lohnsoftware', 'Payroll software') },
      { value: 'mail', label: tx('E-Mail-Postfach', 'Mailbox') },
      { value: 'ebill', label: tx('eBill', 'eBill') },
    ],
  },
  { key: 'setup.assets', label: tx('Hast du Anlagen?', 'Do you have fixed assets?'), answers: YES_NO },
  { key: 'setup.cost_centres', label: tx('Rechnest du nach Kostenstellen ab?', 'Do you report by cost centre?'), answers: YES_NO },
  {
    key: 'setup.vat_liable',
    label: tx('Bist du MWST-pflichtig?', 'Are you liable for VAT?'),
    personOnly: true,
    answers: [
      { value: 'no', label: tx('Nein', 'No') },
      { value: 'yes', label: tx('Ja', 'Yes') },
      { value: 'unsure', label: tx('Weiss ich nicht', 'Not sure') },
    ],
  },
];

export const VAT_QUESTION_KEY = 'setup.vat_liable';
export const SETUP_QUESTION_KEYS: readonly string[] = SETUP_QUESTIONS.map((q) => q.key);

/** Whether `key` is one of the business questions (the keys an agent answers as a Vorschlag by default). */
export function isSetupQuestionKey(key: unknown): boolean {
  return typeof key === 'string' && SETUP_QUESTION_KEYS.includes(key);
}

/**
 * Whether `key` is a question only a person answers (the MWST question, critic B1 of 02.12.2026): no agent or
 * plugin seat answers or even proposes it, on any route (`vat_question_person_only`), and it never rides the hub's
 * one-click proposals.
 */
export function isPersonOnlyQuestionKey(key: unknown): boolean {
  return typeof key === 'string' && SETUP_QUESTIONS.some((q) => q.key === key && q.personOnly === true);
}

/** The refusal of a governed seat's answer to a person-only question. */
export const PERSON_ONLY_QUESTION_REFUSAL = 'vat_question_person_only';

export function setupQuestion(key: string): SetupQuestionDef | undefined {
  return SETUP_QUESTIONS.find((q) => q.key === key);
}

/** The values a multi question's stored list may name. */
export function multiValues(def: SetupQuestionDef): readonly string[] {
  return def.answers.map((a) => a.value);
}

/** A stored multi answer as a set; `''` is unanswered, `none` the explicit empty answer. */
export function parseMulti(value: unknown): { answered: boolean; values: Set<string> } {
  if (typeof value !== 'string' || value.trim() === '') return { answered: false, values: new Set() };
  if (value === 'none') return { answered: true, values: new Set() };
  return { answered: true, values: new Set(value.split(',').map((v) => v.trim()).filter((v) => v !== '')) };
}

/** Why a multi value is refused, or null: a closed list, no value twice, `none` alone. */
export function multiValueProblem(def: SetupQuestionDef, value: unknown): string | null {
  if (typeof value !== 'string') return 'not a string';
  if (value === '' || value === 'none') return value === 'none' && def.none === undefined ? 'none is not an answer here' : null;
  const parts = value.split(',');
  const allowed = multiValues(def);
  const seen = new Set<string>();
  for (const p of parts) {
    if (!allowed.includes(p)) return `unknown value '${p}'`;
    if (seen.has(p)) return `'${p}' is named twice`;
    seen.add(p);
  }
  return null;
}

// --- the answers a relevance rule reads -----------------------------------------------------------------------

/** The effective answers (stored, else inferred), as the relevance rules read them. */
export interface SetupAnswers {
  readonly source: string;
  readonly history: string;
  readonly sells: string;
  readonly stock: string;
  readonly priceGroups: string;
  readonly timeBilling: string;
  readonly channels: ReadonlySet<string>;
  readonly channelsAnswered: boolean;
  readonly currencies: string;
  readonly suppliers: string;
  readonly purchaseOrders: string;
  readonly staff: string;
  readonly bookkeeper: string;
  readonly agent: string;
  readonly connect: ReadonlySet<string>;
  readonly assets: string;
  readonly costCentres: string;
  readonly vatLiable: string;
  readonly areas: ReadonlySet<BookArea>;
}

const isMover = (a: SetupAnswers): boolean => a.source === 'bexio' || a.source === 'other';
const sellsGoods = (a: SetupAnswers): boolean => a.sells === 'goods' || a.sells === 'both';
const sellsServices = (a: SetupAnswers): boolean => a.sells === 'services' || a.sells === 'both';
const onInvoice = (a: SetupAnswers): boolean => !a.channelsAnswered || a.channels.has('invoice');
const always = (): boolean => true;

export { isMover };

// --- the steps ------------------------------------------------------------------------------------------------

/** How a step is done on the hub: its fields inline, one act, the question itself, or a link to its page. */
export type SetupStepKind = 'fields' | 'act' | 'question' | 'link';

/** Who may run the step's verb: an agent under its dial, or only a person. */
export type SetupStepAgent = 'may_do' | 'person_only';

export interface SetupFieldDef {
  readonly field: string;
  readonly label: SetupText;
  readonly ask: SetupText;
}

export interface SetupStepDef {
  readonly id: string;
  readonly area: SetupArea;
  readonly label: SetupText;
  /** The outcomes it serves (ids of `SETUP_OUTCOMES`). */
  readonly unlocks: readonly string[];
  /** Prerequisite steps (informative: nothing refuses when they are open). */
  readonly needs: readonly string[];
  readonly relevant: (a: SetupAnswers) => boolean;
  /** TILL's default is in force and counts as done until the books show more. */
  readonly hasDefault?: true;
  readonly kind: SetupStepKind;
  /** The Studio page that does it (a link step), or that holds it (an inline step). */
  readonly route: string | null;
  /** The verb that does it. */
  readonly verb: string | null;
  readonly agent: SetupStepAgent;
  /** The facts an inline step asks for, in the person's words. */
  readonly fields?: readonly SetupFieldDef[];
  /** Shown on the step, never left out silently (what TILL cannot do here). */
  readonly note?: 'no_mail_transport' | 'fixed_numbers' | 'agent_only' | 'payroll_handoff' | 'no_import' | 'check_not_recorded';
  /** Not possible in TILL today: shown with a dash, never counted. */
  readonly unavailable?: true;
  /** A mover's step this replaces (the master data comes from the old system). */
  readonly fromMigration?: true;
}

const F = (id: string, de: string, en: string, ask: SetupText): SetupFieldDef => ({ field: id, label: tx(de, en), ask });

const STEP = (s: SetupStepDef): SetupStepDef => s;

/** Every step, in screen order inside its area. MWST (B7, B8, B9) is last in Buchhaltung. */
export const SETUP_STEPS: readonly SetupStepDef[] = [
  // M. Datenübernahme (only for a mover)
  STEP({ id: 'M1', area: 'migration', label: tx('Projekt und Stichtag', 'Project and cutover date'), unlocks: ['go_live'], needs: ['F1'], relevant: isMover, kind: 'link', route: '/migration', verb: 'implementation_project_create', agent: 'may_do' }),
  STEP({ id: 'M2', area: 'migration', label: tx('Daten aus dem alten System holen', 'Get the data out of the old system'), unlocks: ['go_live'], needs: ['M1'], relevant: isMover, kind: 'link', route: '/migration', verb: 'migration_set_manifest', agent: 'may_do' }),
  STEP({ id: 'M3', area: 'migration', label: tx('Dateien einlesen', 'Read the files'), unlocks: ['go_live'], needs: ['M2'], relevant: isMover, kind: 'link', route: '/migration', verb: 'migration_discover_source', agent: 'may_do' }),
  STEP({ id: 'M4', area: 'migration', label: tx('Umfang und Zuordnung', 'Scope and mapping'), unlocks: ['go_live'], needs: ['M3'], relevant: isMover, kind: 'link', route: '/migration', verb: 'migration_suggest_map', agent: 'may_do' }),
  STEP({ id: 'M5', area: 'migration', label: tx('Stammdaten laden', 'Load the master data'), unlocks: ['go_live'], needs: ['M4'], relevant: isMover, kind: 'link', route: '/migration', verb: 'migration_commit_step', agent: 'may_do' }),
  STEP({ id: 'M6', area: 'migration', label: tx('Eröffnungssalden', 'Opening balances'), unlocks: ['go_live', 'opening'], needs: ['M5'], relevant: isMover, kind: 'link', route: '/migration', verb: 'import_opening_balances', agent: 'may_do' }),
  STEP({ id: 'M7', area: 'migration', label: tx('Offene Posten', 'Open items'), unlocks: ['go_live'], needs: ['M5', 'M6'], relevant: isMover, kind: 'link', route: '/migration', verb: 'import_open_items', agent: 'may_do' }),
  STEP({ id: 'M8', area: 'migration', label: tx('Verlauf übernehmen', 'Bring the history'), unlocks: ['go_live'], needs: ['M5'], relevant: (a) => isMover(a) && a.history === 'yes', kind: 'link', route: '/migration', verb: 'migration_commit_step', agent: 'may_do' }),
  STEP({ id: 'M9', area: 'migration', label: tx('Eröffnungsprüfung', 'Opening check'), unlocks: ['go_live'], needs: ['M6', 'M7'], relevant: isMover, kind: 'link', route: '/migration', verb: 'migration_record_approval', agent: 'person_only' }),

  // F. Firma
  STEP({ id: 'F1', area: 'firma', label: tx('Name und Betriebsart', 'Name and kind of business'), unlocks: [], needs: [], relevant: always, hasDefault: true, kind: 'link', route: '/configuration', verb: 'config_apply', agent: 'person_only' }),
  STEP({
    id: 'F2', area: 'firma', label: tx('Adresse', 'Address'), unlocks: ['qr_invoice'], needs: ['F1'], relevant: always, kind: 'fields', route: '/setup', verb: 'set_creditor_profile', agent: 'may_do',
    fields: [
      F('street', 'Strasse', 'Street', tx('Wie lautet die Adresse deiner Firma?', 'What is your company address?')),
      F('buildingNo', 'Nr.', 'No.', tx('Welche Hausnummer?', 'Which building number?')),
      F('zip', 'PLZ', 'Postcode', tx('Welche Postleitzahl?', 'Which postcode?')),
      F('town', 'Ort', 'Town', tx('Welcher Ort?', 'Which town?')),
    ],
  }),
  STEP({
    id: 'F3', area: 'firma', label: tx('Rechtsform und UID', 'Legal form and UID'), unlocks: ['go_live'], needs: ['F1'], relevant: always, kind: 'fields', route: '/setup', verb: 'update_company_profile', agent: 'may_do',
    fields: [
      F('legalForm', 'Rechtsform', 'Legal form', tx('Welche Rechtsform hat deine Firma?', 'What legal form does your company have?')),
      F('uid', 'UID', 'UID', tx('Wie lautet eure UID (CHE-Nummer)?', 'What is your UID (CHE number)?')),
    ],
  }),
  STEP({ id: 'F4', area: 'firma', label: tx('Logo und Kontaktzeile', 'Logo and contact line'), unlocks: [], needs: ['F1'], relevant: always, kind: 'link', route: '/document-templates', verb: 'create_document_template', agent: 'may_do' }),
  STEP({ id: 'F5', area: 'firma', label: tx('Sprache', 'Language'), unlocks: [], needs: [], relevant: always, hasDefault: true, kind: 'link', route: '/my-settings', verb: 'prefs_set', agent: 'may_do' }),

  // V. Verkauf
  STEP({ id: 'V1', area: 'verkauf', label: tx('Kontakte', 'Contacts'), unlocks: ['invoice', 'qr_invoice', 'dunning'], needs: [], relevant: always, kind: 'link', route: '/contacts', verb: 'create_contact', agent: 'may_do', fromMigration: true }),
  STEP({ id: 'V2', area: 'verkauf', label: tx('Artikel', 'Items'), unlocks: ['items'], needs: [], relevant: sellsGoods, kind: 'link', route: '/items', verb: 'create_item', agent: 'may_do', fromMigration: true }),
  STEP({ id: 'V3', area: 'verkauf', label: tx('Preislisten', 'Price lists'), unlocks: ['items'], needs: ['V2'], relevant: (a) => sellsGoods(a) && a.priceGroups === 'yes', kind: 'link', route: '/items', verb: 'price_lists_upsert', agent: 'may_do' }),
  STEP({
    id: 'V4', area: 'verkauf', label: tx('Konto für die QR-Rechnung', 'Account for the QR bill'), unlocks: ['qr_invoice', 'auto_match'], needs: ['F2'], relevant: onInvoice, kind: 'fields', route: '/setup', verb: 'set_creditor_profile', agent: 'may_do',
    fields: [F('iban', 'IBAN oder QR-IBAN', 'IBAN or QR-IBAN', tx('Auf welche IBAN sollen deine Kunden zahlen?', 'Which IBAN should your customers pay to?'))],
  }),
  STEP({ id: 'V5', area: 'verkauf', label: tx('Dokumentlayout', 'Document layout'), unlocks: [], needs: [], relevant: always, hasDefault: true, kind: 'link', route: '/document-templates', verb: 'set_default_document_template', agent: 'may_do' }),
  // Contract of the numbering agent (D172 settings `documents.number_start.<series>`): done by default, links to the setting.
  STEP({ id: 'V6', area: 'verkauf', label: tx('Nummernkreise', 'Number ranges'), unlocks: [], needs: [], relevant: always, hasDefault: true, kind: 'link', route: '/settings', verb: 'settings_set', agent: 'may_do' }),
  STEP({ id: 'V7', area: 'verkauf', label: tx('Zahlungsfrist', 'Payment terms'), unlocks: [], needs: [], relevant: always, hasDefault: true, kind: 'link', route: '/setup', verb: 'update_company_profile', agent: 'may_do' }),
  STEP({ id: 'V8', area: 'verkauf', label: tx('Versand per E-Mail', 'Sending by e-mail'), unlocks: ['email_invoice'], needs: [], relevant: always, kind: 'link', route: '/dispatch', verb: 'dispatch_text_upsert', agent: 'may_do', note: 'no_mail_transport', unavailable: true }),
  STEP({ id: 'V9', area: 'verkauf', label: tx('Mahnwesen', 'Dunning'), unlocks: ['dunning'], needs: [], relevant: (a) => a.areas.has('mahnwesen'), hasDefault: true, kind: 'link', route: '/dunning', verb: 'set_dunning_config', agent: 'may_do' }),
  STEP({ id: 'V10', area: 'verkauf', label: tx('Offerten', 'Quotes'), unlocks: [], needs: ['V1'], relevant: (a) => a.areas.has('offerten'), hasDefault: true, kind: 'link', route: '/quotes', verb: 'quotes_create', agent: 'may_do' }),
  STEP({ id: 'V11', area: 'verkauf', label: tx('Serien und Beiträge', 'Recurring and fees'), unlocks: ['recurring'], needs: ['V1'], relevant: (a) => a.areas.has('serien') || a.sells === 'fees' || a.channels.has('subscription'), kind: 'link', route: '/recurring', verb: 'create_recurring_schedule', agent: 'may_do' }),
  STEP({ id: 'V12', area: 'verkauf', label: tx('eBill', 'eBill'), unlocks: [], needs: ['V4'], relevant: (a) => a.connect.has('ebill'), kind: 'link', route: '/settings', verb: 'set_ebill_config', agent: 'may_do' }),

  // Z. Bank und Zahlungen
  STEP({
    id: 'Z1', area: 'bank', label: tx('Bankkonto', 'Bank account'), unlocks: ['bank_lines', 'auto_match', 'pay_suppliers', 'payroll'], needs: [], relevant: always, kind: 'fields', route: '/bank-accounts', verb: 'create_bank_account', agent: 'may_do', fromMigration: true,
    fields: [
      F('name', 'Bezeichnung', 'Name', tx('Wie heisst das Konto?', 'What is the account called?')),
      F('iban', 'IBAN', 'IBAN', tx('Welche IBAN hat dein Geschäftskonto?', 'What is the IBAN of your business account?')),
    ],
  }),
  STEP({ id: 'Z2', area: 'bank', label: tx('Kontoauszug einlesen', 'Read a bank statement'), unlocks: ['bank_lines', 'auto_match'], needs: ['Z1'], relevant: always, kind: 'link', route: '/bank', verb: 'import_bank_statement', agent: 'may_do' }),
  STEP({ id: 'Z3', area: 'bank', label: tx('Bankverbindung (EBICS)', 'Bank connection (EBICS)'), unlocks: ['bank_lines'], needs: ['Z1'], relevant: (a) => a.connect.has('bank'), kind: 'link', route: '/bank-accounts', verb: 'bank_channel_connect', agent: 'person_only' }),
  STEP({ id: 'Z4', area: 'bank', label: tx('Buchungsregeln', 'Booking rules'), unlocks: [], needs: ['Z2'], relevant: always, hasDefault: true, kind: 'link', route: '/bank', verb: null, agent: 'may_do' }),
  STEP({ id: 'Z5', area: 'bank', label: tx('Lieferantenrechnungen', 'Supplier bills'), unlocks: ['pay_suppliers'], needs: ['V1'], relevant: (a) => a.suppliers === 'yes', kind: 'link', route: '/bills', verb: 'create_vendor_bill', agent: 'may_do' }),
  STEP({ id: 'Z6', area: 'bank', label: tx('Zahlungen an Lieferanten', 'Paying suppliers'), unlocks: ['pay_suppliers'], needs: ['Z1', 'Z5'], relevant: (a) => a.suppliers === 'yes', kind: 'link', route: '/creditor-payments', verb: 'create_payment_batch', agent: 'may_do' }),
  STEP({ id: 'Z7', area: 'bank', label: tx('Kasse', 'Cash register'), unlocks: ['cash'], needs: [], relevant: (a) => a.channels.has('till'), hasDefault: true, kind: 'link', route: '/kasse', verb: 'book_cash_entry', agent: 'may_do' }),
  STEP({ id: 'Z8', area: 'bank', label: tx('Belege', 'Receipts'), unlocks: [], needs: [], relevant: always, hasDefault: true, kind: 'link', route: '/settings', verb: 'settings_set', agent: 'person_only' }),

  // E. Betrieb (only what the business has)
  STEP({ id: 'E1', area: 'betrieb', label: tx('Lager', 'Stock'), unlocks: ['stock'], needs: ['V2'], relevant: (a) => sellsGoods(a) && a.stock === 'yes', kind: 'link', route: '/inventory', verb: 'inventory_move', agent: 'may_do', note: 'no_import' }),
  STEP({ id: 'E2', area: 'betrieb', label: tx('Aufträge und Lieferscheine', 'Orders and delivery notes'), unlocks: [], needs: ['V1', 'V2'], relevant: (a) => a.areas.has('auftraege'), hasDefault: true, kind: 'link', route: '/sales-orders', verb: null, agent: 'may_do' }),
  STEP({ id: 'E3', area: 'betrieb', label: tx('Bestellungen', 'Purchase orders'), unlocks: [], needs: ['V2', 'Z5'], relevant: (a) => a.suppliers === 'yes' && a.purchaseOrders === 'yes', kind: 'link', route: '/purchasing', verb: null, agent: 'may_do' }),
  STEP({ id: 'E4', area: 'betrieb', label: tx('Projekte und Zeit', 'Projects and time'), unlocks: ['time'], needs: ['V1'], relevant: (a) => sellsServices(a) && (a.timeBilling === 'yes' || (a.timeBilling === UNANSWERED && a.areas.has('projekte'))), kind: 'link', route: '/projects', verb: 'project_create', agent: 'may_do' }),
  STEP({ id: 'E5', area: 'betrieb', label: tx('Personal, Spesen und Lohn', 'Staff, expenses and payroll'), unlocks: ['payroll'], needs: ['Z1'], relevant: (a) => a.staff === 'yes', kind: 'link', route: '/personal', verb: 'hr_employee_upsert', agent: 'may_do', note: 'payroll_handoff' }),
  STEP({ id: 'E6', area: 'betrieb', label: tx('Onlineshop', 'Online shop'), unlocks: [], needs: ['V2'], relevant: (a) => a.channels.has('shop'), kind: 'link', route: null, verb: 'shop_connect_shopify', agent: 'person_only', note: 'agent_only' }),
  STEP({ id: 'E7', area: 'betrieb', label: tx('Korrespondenz', 'Correspondence'), unlocks: [], needs: [], relevant: (a) => a.areas.has('korrespondenz') || a.connect.has('mail'), kind: 'link', route: '/correspondence', verb: 'mail_connect', agent: 'may_do' }),

  // B. Buchhaltung; MWST last.
  STEP({ id: 'B1', area: 'buchhaltung', label: tx('Geschäftsjahr', 'Fiscal year'), unlocks: ['post'], needs: [], relevant: always, hasDefault: true, kind: 'link', route: '/periods', verb: 'set_fiscal_config', agent: 'may_do' }),
  STEP({ id: 'B2', area: 'buchhaltung', label: tx('Basiswährung', 'Base currency'), unlocks: ['post'], needs: [], relevant: always, hasDefault: true, kind: 'link', route: '/setup', verb: 'set_fiscal_config', agent: 'may_do' }),
  STEP({ id: 'B3', area: 'buchhaltung', label: tx('Kontenplan', 'Chart of accounts'), unlocks: ['post', 'invoice'], needs: [], relevant: always, hasDefault: true, kind: 'link', route: '/accounts', verb: 'create_account', agent: 'may_do', fromMigration: true }),
  STEP({ id: 'B4', area: 'buchhaltung', label: tx('Kostenstellen', 'Cost centres'), unlocks: [], needs: ['B3'], relevant: (a) => a.costCentres === 'yes', kind: 'link', route: '/accounts', verb: 'create_cost_center', agent: 'may_do' }),
  // Contract of the opening-balance agent: route `/opening-balance`, verbs set_opening_balances / import_opening_balances.
  STEP({ id: 'B5', area: 'buchhaltung', label: tx('Eröffnungsbilanz', 'Opening balance sheet'), unlocks: ['opening'], needs: ['B3'], relevant: (a) => a.source === 'existing', kind: 'link', route: '/opening-balance', verb: 'set_opening_balances', agent: 'may_do' }),
  STEP({ id: 'B6', area: 'buchhaltung', label: tx('Fremdwährungen', 'Foreign currencies'), unlocks: ['fx'], needs: [], relevant: (a) => a.currencies === 'chf_eur' || a.currencies === 'more', kind: 'link', route: '/fx', verb: 'record_exchange_rate', agent: 'may_do' }),
  STEP({ id: 'B10', area: 'buchhaltung', label: tx('Anlagen', 'Fixed assets'), unlocks: [], needs: ['B3'], relevant: (a) => a.assets === 'yes', kind: 'link', route: '/assets', verb: 'asset_create', agent: 'may_do', note: 'no_import' }),
  STEP({ id: 'B11', area: 'buchhaltung', label: tx('Abschluss-Checklisten', 'Closing checklists'), unlocks: [], needs: [], relevant: always, hasDefault: true, kind: 'link', route: '/checklisten', verb: 'checklist_start', agent: 'may_do' }),
  STEP({ id: 'B7', area: 'buchhaltung', label: tx('MWST', 'VAT'), unlocks: [], needs: [], relevant: always, kind: 'question', route: '/vat', verb: 'settings_set', agent: 'person_only' }),
  STEP({ id: 'B8', area: 'buchhaltung', label: tx('MWST-Methode und Nummer', 'VAT method and number'), unlocks: ['vat'], needs: ['B7'], relevant: (a) => a.vatLiable === 'yes', kind: 'link', route: '/vat', verb: 'vat_configure', agent: 'person_only' }),
  STEP({ id: 'B9', area: 'buchhaltung', label: tx('MWST-Codes', 'VAT codes'), unlocks: ['vat'], needs: ['B8'], relevant: (a) => a.vatLiable === 'yes', hasDefault: true, kind: 'link', route: '/vat', verb: 'vat_seed_defaults', agent: 'may_do' }),

  // T. Team und Agent
  STEP({ id: 'T1', area: 'team', label: tx('Personen und Rollen', 'People and roles'), unlocks: ['team'], needs: [], relevant: (a) => a.bookkeeper !== UNANSWERED && a.bookkeeper !== 'me', kind: 'link', route: '/members', verb: 'invite_member', agent: 'person_only' }),
  STEP({ id: 'T2', area: 'team', label: tx('Treuhänder einladen', 'Invite the fiduciary'), unlocks: ['team'], needs: ['T1'], relevant: (a) => a.bookkeeper === 'fiduciary' || a.bookkeeper === 'me_and_fiduciary', kind: 'link', route: '/members', verb: 'invite_member', agent: 'person_only' }),
  STEP({ id: 'T3', area: 'team', label: tx('Agent verbinden', 'Connect an agent'), unlocks: ['agent'], needs: [], relevant: (a) => a.agent === 'yes', kind: 'link', route: '/agent', verb: null, agent: 'person_only' }),
  STEP({ id: 'T4', area: 'team', label: tx('Was der Agent darf', 'What the agent may do'), unlocks: ['agent'], needs: ['T3'], relevant: (a) => a.agent === 'yes', hasDefault: true, kind: 'link', route: '/agent', verb: 'set_agent_dial', agent: 'person_only' }),
  STEP({ id: 'T5', area: 'team', label: tx('Hausbuch', 'House book'), unlocks: [], needs: ['T3'], relevant: (a) => a.agent === 'yes', kind: 'link', route: '/hausbuch', verb: 'hausbuch_note_set', agent: 'may_do' }),
  STEP({ id: 'T6', area: 'team', label: tx('Andere Software', 'Other software'), unlocks: [], needs: [], relevant: (a) => a.connect.has('till') || a.connect.has('payroll'), kind: 'link', route: '/umsatz', verb: 'set_settlement_source', agent: 'may_do' }),

  // S. Sicherheit und Daten
  STEP({ id: 'S1', area: 'sicherheit', label: tx('Backup', 'Backup'), unlocks: ['backup'], needs: [], relevant: always, kind: 'act', route: '/operations', verb: 'create_backup', agent: 'may_do' }),
  STEP({ id: 'S2', area: 'sicherheit', label: tx('Backup geprüft', 'Backup verified'), unlocks: [], needs: ['S1'], relevant: always, kind: 'link', route: '/operations', verb: 'verify_backup', agent: 'may_do', note: 'check_not_recorded', unavailable: true }),
  STEP({ id: 'S3', area: 'sicherheit', label: tx('Dateien', 'Files'), unlocks: [], needs: [], relevant: always, hasDefault: true, kind: 'link', route: '/files', verb: null, agent: 'may_do' }),
  STEP({ id: 'S4', area: 'sicherheit', label: tx('Updates', 'Updates'), unlocks: [], needs: [], relevant: always, hasDefault: true, kind: 'link', route: '/operations', verb: null, agent: 'person_only' }),

  // G. Go-live (a mover)
  STEP({ id: 'G1', area: 'golive', label: tx('Bereit', 'Ready'), unlocks: ['go_live'], needs: ['M5', 'M6', 'M7', 'M9', 'F3'], relevant: isMover, kind: 'link', route: '/migration', verb: null, agent: 'may_do' }),
  STEP({ id: 'G2', area: 'golive', label: tx('Probebuch', 'Trial book'), unlocks: ['go_live'], needs: ['M9'], relevant: isMover, kind: 'link', route: '/migration', verb: 'migration_create_testmandant', agent: 'may_do' }),
  STEP({ id: 'G3', area: 'golive', label: tx('Produktiv schalten', 'Go productive'), unlocks: ['go_live'], needs: ['G2', 'F3'], relevant: isMover, kind: 'link', route: '/migration', verb: 'go_productive', agent: 'person_only' }),
  STEP({ id: 'G4', area: 'golive', label: tx('Parallellauf', 'Parallel run'), unlocks: [], needs: ['G3'], relevant: isMover, kind: 'link', route: '/migration', verb: 'implementation_parallel_check', agent: 'may_do' }),
  STEP({ id: 'G5', area: 'golive', label: tx('Abnahme', 'Sign-off'), unlocks: [], needs: ['G3'], relevant: isMover, kind: 'link', route: '/migration', verb: 'implementation_signoff_record', agent: 'person_only' }),
];

export const SETUP_STEP_IDS: readonly string[] = SETUP_STEPS.map((s) => s.id);
const STEP_BY_ID: ReadonlyMap<string, SetupStepDef> = new Map(SETUP_STEPS.map((s) => [s.id, s]));

export function setupStep(id: unknown): SetupStepDef | undefined {
  return typeof id === 'string' ? STEP_BY_ID.get(id) : undefined;
}

export function isSetupStepId(id: unknown): boolean {
  return typeof id === 'string' && STEP_BY_ID.has(id);
}

/** The steps a mover takes over from the old system instead of entering by hand. */
export const MIGRATION_REPLACES: readonly string[] = SETUP_STEPS.filter((s) => s.fromMigration === true).map((s) => s.id);

/** The MWST steps: never proposed as the next step on their own. */
export const VAT_STEP_IDS: readonly string[] = ['B7', 'B8', 'B9'];

// --- the outcomes ("Das geht") -----------------------------------------------------------------------------

export interface SetupOutcomeDef {
  readonly id: string;
  readonly label: SetupText;
  /** Steps that must be done or default; a nested list is "one of". */
  readonly needs: (a: SetupAnswers) => readonly (string | readonly string[])[];
  readonly relevant: (a: SetupAnswers) => boolean;
}

const N = (list: readonly (string | readonly string[])[]) => (): readonly (string | readonly string[])[] => list;

export const SETUP_OUTCOMES: readonly SetupOutcomeDef[] = [
  { id: 'post', label: tx('Buchen', 'Post entries'), needs: N(['B1', 'B2', 'B3']), relevant: always },
  { id: 'invoice', label: tx('Rechnung stellen', 'Issue an invoice'), needs: N(['B3', 'V1']), relevant: always },
  {
    id: 'go_live',
    label: tx('Produktiv nach dem Umzug', 'Productive after the move'),
    needs: (a) => ['M5', 'M6', 'M7', ...(a.history === 'yes' ? ['M8'] : []), 'M9', 'F3', 'G1', 'G2', 'G3'],
    relevant: isMover,
  },
  { id: 'qr_invoice', label: tx('QR-Rechnung stellen', 'Issue a QR bill'), needs: N(['F2', 'V4', 'V1']), relevant: onInvoice },
  { id: 'items', label: tx('Artikel auf die Rechnung nehmen', 'Put items on the invoice'), needs: N(['V2']), relevant: sellsGoods },
  { id: 'bank_lines', label: tx('Bankzeilen buchen', 'Book bank lines'), needs: N(['Z1', ['Z2', 'Z3']]), relevant: always },
  { id: 'auto_match', label: tx('Zahlungseingänge automatisch abgleichen', 'Match incoming payments automatically'), needs: N(['V4', 'Z1', ['Z2', 'Z3']]), relevant: onInvoice },
  { id: 'pay_suppliers', label: tx('Lieferanten zahlen', 'Pay suppliers'), needs: N(['Z1', 'Z5', 'Z6']), relevant: (a) => a.suppliers === 'yes' },
  { id: 'dunning', label: tx('Mahnen', 'Send reminders'), needs: N(['V1', 'V9']), relevant: (a) => a.areas.has('mahnwesen') },
  { id: 'recurring', label: tx('Serien und Beiträge verrechnen', 'Bill recurring fees'), needs: N(['V11']), relevant: (a) => STEP_BY_ID.get('V11')!.relevant(a) },
  { id: 'cash', label: tx('Kasse führen', 'Keep a cash register'), needs: N(['Z7']), relevant: (a) => a.channels.has('till') },
  { id: 'stock', label: tx('Lager führen', 'Keep stock'), needs: N(['V2', 'E1']), relevant: (a) => sellsGoods(a) && a.stock === 'yes' },
  { id: 'time', label: tx('Zeit erfassen und verrechnen', 'Track and bill time'), needs: N(['E4']), relevant: (a) => STEP_BY_ID.get('E4')!.relevant(a) },
  { id: 'payroll', label: tx('Lohn buchen und auszahlen', 'Book and pay wages'), needs: N(['Z1', 'E5']), relevant: (a) => a.staff === 'yes' },
  { id: 'fx', label: tx('In Fremdwährung fakturieren und zahlen', 'Invoice and pay in foreign currency'), needs: N(['B6']), relevant: (a) => a.currencies === 'chf_eur' || a.currencies === 'more' },
  { id: 'opening', label: tx('Bilanz stimmt ab dem ersten Tag', 'Balance sheet right from day one'), needs: N([['B5', 'M6']]), relevant: (a) => a.source === 'existing' || isMover(a) },
  { id: 'email_invoice', label: tx('Rechnung per E-Mail senden', 'Send invoices by e-mail'), needs: N(['V8']), relevant: always },
  { id: 'agent', label: tx('Der Agent arbeitet mit', 'The agent works along'), needs: N(['T3', 'T4']), relevant: (a) => a.agent === 'yes' },
  { id: 'team', label: tx('Im Team arbeiten', 'Work as a team'), needs: N(['T1']), relevant: (a) => a.bookkeeper !== UNANSWERED && a.bookkeeper !== 'me' },
  { id: 'backup', label: tx('Daten gesichert', 'Data backed up'), needs: N(['S1']), relevant: always },
  { id: 'vat', label: tx('MWST abrechnen', 'File VAT returns'), needs: N(['B8', 'B9']), relevant: (a) => a.vatLiable === 'yes' },
];

export const SETUP_OUTCOME_IDS: readonly string[] = SETUP_OUTCOMES.map((o) => o.id);

// --- the notes (shown on a step, never left out) ----------------------------------------------------------

export const SETUP_NOTES: Readonly<Record<NonNullable<SetupStepDef['note']>, SetupText>> = {
  no_mail_transport: tx('TILL schreibt den Text, den Versand macht dein Mailprogramm', 'TILL writes the text, your mail program sends it'),
  fixed_numbers: tx('Beginnt bei 0001, fortsetzen unter Einstellungen', 'Starts at 0001, continue it in the settings'),
  agent_only: tx('Nur über den Agenten', 'Through the agent only'),
  payroll_handoff: tx('TILL bucht und zahlt, was dein Lohnanbieter berechnet', 'TILL books and pays what your payroll provider computed'),
  no_import: tx('Von Hand: kein Import aus dem alten System', 'By hand: no import from the old system'),
  check_not_recorded: tx('TILL speichert die Prüfung nicht: prüfe ein Backup unter Betrieb', 'TILL does not record the check: verify a backup under Operations'),
};

// --- the Betriebsart, read back from the areas --------------------------------------------------------------

/** The Betriebsart whose area set the book carries exactly, or null (the book was changed since). */
export function betriebsartOf(areas: ReadonlySet<BookArea>): Betriebsart | null {
  for (const def of BETRIEBSART_DEFS) {
    if (def.areas.length === areas.size && def.areas.every((a) => areas.has(a))) return def.id;
  }
  return null;
}

/**
 * What the Betriebsart and the areas suggest for a question that is still open (infer before asking, DESIGN.md
 * cognitive load 1). Never for MWST, never for the source system, never for who keeps the books.
 */
export function suggestedAnswer(key: string, areas: ReadonlySet<BookArea>, betriebsart: Betriebsart | null): string | null {
  switch (key) {
    case 'setup.sells':
      if (betriebsart === 'dienstleistung') return 'services';
      if (betriebsart === 'handel' || betriebsart === 'gastronomie') return 'goods';
      if (betriebsart === 'handwerk_bau') return 'both';
      if (betriebsart === 'verein') return 'fees';
      return null;
    case 'setup.channels': {
      // A till is suggested only where the Betriebsart runs one (implementation map Z7: Handel, Gastronomie,
      // Verein), never from the Kasse area alone: it is on by default, so a Dienstleistung or a fresh book would
      // otherwise read "Kasse führen" as done. A person who sells at a till says so in this question.
      const list = ['invoice'];
      if (areas.has('kasse') && (betriebsart === 'handel' || betriebsart === 'gastronomie' || betriebsart === 'verein')) list.push('till');
      return list.join(',');
    }
    case 'setup.currencies':
      return 'chf';
    case 'setup.suppliers':
      return areas.has('kreditoren') ? 'yes' : null;
    case 'setup.stock':
      return areas.has('lager') ? 'yes' : null;
    case 'setup.purchase_orders':
      return areas.has('bestellungen') ? 'yes' : null;
    case 'setup.time_billing':
      return areas.has('projekte') ? 'yes' : null;
    case 'setup.staff':
      return areas.has('personal') ? 'yes' : null;
    case 'setup.assets':
      return areas.has('anlagen') ? 'yes' : null;
    default:
      return null;
  }
}

/** Every area of the menu, for a caller that needs the list without importing `bookAreas` itself. */
export const ALL_BOOK_AREAS: readonly BookArea[] = BOOK_AREAS;
