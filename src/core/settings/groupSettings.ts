/**
 * A46 K2 (§4.1, §6b): the Konzern settings. Two kinds, kept apart on purpose:
 *
 * - `GROUP_HOLDER_SETTINGS` are GROUP keys (`holder: 'group'`): stored in `group_setting`, set only by the group verb
 *   `group_setting_set` (`group.managers`, audited in `group_audit`), never by `settings_set`. They are NOT spread
 *   into `SETTINGS`: a company's settings screen, its package and its sweeps never list a key no company holds.
 *   `settingDef` resolves them, so the group verb reads the def (schema, `humanOnly`) from the one registry.
 * - `GROUP_COMPANY_SETTINGS` are company keys about the company's own Konzernkonten, set in the company's own seat
 *   with `settings_set`, spread into `SETTINGS` like every other module.
 *
 * Every default is today's behaviour (D172, D278 "no prison"): `group.depth` `off`, and with no flagged account and
 * no group nothing here changes an answer.
 */

import type { SettingDef } from './registry.js';

const GROUP_AREA = { id: 'A46', label: { en: 'Group', 'de-CH': 'Gruppe' } } as const;

/** The depth levels of the Konzern, cumulative (US-A46.1): each opens what the one before it opens, and more. */
export const GROUP_DEPTH_LEVELS = ['off', 'view', 'intercompany', 'consolidation'] as const;
export type GroupDepth = (typeof GROUP_DEPTH_LEVELS)[number];

/** The translation kinds a Konzern account may carry (US-A46.67); `group.fx_rate_types` bounds them. */
export const GROUP_FX_RATE_KINDS = ['closing', 'average', 'historical', 'budget'] as const;

export const GROUP_HOLDER_SETTINGS: readonly SettingDef[] = [
  {
    key: 'group.depth',
    holder: 'group',
    schema: { type: 'enum', values: [...GROUP_DEPTH_LEVELS] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    humanOnly: true,
    moneyPath: true,
    area: GROUP_AREA,
    label: { en: 'Depth of the group', 'de-CH': 'Tiefe des Konzerns' },
    description: {
      en: 'off (default): no group behaviour in any company. view: the Konzern chart, the mapping, the group rate and the check. intercompany: adds the partner companies, the Konzernkonten and the partner on a line. consolidation: adds the runs. Lowering hides, it deletes nothing. Only a person can change this.',
      'de-CH': 'off (Standard): kein Konzernverhalten in keiner Firma. view: Konzernkontenplan, Zuordnung, Konzernkurs und Prüfung. intercompany: dazu Partnerfirmen, Konzernkonten und die Partnerfirma auf der Zeile. consolidation: dazu die Läufe. Tiefer stellen blendet aus, gelöscht wird nichts. Nur eine Person kann das ändern.',
    },
  },
  {
    key: 'group.chart_source',
    holder: 'group',
    schema: { type: 'enum', values: ['parent', 'member', 'own'] },
    default: 'parent',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    humanOnly: true,
    moneyPath: true,
    area: GROUP_AREA,
    label: { en: 'Where the Konzern chart starts', 'de-CH': 'Woher der Konzernkontenplan kommt' },
    description: {
      en: 'parent (default): the Konzern chart starts as a copy of the parent company\'s chart. member: a copy of another member\'s chart. own: an empty chart, account by account. Only a person can change this.',
      'de-CH': 'parent (Standard): Der Konzernkontenplan beginnt als Kopie des Kontenplans der Muttergesellschaft. member: als Kopie des Kontenplans einer anderen Firma der Gruppe. own: leer, Konto für Konto. Nur eine Person kann das ändern.',
    },
  },
  {
    key: 'group.fx_rate_types',
    holder: 'group',
    schema: { type: 'string', maxLength: 120 },
    default: GROUP_FX_RATE_KINDS.join(','),
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    humanOnly: true,
    moneyPath: true,
    area: GROUP_AREA,
    label: { en: 'Translation kinds of Konzern accounts', 'de-CH': 'Umrechnungsarten der Konzernkonten' },
    description: {
      en: 'The kinds a Konzern account may be translated with, comma separated, from closing, average, historical and budget (default all four). Only a person can change this.',
      'de-CH': 'Die Arten, mit denen ein Konzernkonto umgerechnet werden darf, durch Komma getrennt, aus closing, average, historical und budget (Standard alle vier). Nur eine Person kann das ändern.',
    },
  },
  {
    key: 'group.fx_shared_rates',
    holder: 'group',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    humanOnly: true,
    moneyPath: true,
    area: GROUP_AREA,
    label: { en: 'One group rate for VAT', 'de-CH': 'Ein Konzernkurs für die MWST' },
    description: {
      en: 'off (default): each company keeps its own rates. on: a company that converts on the method group (MWSTV Art. 45 Abs. 4) reads the group rate when it has no own rate for the day; its own rate still wins. Only a person can change this.',
      'de-CH': 'off (Standard): Jede Firma führt ihre eigenen Kurse. on: Eine Firma mit der Methode Konzernkurs (MWSTV Art. 45 Abs. 4) liest den Konzernkurs, wenn sie für den Tag keinen eigenen Kurs hat; ihr eigener Kurs geht vor. Nur eine Person kann das ändern.',
    },
  },
  // US-A46.18: one search over every company of the group.
  {
    key: 'group.search',
    holder: 'group',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    humanOnly: true,
    area: GROUP_AREA,
    label: { en: 'Search in all companies', 'de-CH': 'Suche in allen Firmen' },
    description: {
      en: 'off (default): each company is searched on its own. on: whoever may see the group can search the records and the files of all its companies at once. Everybody finds only what they may open in the company itself. Only a person can change this.',
      'de-CH': 'off (Standard): Jede Firma wird für sich durchsucht. on: Wer die Gruppe sehen darf, kann die Einträge und die Dateien aller ihrer Firmen auf einmal durchsuchen. Jede Person findet nur, was sie in der Firma selbst öffnen darf. Nur eine Person kann das ändern.',
    },
  },
  // US-A46.124: how far the two sides of a pair may differ and still count as agreed.
  {
    key: 'group.ic_tolerance_minor',
    holder: 'group',
    schema: { type: 'integer', min: 0, max: 100000 },
    default: 0,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    humanOnly: true,
    moneyPath: true,
    area: GROUP_AREA,
    label: { en: 'Difference that still counts as agreed', 'de-CH': 'Differenz, die noch als abgestimmt gilt' },
    description: {
      en: 'What one company claims and the other owes may differ by this much, in the smallest unit of the group\'s currency (Rappen; 0 to 100000), and still count as agreed in the difference report. 0 (default): every Rappen shows. It changes no booking. Only a person can change this.',
      'de-CH': 'Um so viel dürfen Forderung und Schuld zweier Firmen auseinanderliegen, in der kleinsten Einheit der Währung der Gruppe (Rappen; 0 bis 100000), und gelten im Differenzbericht noch als abgestimmt. 0 (Standard): Jeder Rappen wird gezeigt. An den Buchungen ändert es nichts. Nur eine Person kann das ändern.',
    },
  },
  {
    key: 'group.ic_tolerance_currency',
    holder: 'group',
    schema: { type: 'enum', values: ['group', 'document'] },
    default: 'group',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    humanOnly: true,
    moneyPath: true,
    area: GROUP_AREA,
    label: { en: 'Currency of that difference', 'de-CH': 'Währung dieser Differenz' },
    description: {
      en: 'group (default): a difference in another currency is translated into the group\'s currency at the group rate of the day, then compared. document: it is compared in the currency of the documents. Only a person can change this.',
      'de-CH': 'group (Standard): Eine Differenz in einer anderen Währung wird zum Konzernkurs des Tages in die Währung der Gruppe umgerechnet und dann verglichen. document: Verglichen wird in der Währung der Belege. Nur eine Person kann das ändern.',
    },
  },
  {
    key: 'group.agent_managers',
    holder: 'group',
    schema: { type: 'enum', values: ['refuse', 'allow'] },
    default: 'refuse',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    humanOnly: true,
    moneyPath: true,
    area: GROUP_AREA,
    label: { en: 'An agent may manage the group', 'de-CH': 'Ein Agent darf die Gruppe verwalten' },
    description: {
      en: 'refuse (default): no agent seat holds group.managers, a stored grant stays unused. allow: a person may grant an agent group.managers; on a file nobody was invited to, the agent can then add any company to the group. A grant made before the last switch to allow stays unused until a person grants it again. Only a person can change this.',
      'de-CH': 'refuse (Standard): Kein Agent hat group.managers, ein gespeichertes Recht bleibt ungenutzt. allow: Eine Person darf einem Agenten group.managers geben; in einer Datei ohne eingeladene Personen kann der Agent dann jede Firma zur Gruppe hinzufügen. Ein Recht von vor dem letzten Wechsel auf allow bleibt ungenutzt, bis eine Person es erneut gibt. Nur eine Person kann das ändern.',
    },
  },
];

const COMPANY_AREA = { id: 'A46', label: { en: 'Group', 'de-CH': 'Gruppe' } } as const;

export const GROUP_COMPANY_SETTINGS: readonly SettingDef[] = [
  // US-A46.84, .85: the partner company on a manual line on a Konzernkonto.
  {
    key: 'group.ic_partner_on_line',
    schema: { type: 'enum', values: ['off', 'warn', 'require'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    moneyPath: true,
    area: COMPANY_AREA,
    label: { en: 'Partner company on a Konzernkonto line', 'de-CH': 'Partnerfirma auf einer Zeile eines Konzernkontos' },
    description: {
      en: 'off (default): a partner is taken when given and never asked. warn: a manual booking on a Konzernkonto without a partner books and warns. require: it is refused. Bookings from documents (invoice, bill, payment, bank line) are never judged.',
      'de-CH': 'off (Standard): Eine Partnerfirma wird übernommen, wenn sie angegeben ist, und nie verlangt. warn: Eine manuelle Buchung auf einem Konzernkonto ohne Partnerfirma wird gebucht und gemeldet. require: Sie wird abgelehnt. Buchungen aus Belegen (Rechnung, Kreditor, Zahlung, Bankzeile) werden nie geprüft.',
    },
  },
  // US-A46.86: a manual booking on a Konzernkonto.
  {
    key: 'group.ic_manual_posting',
    schema: { type: 'enum', values: ['allow', 'warn', 'refuse'] },
    default: 'allow',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    moneyPath: true,
    area: COMPANY_AREA,
    label: { en: 'Manual bookings on a Konzernkonto', 'de-CH': 'Manuelle Buchungen auf einem Konzernkonto' },
    description: {
      en: 'allow (default): as any account. warn: a manual booking books and warns that the account takes group documents. refuse: a manual booking is refused. A reversal and every booking from a document are never refused. Manual means a booking entered by hand (Buchung, compose); a journal import, a recurring journal entry and a scheduled template are not checked.',
      'de-CH': 'allow (Standard): wie jedes Konto. warn: Eine manuelle Buchung wird gebucht und meldet, dass das Konto Konzernbelege aufnimmt. refuse: Eine manuelle Buchung wird abgelehnt. Ein Storno und jede Buchung aus einem Beleg werden nie abgelehnt. Manuell heisst von Hand erfasst (Buchung, Erfassen); ein Journalimport, eine wiederkehrende Buchung und eine geplante Vorlage werden nicht geprüft.',
    },
  },
  // US-A46.3: an issued document to a partner company lies in that company's inbox, or not.
  {
    key: 'group.ic_mirror',
    schema: { type: 'enum', values: ['off', 'draft'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'issue',
    moneyPath: true,
    area: COMPANY_AREA,
    label: { en: 'Hand invoices to the partner company', 'de-CH': 'Rechnungen der Partnerfirma übergeben' },
    description: {
      en: 'off (default): an invoice to a partner company goes out as to any customer. draft: an invoice or credit note issued to a partner company also lies in that company\'s inbox, with its lines, VAT and PDF. Nothing is booked there; its own people decide. Cancelling an invoice the partner has already taken is refused.',
      'de-CH': 'off (Standard): Eine Rechnung an eine Partnerfirma geht hinaus wie an jeden Kunden. draft: Eine Rechnung oder Gutschrift an eine Partnerfirma liegt zusätzlich in deren Eingang, mit Zeilen, MWST und PDF. Dort wird nichts gebucht, die Leute dort entscheiden selbst. Das Stornieren einer Rechnung, die der Partner schon übernommen hat, wird abgelehnt.',
    },
  },
  // US-A46.97: a partner's invoice that arrives on two ways is one bill.
  {
    key: 'group.ic_duplicate_check',
    schema: { type: 'enum', values: ['refuse', 'warn', 'off'] },
    default: 'refuse',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    moneyPath: true,
    area: COMPANY_AREA,
    label: { en: 'The same invoice of a partner company twice', 'de-CH': 'Dieselbe Rechnung einer Partnerfirma zweimal' },
    description: {
      en: 'refuse (default): when a partner company\'s invoice from the inbox is already there as a draft or a bill, a second bill for it is refused until you confirm it is another one. warn: the second bill is made and the answer names the first. off: not checked. Without invoices from a partner company nothing is checked.',
      'de-CH': 'refuse (Standard): Ist die Rechnung einer Partnerfirma aus dem Eingang schon als Entwurf oder Rechnung da, wird eine zweite dafür abgelehnt, bis du bestätigst, dass es eine andere ist. warn: Die zweite Rechnung entsteht, und die Antwort nennt die erste. off: Keine Prüfung. Ohne Rechnungen einer Partnerfirma wird nichts geprüft.',
    },
  },
  // US-A46.87: one Konzernkonto with the partner on the line, or one account per partner.
  {
    key: 'group.ic_account_style',
    schema: { type: 'enum', values: ['one_with_partner', 'per_partner'] },
    default: 'one_with_partner',
    owningCapability: 'manage_chart',
    dialCapability: 'post',
    moneyPath: true,
    area: COMPANY_AREA,
    label: { en: 'Konzernkonten: one or per partner', 'de-CH': 'Konzernkonten: eines oder je Partner' },
    description: {
      en: 'one_with_partner (default): one Konzernkonto for all partners, the partner on each line. per_partner: one account per partner, the account names its partner and every line on it takes that partner. Switching is refused while a Konzernkonto has a balance.',
      'de-CH': 'one_with_partner (Standard): ein Konzernkonto für alle Partner, die Partnerfirma auf jeder Zeile. per_partner: ein Konto je Partner, das Konto nennt seine Partnerfirma und jede Zeile darauf übernimmt sie. Der Wechsel wird abgelehnt, solange ein Konzernkonto einen Saldo hat.',
    },
  },
];
