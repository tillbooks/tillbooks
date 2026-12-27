/**
 * Konten (`/accounts`, audit points accounts-1 and accounts-2), the look of one person: what a click on an account
 * opens, where archived accounts stand and whether accounts without any amount are folded away. View state only: the
 * figures are the engine's reads either way, and no value hides an amount a sum on the page holds. The defaults are the
 * owner's picks of 22.12.2026 (D314).
 */

import type { PrefArea, PrefDef } from './types.js';

const ACCOUNTS: PrefArea = { id: 'accounts', label: { en: 'Accounts', 'de-CH': 'Konten' } };

export const ACCOUNTS_PREFS: readonly PrefDef[] = [
  {
    key: 'accounts.row_click',
    schema: { type: 'enum', values: ['entries', 'edit'] },
    default: 'entries',
    scope: 'person',
    area: ACCOUNTS,
    label: { en: 'Click on an account opens', 'de-CH': 'Klick auf ein Konto öffnet' },
    description: {
      en: 'Entries (default): the last entries below the row; the pencil opens the settings. Edit: the settings of the account; a figure or the arrow opens its entries.',
      'de-CH': 'Buchungen (Standard): die letzten Buchungen unter der Zeile; der Stift öffnet die Angaben. Bearbeiten: die Angaben zum Konto; ein Betrag oder der Pfeil öffnet die Buchungen.',
    },
    valueLabels: {
      entries: { en: 'Entries', 'de-CH': 'Buchungen' },
      edit: { en: 'Edit', 'de-CH': 'Bearbeiten' },
    },
  },
  {
    key: 'accounts.archived',
    schema: { type: 'enum', values: ['filter', 'line'] },
    default: 'filter',
    scope: 'person',
    area: ACCOUNTS,
    label: { en: 'Archived accounts', 'de-CH': 'Archivierte Konten' },
    description: {
      en: 'Only by filter (default): the Status filter shows them. One that still carries an amount this year stays in the list, marked as archived. One line: each group folds its archived accounts behind one line.',
      'de-CH': 'Nur im Filter (Standard): Der Filter «Status» zeigt sie. Eines, das dieses Jahr noch einen Betrag trägt, bleibt in der Liste und ist als archiviert bezeichnet. Eine Zeile: Jede Gruppe faltet ihre archivierten Konten hinter einer Zeile.',
    },
    valueLabels: {
      filter: { en: 'Only by filter', 'de-CH': 'Nur im Filter' },
      line: { en: 'One line', 'de-CH': 'Eine Zeile' },
    },
  },
  {
    key: 'accounts.empty',
    schema: { type: 'enum', values: ['folded', 'shown'] },
    default: 'folded',
    scope: 'person',
    area: ACCOUNTS,
    label: { en: 'Accounts without any amount', 'de-CH': 'Konten ohne Betrag' },
    description: {
      en: 'Folded (default): accounts whose opening, debit, credit and balance are all zero stand behind one line per group; a search or a filter always finds them. Shown: the whole chart of accounts.',
      'de-CH': 'Gefaltet (Standard): Konten, bei denen Anfang, Soll, Haben und Saldo null sind, stehen je Gruppe hinter einer Zeile; Suche und Filter finden sie immer. Gezeigt: der ganze Kontenplan.',
    },
    valueLabels: {
      folded: { en: 'Folded', 'de-CH': 'Gefaltet' },
      shown: { en: 'Shown', 'de-CH': 'Gezeigt' },
    },
  },
];
