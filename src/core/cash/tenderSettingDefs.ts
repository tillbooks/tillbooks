/**
 * D243, cluster R (Kasse): the tender account settings shared by R03 (Tagesumsatz) and R04 (Verkauf am Tresen),
 * read by `./tenders.ts`. Type-only imports (no cycle).
 */
import type { SettingDef } from '../settings/registry.js';

const AREA = { id: 'R03', label: { en: 'Cash register', 'de-CH': 'Kasse' } } as const;

export const CASH_TENDER_SETTINGS: readonly SettingDef[] = [
  {
    key: 'cash.tender_account.card',
    schema: { type: 'string', maxLength: 6 },
    default: '1045',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    moneyPath: true,
    area: AREA,
    label: { en: 'Account for card takings', 'de-CH': 'Konto für Kartenumsatz' },
    description: {
      en: 'The account a card payment at the till lands on until the provider pays out: 1045 Kreditkarten / Debitkarten (default, Kontenrahmen KMU), created when first used. Never the Kasse: card turnover is booked gross, the fee at payout (MWSTV Art. 46).',
      'de-CH': 'Das Konto, auf dem eine Kartenzahlung an der Kasse liegt, bis der Anbieter auszahlt: 1045 Kreditkarten / Debitkarten (Standard, Kontenrahmen KMU), beim ersten Gebrauch angelegt. Nie die Kasse: Kartenumsatz wird brutto gebucht, die Gebühr bei der Auszahlung (MWSTV Art. 46).',
    },
  },
  {
    key: 'cash.tender_account.twint',
    schema: { type: 'string', maxLength: 6 },
    default: '1046',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    moneyPath: true,
    area: AREA,
    label: { en: 'Account for TWINT takings', 'de-CH': 'Konto für TWINT-Umsatz' },
    description: {
      en: 'The clearing account a TWINT payment lands on until it is paid out: 1046 TWINT-Verrechnung (default, a suggested number, created when first used). Set it to the card account when one provider settles cards and TWINT together.',
      'de-CH': 'Das Verrechnungskonto, auf dem eine TWINT-Zahlung liegt, bis sie ausbezahlt ist: 1046 TWINT-Verrechnung (Standard, ein Vorschlag, beim ersten Gebrauch angelegt). Rechnet ein Anbieter Karte und TWINT zusammen ab, wählst du hier das Kartenkonto.',
    },
  },
  {
    key: 'vouchers.liability_account',
    schema: { type: 'string', maxLength: 6 },
    default: '2030',
    owningCapability: 'manage_settings',
    dialCapability: 'post',
    moneyPath: true,
    area: { id: 'R05', label: { en: 'Vouchers', 'de-CH': 'Gutscheine' } },
    label: { en: 'Account for sold vouchers', 'de-CH': 'Konto für verkaufte Gutscheine' },
    description: {
      en: 'The liability a sold value voucher stands on until it is redeemed: 2030 Anzahlungen von Dritten (default, Kontenrahmen KMU), created when first used.',
      'de-CH': 'Die Schuld, auf der ein verkaufter Wertgutschein steht, bis er eingelöst wird: 2030 Anzahlungen von Dritten (Standard, Kontenrahmen KMU), beim ersten Gebrauch angelegt.',
    },
  },
];
