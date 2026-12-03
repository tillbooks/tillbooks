/**
 * D243, cluster R: the `takings` slice's settings rows (D172: every behaviour a setting with a default), spread
 * into the workspace settings registry through `../settingDefs.ts`. Type-only imports, so the registry can
 * load this file without a cycle.
 *
 * R03 (Tagesumsatz) owns the `cash.takings*`, `cash.card_check`, `cash.vat_recon`, `cash.foreign_tender` and
 * `cash.agent_drafts_takings` keys, the two A43 checks it adds to the table door and the import
 * (`settlement.table_rate_check`, `settlement.net_turnover_check`), and R05's `vouchers.*` behaviour keys (the
 * voucher liability account itself is the shared `vouchers.liability_account`, `../tenderSettingDefs.ts`).
 */
import type { SettingDef } from '../../settings/registry.js';

const AREA = { id: 'R03', label: { en: 'Cash register', 'de-CH': 'Kasse' } } as const;
const VOUCHERS = { id: 'R05', label: { en: 'Vouchers', 'de-CH': 'Gutscheine' } } as const;
const TURNOVER = { id: 'A43', label: { en: 'Turnover', 'de-CH': 'Umsatz' } } as const;

export const CASH_TAKINGS_SETTINGS: readonly SettingDef[] = [
  {
    key: 'cash.takings_mode',
    schema: { type: 'enum', values: ['per_day', 'off'] },
    default: 'per_day',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    moneyPath: true,
    area: AREA,
    label: { en: 'Daily takings', 'de-CH': 'Tagesumsatz' },
    description: {
      en: "per_day: the day's takings are one entry, the gross per VAT rate and the tenders, TILL computes net and tax. off: the Tagesumsatz cannot be posted (a till's day comes only through the turnover import).",
      'de-CH': 'per_day: Der Tagesumsatz ist eine Buchung, brutto pro MWST-Satz und nach Zahlungsart, TILL rechnet Netto und Steuer. off: Der Tagesumsatz kann nicht gebucht werden (der Tag einer Kassensoftware kommt nur über den Umsatz-Import).',
    },
  },
  {
    key: 'cash.takings_revenue_account',
    schema: { type: 'string', maxLength: 6 },
    default: '3200',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    moneyPath: true,
    area: AREA,
    label: { en: 'Revenue account for takings', 'de-CH': 'Ertragskonto für den Tagesumsatz' },
    description: {
      en: 'The revenue account a takings line books on unless the line names its own: 3200 Handelserlöse (default, Kontenrahmen KMU).',
      'de-CH': 'Das Ertragskonto, auf das eine Zeile des Tagesumsatzes bucht, wenn sie kein eigenes nennt: 3200 Handelserlöse (Standard, Kontenrahmen KMU).',
    },
  },
  {
    key: 'cash.takings_span',
    schema: { type: 'enum', values: ['day', 'never', 'free'] },
    default: 'day',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    moneyPath: true,
    area: AREA,
    label: { en: 'Takings of several days in one entry', 'de-CH': 'Umsatz mehrerer Tage in einer Buchung' },
    description: {
      en: 'day: one entry per day; an entry spanning several days is booked with a warning, a whole month only with a reason (BVGer A-5892/2018: a month booked as one figure fails a VAT audit). never: an entry spanning several days is refused. free: no check.',
      'de-CH': 'day: Eine Buchung pro Tag; eine Buchung über mehrere Tage wird mit Warnung gebucht, ein ganzer Monat nur mit Begründung (BVGer A-5892/2018: ein Monat in einer Zahl besteht keine MWST-Kontrolle). never: Eine Buchung über mehrere Tage wird abgelehnt. free: keine Prüfung.',
    },
  },
  {
    key: 'cash.takings_same_day',
    schema: { type: 'enum', values: ['warn', 'refuse'] },
    default: 'warn',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    moneyPath: true,
    area: AREA,
    label: { en: 'Takings of a day booked twice', 'de-CH': 'Tagesumsatz eines Tages doppelt gebucht' },
    description: {
      en: 'When takings already stand on the same Kasse for an overlapping day (the same turnover counted twice). warn: the takings book and the warning names the earlier ones (two shifts on one Kasse are fine). refuse: the takings are refused; correct the earlier ones with a reversal, then book the day again.',
      'de-CH': 'Wenn auf derselben Kasse schon ein Tagesumsatz für einen überlappenden Tag steht (derselbe Umsatz zweimal gezählt). warn: Der Tagesumsatz wird gebucht, und die Warnung nennt den früheren (zwei Schichten auf einer Kasse sind in Ordnung). refuse: Der Tagesumsatz wird abgelehnt; storniere den früheren und buche den Tag neu.',
    },
  },
  {
    key: 'cash.card_check',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    area: AREA,
    label: { en: 'Compare card takings with the provider', 'de-CH': 'Kartenumsatz mit dem Anbieter vergleichen' },
    description: {
      en: "on: the day report compares the card and TWINT takings of each day with the provider's imported settlement and lists every difference. off: no comparison.",
      'de-CH': 'on: Der Tagesbericht vergleicht den Karten- und TWINT-Umsatz jedes Tages mit der importierten Abrechnung des Anbieters und listet jede Abweichung. off: kein Vergleich.',
    },
  },
  {
    key: 'cash.vat_recon',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    area: AREA,
    label: { en: 'Reconcile turnover with the till days', 'de-CH': 'Umsatz mit den Kassentagen abgleichen' },
    description: {
      en: 'on: before the VAT return TILL compares the turnover booked on the revenue accounts with the sum of the takings days and lists every difference. It never changes the return.',
      'de-CH': 'on: Vor der MWST-Abrechnung vergleicht TILL den gebuchten Umsatz auf den Ertragskonten mit der Summe der Kassentage und listet jede Abweichung. Die Abrechnung ändert TILL nie.',
    },
  },
  {
    key: 'cash.foreign_tender',
    schema: { type: 'enum', values: ['off', 'eur'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    moneyPath: true,
    area: AREA,
    label: { en: 'Euro at the till', 'de-CH': 'Euro an der Kasse' },
    description: {
      en: "eur: euro taken at the till convert at the shop's day rate stated on the takings (MWSTV Art. 45: converted when the tax claim arises), change is given in francs, and the euro go to a euro Kasse when one exists. off: the till takes francs only.",
      'de-CH': 'eur: Euro an der Kasse werden zum Tageskurs des Ladens umgerechnet, der im Tagesumsatz steht (MWSTV Art. 45: umgerechnet, wenn die Steuerforderung entsteht), Rückgeld gibt es in Franken, und die Euro gehen in eine Euro-Kasse, wenn es eine gibt. off: Die Kasse nimmt nur Franken.',
    },
  },
  {
    key: 'cash.agent_drafts_takings',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    humanOnly: true,
    area: AREA,
    label: { en: 'Agent drafts the takings from a Z report', 'de-CH': 'Agent schlägt den Tagesumsatz aus dem Z-Bon vor' },
    description: {
      en: 'on: the agent reads a photographed Z report and drafts the takings as a proposal you confirm; it never posts them itself. off: the agent does not draft takings.',
      'de-CH': 'on: Der Agent liest einen fotografierten Z-Bon und legt den Tagesumsatz als Vorschlag an, den du bestätigst; selbst bucht er nie. off: Der Agent schlägt keinen Tagesumsatz vor.',
    },
  },
  // R05, vouchers (Gutscheine).
  {
    key: 'vouchers.enabled',
    schema: { type: 'enum', values: ['off', 'on'] },
    default: 'off',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    moneyPath: true,
    area: VOUCHERS,
    label: { en: 'Vouchers', 'de-CH': 'Gutscheine' },
    description: {
      en: 'on: you sell vouchers at the till and take them as a tender. A value voucher is a means of payment: no VAT at sale, a liability until redeemed (ESTV MI 04). off: no voucher sales.',
      'de-CH': 'on: Du verkaufst Gutscheine an der Kasse und nimmst sie als Zahlungsart an. Ein Wertgutschein ist ein Zahlungsmittel: keine MWST beim Verkauf, eine Schuld bis zur Einlösung (ESTV MI 04). off: kein Gutscheinverkauf.',
    },
  },
  {
    key: 'vouchers.default_kind',
    schema: { type: 'enum', values: ['value', 'service'] },
    default: 'value',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    moneyPath: true,
    area: VOUCHERS,
    label: { en: 'Default voucher kind', 'de-CH': 'Standard-Gutschein' },
    description: {
      en: 'value: a value voucher, no VAT at sale, VAT at redemption. service: a voucher for a named service, taxed at sale (MWSTG Art. 40 Abs. 1 Bst. c: the consideration is received).',
      'de-CH': 'value: Ein Wertgutschein, keine MWST beim Verkauf, MWST bei der Einlösung. service: Ein Gutschein für eine bestimmte Leistung, beim Verkauf versteuert (MWSTG Art. 40 Abs. 1 Bst. c: das Entgelt ist vereinnahmt).',
    },
  },
  // A43 checks added by D243 R03 (ka-use-rate-column, ka-card-gross).
  {
    key: 'settlement.table_rate_check',
    schema: { type: 'enum', values: ['refuse', 'warn'] },
    default: 'refuse',
    owningCapability: 'post',
    dialCapability: 'post',
    humanOnly: true,
    moneyPath: true,
    area: TURNOVER,
    label: { en: 'VAT rate in a turnover table', 'de-CH': 'MWST-Satz in einer Umsatztabelle' },
    description: {
      en: "When a table states a VAT rate per row and it differs from the booking template's tax code for the row's kind. refuse: the row is held with its reason and nothing of it is booked. warn: the row books at the template's code and the warning names it.",
      'de-CH': 'Wenn eine Tabelle pro Zeile einen MWST-Satz nennt und er nicht zum Steuercode der Buchungsvorlage für diese Art passt. refuse: Die Zeile wird mit Grund angehalten und nicht gebucht. warn: Die Zeile bucht zum Code der Vorlage, und die Warnung nennt sie.',
    },
  },
  {
    key: 'settlement.net_turnover_check',
    schema: { type: 'enum', values: ['warn', 'off'] },
    default: 'warn',
    owningCapability: 'post',
    dialCapability: 'post',
    moneyPath: true,
    area: TURNOVER,
    label: { en: 'Card turnover booked net', 'de-CH': 'Kartenumsatz netto gebucht' },
    description: {
      en: "warn: a source whose sale equals the payout after the fee is flagged: card and TWINT turnover is booked gross, the fee is an expense (MWSTV Art. 46). off: no check.",
      'de-CH': 'warn: Eine Quelle, deren Verkauf der Auszahlung nach Gebühr entspricht, wird gemeldet: Karten- und TWINT-Umsatz wird brutto gebucht, die Gebühr ist Aufwand (MWSTV Art. 46). off: keine Prüfung.',
    },
  },
];
