/**
 * The MWST-Abrechnung screen's person preferences (`/mwst`, the owner's pick of 12.12.2026, frame
 * `docs/ux/mwst-abrechnung-frame.md` §6, §8.3 and §9). Display only: how a person sees the return, never what is
 * computed, exported or filed. Each default is his pick.
 */

import type { PrefArea, PrefDef } from './types.js';

const VAT: PrefArea = { id: 'vat', label: { en: 'VAT return', 'de-CH': 'MWST-Abrechnung' } };

export const VAT_PREFS: readonly PrefDef[] = [
  {
    key: 'vat.return_layout',
    schema: { type: 'enum', values: ['periods_left', 'status_first'] },
    default: 'periods_left',
    scope: 'person',
    area: VAT,
    label: { en: 'Periods', 'de-CH': 'Perioden' },
    description: {
      en: 'periods_left (default): the years and periods as a list on the left. status_first: one period button above the return.',
      'de-CH': 'periods_left (Standard): Jahre und Perioden als Liste links. status_first: ein Periodenknopf über der Abrechnung.',
    },
    valueLabels: {
      periods_left: { en: 'List on the left', 'de-CH': 'Liste links' },
      status_first: { en: 'Button on top', 'de-CH': 'Knopf oben' },
    },
  },
  {
    key: 'vat.return_form_rows',
    schema: { type: 'enum', values: ['with_value', 'all'] },
    default: 'with_value',
    scope: 'person',
    area: VAT,
    label: { en: 'Ziffern', 'de-CH': 'Ziffern' },
    description: {
      en: 'with_value (default): only the Ziffern with a figure, the rest one click away. all: every Ziffer of the form.',
      'de-CH': 'with_value (Standard): nur Ziffern mit Wert, die übrigen einen Klick entfernt. all: alle Ziffern des Formulars.',
    },
    valueLabels: {
      with_value: { en: 'With a value', 'de-CH': 'Mit Wert' },
      all: { en: 'All', 'de-CH': 'Alle' },
    },
  },
  {
    key: 'vat.return_form_look',
    schema: { type: 'enum', values: ['list', 'estv'] },
    // The owner chose the ESTV look (12.12.2026); the list stays selectable.
    default: 'estv',
    scope: 'person',
    area: VAT,
    label: { en: 'Form', 'de-CH': 'Formular' },
    description: {
      en: 'estv (default): laid out like the ESTV form, parts, boxes and subtotals. list: the Ziffern as a list.',
      'de-CH': 'estv (Standard): wie das ESTV-Formular, mit Teilen, Feldern und Zwischentotalen. list: die Ziffern als Liste.',
    },
    valueLabels: {
      list: { en: 'List', 'de-CH': 'Liste' },
      estv: { en: 'Like the ESTV form', 'de-CH': 'Wie das ESTV-Formular' },
    },
  },
  {
    key: 'vat.return_form_labels',
    schema: { type: 'enum', values: ['short', 'official'] },
    // Round 4 (D272): short words on the row, the official ESTV wording on hover; the official wording stays a choice.
    default: 'short',
    scope: 'person',
    area: VAT,
    label: { en: 'Wording', 'de-CH': 'Bezeichnung' },
    description: {
      en: 'short (default): a short name per Ziffer, the official ESTV wording on hover. official: the official wording on the row.',
      'de-CH': 'short (Standard): ein kurzer Name je Ziffer, die amtliche Bezeichnung beim Darüberfahren. official: die amtliche Bezeichnung in der Zeile.',
    },
    valueLabels: {
      short: { en: 'Short', 'de-CH': 'Kurz' },
      official: { en: 'Official', 'de-CH': 'Amtlich' },
    },
  },
  {
    key: 'vat.return_steps',
    schema: { type: 'enum', values: ['open', 'folded'] },
    default: 'open',
    scope: 'person',
    area: VAT,
    label: { en: 'Steps', 'de-CH': 'Schritte' },
    description: {
      en: 'open (default): the six steps shown. folded: one line with the next step.',
      'de-CH': 'open (Standard): die sechs Schritte offen. folded: eine Zeile mit dem nächsten Schritt.',
    },
    valueLabels: {
      open: { en: 'Open', 'de-CH': 'Offen' },
      folded: { en: 'Folded', 'de-CH': 'Eingeklappt' },
    },
  },
  {
    key: 'vat.return_receipt_open',
    schema: { type: 'enum', values: ['panel', 'overlay', 'inline'] },
    default: 'panel',
    scope: 'person',
    area: VAT,
    label: { en: 'Receipt', 'de-CH': 'Beleg' },
    description: {
      en: 'panel (default): a column on the right, the list stays. overlay: a large window over the page. inline: below the booking.',
      'de-CH': 'panel (Standard): eine Spalte rechts, die Liste bleibt. overlay: ein grosses Fenster über der Seite. inline: unter der Buchung.',
    },
    valueLabels: {
      panel: { en: 'Panel on the right', 'de-CH': 'Panel rechts' },
      overlay: { en: 'Overlay', 'de-CH': 'Überlagert' },
      inline: { en: 'Below the booking', 'de-CH': 'Unter der Buchung' },
    },
  },
];
