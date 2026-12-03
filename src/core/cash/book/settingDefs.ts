/**
 * D243, cluster R: the `book` slice's settings rows (D172: every behaviour a setting with a default), spread
 * into the workspace settings registry through `../settingDefs.ts`. Type-only imports, so the registry can
 * load this file without a cycle.
 *
 * Two keys sit outside the `cash.*` family because they change other capabilities' behaviour (the R01 Fehler
 * rows): `payments.money_accounts` (A14, ka-use-pay-account) and `dashboard.cash_scope` (F00,
 * ka-use-liquid-tile). They live here because R01 owns the fix and the one money-account rule.
 */
import type { SettingDef } from '../../settings/registry.js';

const AREA = { id: 'R01', label: { en: 'Cash book', 'de-CH': 'Kassenbuch' } } as const;

export const CASH_BOOK_SETTINGS: readonly SettingDef[] = [
  {
    key: 'payments.money_accounts',
    schema: { type: 'enum', values: ['registered', 'any_asset'] },
    default: 'registered',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    moneyPath: true,
    area: { id: 'A14', label: { en: 'Payments', 'de-CH': 'Zahlungen' } },
    label: { en: 'Accounts a payment may land on', 'de-CH': 'Konten für Zahlungen' },
    description: {
      en: 'registered (default): a payment lands only on a money account, the ledger account of a Bankkonto or of a Kasse (while no Bankkonto is registered, 1020 counts as the bank). any_asset: any asset account outside the receivables, VAT and correction accounts, the rule before D243.',
      'de-CH': 'registered (Standard): eine Zahlung landet nur auf einem Geldkonto, dem Konto eines Bankkontos oder einer Kasse (solange kein Bankkonto erfasst ist, gilt 1020 als Bank). any_asset: jedes Aktivkonto ausser Forderungen, MWST und Korrekturkonten, die Regel vor D243.',
    },
  },
  {
    key: 'dashboard.cash_scope',
    schema: { type: 'enum', values: ['liquidity', 'bank_only'] },
    default: 'liquidity',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: { id: 'F00', label: { en: 'Overview', 'de-CH': 'Übersicht' } },
    label: { en: 'Liquid funds tile', 'de-CH': 'Kachel Flüssige Mittel' },
    description: {
      en: 'liquidity (default): the tile adds the Bankkonten and the Kassen. bank_only: the Bankkonten only, and the tile says so.',
      'de-CH': 'liquidity (Standard): die Kachel zählt Bankkonten und Kassen. bank_only: nur die Bankkonten, und die Kachel sagt es.',
    },
  },
  {
    key: 'cash.book_columns',
    schema: { type: 'enum', values: ['all', 'compact'] },
    default: 'all',
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: AREA,
    label: { en: 'Cash book columns', 'de-CH': 'Spalten im Kassenbuch' },
    description: {
      en: 'all (default): Datum, Beleg, Text, Einnahme, Ausgabe, Saldo, Grund and Partei. compact: without Grund and Partei.',
      'de-CH': 'all (Standard): Datum, Beleg, Text, Einnahme, Ausgabe, Saldo, Grund und Partei. compact: ohne Grund und Partei.',
    },
  },
  {
    key: 'cash.require_party',
    schema: { type: 'enum', values: ['warn', 'refuse', 'off'] },
    default: 'warn',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    area: AREA,
    label: { en: 'From whom, to whom', 'de-CH': 'Von wem, an wen' },
    description: {
      en: 'A cash entry names from whom or to whom, an expense also what for (ESTV MWST-Info 16 Ziff. 1.6.3). warn (default): booked with a warning. refuse: not booked. off: no check.',
      'de-CH': 'Eine Kassenbuchung nennt, von wem oder an wen, eine Ausgabe auch wofür (ESTV MWST-Info 16 Ziff. 1.6.3). warn (Standard): gebucht, mit Warnung. refuse: nicht gebucht. off: keine Prüfung.',
    },
  },
  {
    key: 'cash.negative_balance',
    schema: { type: 'enum', values: ['warn', 'refuse', 'off'] },
    default: 'warn',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    moneyPath: true,
    area: AREA,
    label: { en: 'Negative cash', 'de-CH': 'Negative Kasse' },
    description: {
      en: 'A Kasse can never hold less than nothing; a negative day proves a missing or wrong entry (BVGer A-5892/2018 E. 3.1). warn (default): booked with a warning. refuse: no posting that would make any day negative is booked, whichever verb posts it (a reversal always books). off: no check.',
      'de-CH': 'Eine Kasse kann nie weniger als nichts enthalten; ein negativer Tag beweist eine fehlende oder falsche Buchung (BVGer A-5892/2018 E. 3.1). warn (Standard): gebucht, mit Warnung. refuse: keine Buchung, die einen Tag negativ machen würde, wird gebucht, egal woher sie kommt (ein Storno bucht immer). off: keine Prüfung.',
    },
  },
  {
    key: 'ledger.belegnummer_cash_series',
    schema: { type: 'boolean' },
    default: false,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: AREA,
    label: { en: 'Own number series per Kasse', 'de-CH': 'Eigene Nummernfolge pro Kasse' },
    description: {
      en: 'Off (default): one Belegnummer series for everything. On: each Kasse numbers its entries K1, K2, ... without gaps, assigned at posting and never reused.',
      'de-CH': 'Aus (Standard): eine Belegnummernfolge für alles. Ein: jede Kasse nummeriert ihre Buchungen K1, K2, ... lückenlos, beim Buchen vergeben und nie wiederverwendet.',
    },
  },
  {
    key: 'cash.stale_days',
    schema: { type: 'integer', min: 0, max: 365, unit: 'days' },
    default: 0,
    owningCapability: 'manage_settings',
    dialCapability: 'customize',
    area: AREA,
    label: { en: 'Remind when the Kasse is not kept', 'de-CH': 'Erinnern, wenn die Kasse ruht' },
    description: {
      en: 'Days without a cash entry after which TILL adds a Pendenz. 0 (default): no reminder. The cash book is to be kept promptly (BVGer A-5892/2018 E. 2.4.3).',
      'de-CH': 'Tage ohne Kassenbuchung, nach denen TILL eine Pendenz anlegt. 0 (Standard): keine Erinnerung. Das Kassenbuch ist zeitnah zu führen (BVGer A-5892/2018 E. 2.4.3).',
    },
  },
  {
    key: 'cash.require_beleg',
    schema: { type: 'boolean' },
    default: false,
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    area: AREA,
    label: { en: 'Eigenbeleg without a receipt', 'de-CH': 'Eigenbeleg ohne Quittung' },
    description: {
      en: 'Off (default): no check. On: an entry without an attached Beleg needs a text saying why, and is marked Eigenbeleg (OR Art. 957a: a voucher per booking).',
      'de-CH': 'Aus (Standard): keine Prüfung. Ein: eine Buchung ohne Beleg braucht einen Text, warum, und wird als Eigenbeleg vermerkt (OR Art. 957a: ein Beleg pro Buchung).',
    },
  },
  {
    key: 'cash.beleg_to_draft',
    schema: { type: 'boolean' },
    default: false,
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    area: AREA,
    label: { en: 'Photographed receipt to a cash draft', 'de-CH': 'Fotografierter Beleg als Kassenentwurf' },
    description: {
      en: 'Off (default): a captured receipt waits for its bank line. On: a captured receipt paid in cash becomes a draft cash entry; nothing posts until you book it.',
      'de-CH': 'Aus (Standard): ein erfasster Beleg wartet auf seine Bankzeile. Ein: ein bar bezahlter Beleg wird ein Entwurf im Kassenbuch; gebucht wird erst, wenn du buchst.',
    },
  },
  {
    key: 'cash.private_goods',
    schema: { type: 'boolean' },
    default: false,
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    moneyPath: true,
    area: AREA,
    label: { en: 'Goods for private use', 'de-CH': 'Warenbezug privat' },
    description: {
      en: 'Off (default): no reason for it. On: the reason Warenbezug privat books the goods at cost against Privat and corrects the input tax (ESTV MWST-Info 08 Ziff. 2.2), never as turnover.',
      'de-CH': 'Aus (Standard): kein Grund dafür. Ein: der Grund Warenbezug privat bucht die Ware zum Einstandswert gegen Privat und korrigiert die Vorsteuer (ESTV MWST-Info 08 Ziff. 2.2), nie als Umsatz.',
    },
  },
  {
    key: 'cash.deposit_via_transit',
    schema: { type: 'boolean' },
    default: false,
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    moneyPath: true,
    area: AREA,
    label: { en: 'Deposits through a transit account', 'de-CH': 'Einzahlungen über Geldtransfer' },
    description: {
      en: 'Off (default): the bank line books against the Kasse. On: the reason Bareinzahlung Bank books the Kasse to the transit account, and the bank line clears it.',
      'de-CH': 'Aus (Standard): die Bankzeile bucht gegen die Kasse. Ein: der Grund Bareinzahlung Bank bucht die Kasse auf das Geldtransferkonto, und die Bankzeile gleicht es aus.',
    },
  },
  {
    key: 'cash.deposit_fee_max_minor',
    schema: { type: 'integer', min: 0, max: 100000 },
    default: 0,
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    moneyPath: true,
    area: AREA,
    label: { en: 'Deposit fee up to', 'de-CH': 'Einzahlungsgebühr bis' },
    description: {
      en: 'The largest fee, in Rappen, the bank may keep from a cash deposit that waits on the transit account. 0 (default): off, a bank line clears only what it shows. Above 0: a credit up to that much below the waiting deposit clears all of it, and the difference books on the bank fee account (bank.fee_account, else 6940, else 6900).',
      'de-CH': 'Die grösste Gebühr in Rappen, die die Bank von einer Bareinzahlung auf dem Geldtransferkonto abziehen darf. 0 (Standard): aus, eine Bankzeile gleicht nur aus, was sie zeigt. Über 0: eine Gutschrift, die höchstens so viel unter der wartenden Einzahlung liegt, gleicht sie ganz aus, und der Unterschied bucht auf das Konto für Bankspesen (bank.fee_account, sonst 6940, sonst 6900).',
    },
  },
  {
    key: 'cash.transit_account',
    schema: { type: 'string', maxLength: 6 },
    default: '1090',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    moneyPath: true,
    area: AREA,
    label: { en: 'Transit account', 'de-CH': 'Geldtransferkonto' },
    description: {
      en: 'The account a cash deposit waits on until the bank shows it: 1090 Geldtransfer (a suggested practice number, no statutory one; created when first used, editable).',
      'de-CH': 'Das Konto, auf dem eine Bareinzahlung wartet, bis die Bank sie zeigt: 1090 Geldtransfer (ein Vorschlag aus der Praxis, keine gesetzliche Nummer; beim ersten Gebrauch angelegt, änderbar).',
    },
  },
  {
    key: 'cash.private_account.einzelfirma',
    schema: { type: 'string', maxLength: 6 },
    default: '2850',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    moneyPath: true,
    area: AREA,
    label: { en: 'Private account, sole proprietorship', 'de-CH': 'Privatkonto, Einzelfirma' },
    description: {
      en: 'The account Privatbezug and Privateinlage book on for a sole proprietorship: 2850 Privat (default, Kontenrahmen KMU).',
      'de-CH': 'Das Konto für Privatbezug und Privateinlage einer Einzelfirma: 2850 Privat (Standard, Kontenrahmen KMU).',
    },
  },
  {
    key: 'cash.private_account.gmbh',
    schema: { type: 'string', maxLength: 6 },
    default: '2850',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    moneyPath: true,
    area: AREA,
    label: { en: 'Private account, GmbH', 'de-CH': 'Privatkonto, GmbH' },
    description: {
      en: 'The account a withdrawal or contribution of a GmbH shareholder books on. The KMU seed has no shareholder Kontokorrent yet, so the default is 2850; set the Kontokorrent number your Treuhänder uses.',
      'de-CH': 'Das Konto für Bezug oder Einlage einer Gesellschafterin der GmbH. Der KMU-Kontenplan hat noch kein Kontokorrent Gesellschafter, darum ist 2850 der Standard; trag die Nummer ein, die dein Treuhänder führt.',
    },
  },
  {
    key: 'cash.private_account.ag',
    schema: { type: 'string', maxLength: 6 },
    default: '2850',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    moneyPath: true,
    area: AREA,
    label: { en: 'Private account, AG', 'de-CH': 'Privatkonto, AG' },
    description: {
      en: 'The account a withdrawal or contribution of an AG shareholder books on. The KMU seed has no shareholder Kontokorrent yet, so the default is 2850; set the Kontokorrent number your Treuhänder uses.',
      'de-CH': 'Das Konto für Bezug oder Einlage eines Aktionärs der AG. Der KMU-Kontenplan hat noch kein Kontokorrent Aktionär, darum ist 2850 der Standard; trag die Nummer ein, die dein Treuhänder führt.',
    },
  },
];
