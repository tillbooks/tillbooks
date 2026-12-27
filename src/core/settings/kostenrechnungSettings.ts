/**
 * D285 (Kostenrechnung) and D283 point 5 (OR Art. 959a Abs. 4), 17.12.2026: the settings the confirmed Fix rows add
 * (D172, every behaviour a setting with a sensible default). Every default is today's behaviour (D278 "no prison"):
 * a book that never touches these keys books and reports exactly as before. Kept in their own module and spread
 * into `SETTINGS` as one line, the way `kreditorenSettings.ts` is.
 */

import type { SettingDef } from './registry.js';

const AREA = { id: 'A01', label: { en: 'Cost accounting', 'de-CH': 'Kostenrechnung' } } as const;

export const KOSTENRECHNUNG_SETTINGS: readonly SettingDef[] = [
  // ks-archived-post: an archived cost centre on a new booking. Reversals, depreciation runs and accrual reversals of
  // existing documents stay possible either way (non-author check F7).
  {
    key: 'costing.archived_posting',
    schema: { type: 'enum', values: ['allow', 'refuse'] },
    default: 'allow',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    moneyPath: true,
    area: AREA,
    label: { en: 'Archived cost centre on a new booking', 'de-CH': 'Archivierte Kostenstelle auf neuer Buchung' },
    description: {
      en: 'allow (default, as today in the journal): a new booking may still name an archived cost centre. refuse: a new booking naming one is refused cost_center_archived; what a booked document carries forward still books: its credit note, its Skonto, moving its cost off by reclassification, its VAT correction, a reversal, a depreciation, an accrual Storno.',
      'de-CH': 'allow (Standard, wie heute im Journal): Eine neue Buchung darf eine archivierte Kostenstelle noch nennen. refuse: Eine neue Buchung mit einer archivierten Kostenstelle wird abgelehnt (cost_center_archived); was ein gebuchter Beleg weiterträgt, bucht weiter: seine Gutschrift, sein Skonto, das Umbuchen weg von der Kostenstelle, seine MWST-Korrektur, ein Storno, eine Abschreibung, der Storno einer Abgrenzung.',
    },
  },
  // rg-engine: the account's cost-centre switch (`cost_center_allowed`) held by the engine too, not only the Studio.
  {
    key: 'costing.account_switch',
    schema: { type: 'enum', values: ['studio', 'everywhere'] },
    default: 'studio',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    moneyPath: true,
    area: AREA,
    label: { en: 'Where the account\'s cost-centre switch holds', 'de-CH': 'Wo der Kostenstellen-Schalter des Kontos gilt' },
    description: {
      en: 'studio (default, as today): only the Studio offers a cost centre where the account allows one. everywhere: the engine refuses a cost centre on an account that allows none (cost_center_not_allowed), for the agent and the API too; what a booked document carries forward (a reversal, a credit note, a Skonto, a correction) keeps its cost centre.',
      'de-CH': 'studio (Standard, wie heute): Nur das Studio bietet eine Kostenstelle an, wo das Konto eine erlaubt. everywhere: Auch der Agent und die Schnittstelle buchen keine Kostenstelle auf ein Konto, das keine erlaubt (cost_center_not_allowed); was ein gebuchter Beleg weiterträgt (Storno, Gutschrift, Skonto, Korrektur), behält seine Kostenstelle.',
    },
  },
  // D285 KR2 (US-A01.K31, rg-required): the per-account cost-centre rule column. The rule itself is master data on the
  // account (`account_axis_rule_set`); this key only shows the column and admits the two new values.
  {
    key: 'costing.account_rules',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    moneyPath: true,
    area: AREA,
    label: { en: 'Cost-centre rule per account', 'de-CH': 'Kostenstellen-Regel je Konto' },
    description: {
      en: 'off (default, as today): every account is free (a cost centre may be named) or never (the account takes none), the built switch; required and fixed are refused feature_off. on: an account may also be required (a booking line on it should name a cost centre, see costing.missing_axis) or fixed with its cost centre (account_axis_rule_set). Switching back to off hides the column and changes no rule already set.',
      'de-CH': 'off (Standard, wie heute): Jedes Konto ist frei (eine Kostenstelle darf stehen) oder nie (das Konto nimmt keine), der bisherige Schalter; Pflicht und fix werden mit feature_off abgelehnt. on: Ein Konto kann auch Pflicht sein (eine Buchungszeile darauf soll eine Kostenstelle nennen, siehe costing.missing_axis) oder fix mit seiner Kostenstelle (account_axis_rule_set). Zurück auf off blendet die Spalte aus und ändert keine gesetzte Regel.',
    },
  },
  // D285 KR2 (US-A01.K32, rg-missing): what a booking line without a cost centre on a required account does.
  {
    key: 'costing.missing_axis',
    schema: { type: 'enum', values: ['warn', 'refuse'] },
    default: 'warn',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    moneyPath: true,
    area: AREA,
    label: { en: 'Booking without a required cost centre', 'de-CH': 'Buchung ohne nötige Kostenstelle' },
    description: {
      en: 'warn (default): the booking posts, its answer names the line (missingCostCentre) and axis_missing_list lists it under «ohne Kostenstelle». refuse: the posting is refused missing_cost_centre before any row is written. Acts only on accounts whose rule is required or fixed. Never counted: the year close, FX revaluation, the VAT settlement, a reversal, depreciation and disposal, and a difference line the engine composes itself (a payment write-off under costing.writeoff_axis exempt, the default, an FX difference, the Kasse count difference). Lines already booked stay as they are.',
      'de-CH': 'warn (Standard): Die Buchung wird gebucht, ihre Antwort nennt die Zeile (missingCostCentre), und axis_missing_list führt sie unter «ohne Kostenstelle». refuse: Die Buchung wird mit missing_cost_centre abgelehnt, bevor eine Zeile geschrieben ist. Wirkt nur auf Konten mit der Regel Pflicht oder fix. Nie gezählt: der Jahresabschluss, die Fremdwährungsbewertung, die MWST-Abrechnung, ein Storno, Abschreibung und Abgang sowie eine Differenzzeile, die TILL selbst bildet (die Ausbuchung einer Zahlung unter costing.writeoff_axis exempt, dem Standard, eine Kursdifferenz, die Kassendifferenz). Gebuchte Zeilen bleiben, wie sie sind.',
    },
  },
  // D285 KR2-C5 (US-A01.K31, critic 21.12.2026, ruling L-24): `required` and `fixed` on a balance-sheet account.
  {
    key: 'costing.rule_on_balance_accounts',
    schema: { type: 'enum', values: ['refuse', 'allow'] },
    default: 'refuse',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    moneyPath: true,
    area: AREA,
    label: { en: 'Cost-centre rule on balance-sheet accounts', 'de-CH': 'Kostenstellen-Regel auf Bilanzkonten' },
    description: {
      en: 'refuse (default): the rules required and fixed are set only on income and expense accounts; on a balance-sheet account account_axis_rule_set answers rule_not_on_balance_account (a required 1100 Debitoren would stop every invoice and payment under refuse). allow: they may be set on any account. free and never are settable on any account either way. Switching back to refuse changes no rule already set.',
      'de-CH': 'refuse (Standard): Die Regeln Pflicht und fix gibt es nur auf Ertrags- und Aufwandkonten; auf einem Bilanzkonto antwortet account_axis_rule_set mit rule_not_on_balance_account (ein Pflicht-Konto 1100 Debitoren würde unter refuse jede Rechnung und Zahlung stoppen). allow: Sie gehen auf jedem Konto. frei und nie gehen so oder so auf jedem Konto. Zurück auf refuse ändert keine gesetzte Regel.',
    },
  },
  // D285 KR2-C2 (US-A01.K31, critic 21.12.2026): what a payment's write-off or recovery leg carries.
  {
    key: 'costing.writeoff_axis',
    schema: { type: 'enum', values: ['exempt', 'carry_document_axis'] },
    default: 'exempt',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    moneyPath: true,
    area: AREA,
    label: { en: 'Cost centre of a write-off', 'de-CH': 'Kostenstelle einer Ausbuchung' },
    description: {
      en: 'exempt (default, as built): a payment\'s write-off or recovery leg is the payment\'s difference; it books without a cost centre and is never refused or listed under «ohne Kostenstelle», whatever its size. carry_document_axis: the leg carries the cost centres of the invoice it settles where the invoice\'s posting has them, and is then judged like any line: on a required account without a cost centre it is listed under warn and refused under refuse. Today no invoice posts a cost centre (that comes with KR4) and a write-off on a supplier bill is refused, so in practice the leg books without a cost centre: on a required write-off account warn lists every write-off and refuse refuses it.',
      'de-CH': 'exempt (Standard, wie gebaut): Die Ausbuchung oder Wiedereinbringung einer Zahlung ist ihre Differenz; sie bucht ohne Kostenstelle und wird nie abgelehnt oder unter «ohne Kostenstelle» geführt, wie gross sie auch ist. carry_document_axis: Sie trägt die Kostenstellen der Rechnung, die sie ausgleicht, soweit deren Buchung welche hat, und wird dann wie jede Zeile beurteilt: auf einem Pflicht-Konto ohne Kostenstelle wird sie unter warn geführt und unter refuse abgelehnt. Heute bucht keine Rechnung eine Kostenstelle (das kommt mit KR4), und eine Ausbuchung auf einer Lieferantenrechnung wird abgelehnt; die Ausbuchung bucht also vorerst ohne Kostenstelle: Ist das Ausbuchungskonto Pflicht, führt warn jede Ausbuchung auf, und refuse lehnt sie ab.',
    },
  },
  // D285 KR1 (US-A01.K28, pt-line): the project on the journal line beside the cost centre.
  {
    key: 'ledger.project_on_line',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    moneyPath: true,
    area: AREA,
    label: { en: 'Project on the booking line', 'de-CH': 'Projekt auf der Buchungszeile' },
    description: {
      en: 'off (default, as today): a booking line takes no project (the field project is refused feature_off). on: a line on an income or expense account may name a project of this company (post_entry, save_draft, compose_entry), never a balance line (project_not_allowed). A reversal carries the project of the line it mirrors either way. Lines booked before keep their project through the link run (project_line_link).',
      'de-CH': 'off (Standard, wie heute): Eine Buchungszeile nimmt kein Projekt (das Feld project wird mit feature_off abgelehnt). on: Eine Zeile auf einem Ertrags- oder Aufwandkonto darf ein Projekt dieser Firma nennen (post_entry, save_draft, compose_entry), nie eine Bilanzzeile (project_not_allowed). Ein Storno trägt das Projekt der Zeile, die es spiegelt, so oder so. Früher gebuchte Zeilen behalten ihr Projekt über die Verknüpfung (project_line_link).',
    },
  },
  // wo-project-cc (B02 US-B02.31, pj-use-posting): a project's cost centre on what is booked for it.
  {
    key: 'billing.project_cost_centre',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    moneyPath: true,
    area: { id: 'B02', label: { en: 'Billing time', 'de-CH': 'Zeit verrechnen' } },
    label: { en: 'A project\'s cost centre on its bookings', 'de-CH': 'Kostenstelle des Projekts auf seinen Buchungen' },
    description: {
      en: 'off (default, as today): the cost centre stored on a project is not read when booking. on: a supplier bill line or Spesen line for a project that names no cost centre of its own books on the project\'s cost centre (on a Spesen line before the person\'s default).',
      'de-CH': 'off (Standard, wie heute): Die Kostenstelle am Projekt wird beim Buchen nicht gelesen. on: Eine Lieferantenrechnungs- oder Spesenzeile für ein Projekt ohne eigene Kostenstelle bucht auf die Kostenstelle des Projekts.',
    },
  },
  // D283 point 5, OR Art. 959a Abs. 4: receivables and payables toward shareholders, organs and participations, shown
  // separately on the Bilanz of every company. `auto` changes nothing until an account is marked (`update_account
  // relatedParty`); `off` is for a company that shows them in the Anhang instead, which the article also allows.
  {
    key: 'reports.related_party_positions',
    schema: { type: 'enum', values: ['auto', 'off'] },
    default: 'auto',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    moneyPath: true,
    area: { id: 'A08', label: { en: 'Financial statements', 'de-CH': 'Jahresrechnung' } },
    label: { en: 'Related-party positions on the Bilanz', 'de-CH': 'Posten gegenüber Beteiligten in der Bilanz' },
    description: {
      en: 'auto (default): each Bilanz position shows separately what its marked accounts hold toward shareholders and organs, and toward companies the business holds a participation in (OR Art. 959a Abs. 4); nothing changes until an account is marked. off: no separate lines, for a company that shows them in the Anhang.',
      'de-CH': 'auto (Standard): Jeder Bilanzposten zeigt gesondert, was seine markierten Konten gegenüber Beteiligten und Organen und gegenüber Beteiligungen enthalten (OR Art. 959a Abs. 4); ohne markiertes Konto ändert sich nichts. off: keine eigenen Zeilen, für eine Firma, die sie im Anhang zeigt.',
    },
  },
];
