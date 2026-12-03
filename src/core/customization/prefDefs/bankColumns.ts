/**
 * D213 (R19 of the MCP-first audit): the widths a person dragged the bank table's columns to (D177 point 7).
 * They lived in the browser's `localStorage` (`till.studio.bank.columns.v2:<actor>`), so they did not follow
 * the person to another device and an agent could not arrange them. A column the person never touched has
 * no entry and keeps its default; the Studio clamps every stored width to the column's bounds on read.
 *
 * Its own file beside `bank.ts`, in the same Bank area, so the D212 work on the bank layout prefs and this
 * one never edit one list.
 */

import type { PrefArea, PrefDef } from './types.js';

const BANK: PrefArea = { id: 'bank', label: { en: 'Bank inbox', 'de-CH': 'Bank' } };

export const BANK_COLUMN_PREFS: readonly PrefDef[] = [
  {
    key: 'bank.column_widths',
    schema: { type: 'json', root: 'object', maxBytes: 256 },
    default: {},
    scope: 'person',
    area: BANK,
    label: { en: 'Column widths in the bank table', 'de-CH': 'Spaltenbreiten der Banktabelle' },
    description: {
      en: 'The widths you dragged the date, counterparty, VAT and amount columns to. A double-click on a column edge resets it.',
      'de-CH': 'Die Breiten, auf die du Datum, Gegenpartei, MWST und Betrag gezogen hast. Ein Doppelklick auf den Spaltenrand setzt sie zurück.',
    },
  },
];
