/**
 * Owner 02.12.2026: the HEADER SIGNATURES that route a generic CSV or XLSX to one of the three
 * sub-ledger and payroll master classes (`inventory`, `fixed_assets`, `payroll_master`), and since D286
 * the two open-item lists (`open_items_ar`, `open_items_ap`).
 *
 * WHY A SIGNATURE AND NOT THE BROAD LIST. A generic tabular file is tagged with every class the
 * generic adapter lists, and a step reads every file tagged with its class (`streamStepBatches`). Put
 * these classes on the broad list and a contacts CSV would feed the stock step, where every row is
 * refused and the whole atomic batch with it. So they stay OFF the broad list, and a generic file
 * reaches one of them only when its header line carries the class's shape, in which case discovery
 * narrows the file to that one class (the F-09 vendor-signature narrowing, generalised).
 *
 * A signature is a list of SLOTS; it matches when every slot has at least one of its tokens among the
 * file's headers. Tokens compare normalised (`normalizeToken`), the way `suggestMap` compares them, so
 * "Artikelnummer;Menge;Einstandspreis" and " artikelnummer , MENGE , einstandspreis " read the same.
 * The first matching class wins, in the order below (the most specific shape first).
 */

import { normalizeToken } from './locale/registry.js';

interface ClassSignature {
  readonly dataClass: 'inventory' | 'fixed_assets' | 'payroll_master' | 'open_items_ar' | 'open_items_ap';
  readonly slots: readonly (readonly string[])[];
}

const SIGNATURES: readonly ClassSignature[] = [
  {
    // An asset register: a cost column and an accumulated-depreciation column (H09's header words).
    dataClass: 'fixed_assets',
    slots: [
      ['anschaffungswert', 'anschaffungskosten', 'acquisitioncost', 'cost', 'costrappen'],
      ['kumulierteabschreibung', 'kumulierteabschreibungen', 'accumulateddepreciation', 'accumulated', 'accumulateddeprrappen', 'abschreibungenkumuliert'],
    ],
  },
  {
    // A stock list: an item, a quantity, and a unit cost or a value.
    dataClass: 'inventory',
    slots: [
      ['sku', 'artikelnummer', 'artikelnr', 'artnr', 'itemnumber', 'item', 'artikel'],
      ['quantity', 'qty', 'menge', 'bestand', 'lagerbestand', 'anzahl'],
      ['unitcost', 'unitcostminor', 'einstandspreis', 'stückkosten', 'stückpreis', 'value', 'valueminor', 'wert', 'lagerwert', 'bestandeswert', 'inventarwert'],
    ],
  },
  {
    // D268: a serial list. One row is one unit, so the file may carry no quantity column at all.
    dataClass: 'inventory',
    slots: [
      ['sku', 'artikelnummer', 'artikelnr', 'artnr', 'itemnumber', 'item', 'artikel'],
      ['serial', 'serialnumber', 'seriennummer', 'seriennr', 'serienr'],
      ['unitcost', 'unitcostminor', 'einstandspreis', 'stückkosten', 'stückpreis', 'value', 'valueminor', 'wert', 'lagerwert', 'bestandeswert', 'inventarwert'],
    ],
  },
  {
    // D286 (op-list): a supplier open-item list per Stichtag: a supplier, a document number and an open amount.
    dataClass: 'open_items_ap',
    slots: [
      ['kreditor', 'kreditorname', 'lieferant', 'lieferantenname', 'vendor', 'supplier', 'fournisseur', 'fornitore'],
      ['rechnungsnummer', 'rechnungsnr', 'belegnummer', 'belegnr', 'referenz', 'lieferantenreferenz', 'vendorreference', 'billnumber', 'invoicenumber', 'number'],
      ['offen', 'offenchf', 'offenerbetrag', 'offenerbetragchf', 'restbetrag', 'saldo', 'open', 'openamount', 'openminor', 'soldeouvert', 'saldoaperto'],
    ],
  },
  {
    // D286 (op-list): a customer open-item list per Stichtag: a customer, a document number and an open amount.
    dataClass: 'open_items_ar',
    slots: [
      ['debitor', 'debitorname', 'kunde', 'kundenname', 'customer', 'client', 'cliente'],
      ['rechnungsnummer', 'rechnungsnr', 'renr', 'belegnummer', 'belegnr', 'invoicenumber', 'documentnumber', 'number'],
      ['offen', 'offenchf', 'offenerbetrag', 'offenerbetragchf', 'restbetrag', 'saldo', 'open', 'openamount', 'openminor', 'soldeouvert', 'saldoaperto'],
    ],
  },
  {
    // A personnel list with AHV numbers.
    dataClass: 'payroll_master',
    slots: [['ahvnr', 'ahv', 'ahvnummer', 'ahvnumber', 'ahvn13', 'sozialversicherungsnummer', 'svnr', 'avs', 'navs']],
  },
  {
    // A personnel list without AHV numbers: a first name, a last name and a start date.
    dataClass: 'payroll_master',
    slots: [
      ['firstname', 'vorname', 'prénom', 'prenom'],
      ['lastname', 'nachname', 'familienname'],
      ['startson', 'eintritt', 'eintrittsdatum', 'anstellungsbeginn', 'startdate'],
    ],
  },
];

/** The class a generic file's header line belongs to, or null (the generic broad list, unchanged). */
export function detectClassFromHeaders(headers: readonly string[]): ClassSignature['dataClass'] | null {
  const present = new Set(headers.map((h) => normalizeToken(h)));
  for (const signature of SIGNATURES) {
    if (signature.slots.every((slot) => slot.some((token) => present.has(token)))) return signature.dataClass;
  }
  return null;
}
