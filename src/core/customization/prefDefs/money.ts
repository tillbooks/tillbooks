/**
 * D216 (owner, 20.11.2026), the MONEY area: how a signed amount reads in the Studio's lists for one person.
 *
 * The owner's picks are the defaults; every other option he saw stays a value (D172). `person` scope: a Treuhänder
 * who switches mandates keeps the look he chose. The engine reads none of it: amounts on the wire stay signed
 * Rappen with their currency, whatever a person's list shows.
 */

import type { PrefArea, PrefDef } from './types.js';

const MONEY: PrefArea = { id: 'money', label: { en: 'Amounts', 'de-CH': 'Beträge' } };

export const MONEY_PREFS: readonly PrefDef[] = [
  {
    // D216 point 15 (W4): the plus before money in. `green` (D208): a small plus in the success ink. `ink`: the plus
    // in the ink of the figure. Whether a plus shows at all stays `appearance.amount_sign`.
    key: 'money.incoming_plus',
    schema: { type: 'enum', values: ['green', 'ink'] },
    default: 'green',
    scope: 'person',
    area: MONEY,
    label: { en: 'Plus on money in', 'de-CH': 'Plus bei Geld, das reinkommt' },
    description: {
      en: 'The plus before money that came in: green, or in the ink of the figure.',
      'de-CH': 'Das Plus vor Geld, das reingekommen ist: grün, oder in der Farbe der Zahl.',
    },
    valueLabels: {
      green: { en: 'Green', 'de-CH': 'Grün' },
      ink: { en: 'Like the figure', 'de-CH': 'Wie die Zahl' },
    },
  },
  {
    // D216 point 7 (Z8, version B): the currency code on every row at a fixed place before the amount, or only in
    // the column head and on a foreign-currency row.
    key: 'money.currency_code',
    schema: { type: 'enum', values: ['every_row', 'head_or_foreign'] },
    default: 'every_row',
    scope: 'person',
    area: MONEY,
    label: { en: 'Currency in lists', 'de-CH': 'Währung in Listen' },
    description: {
      en: 'The currency code on every row at a fixed place, or once in the column head and only on a foreign currency.',
      'de-CH': 'Der Währungscode auf jeder Zeile an fester Stelle, oder einmal im Spaltenkopf und nur bei einer Fremdwährung.',
    },
    valueLabels: {
      every_row: { en: 'On every row', 'de-CH': 'Auf jeder Zeile' },
      head_or_foreign: { en: 'In the head, foreign on the row', 'de-CH': 'Im Kopf, Fremdwährung in der Zeile' },
    },
  },
];
