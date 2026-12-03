/**
 * F11 of the AEO audit (28.11.2026, action A6): THE CATALOG SYNONYMS. `get_api_catalog { query: "QR-Rechnung" }`
 * found 3 weak verbs while "QR bill" found 19, because the verbs are named and summarised in English and a Swiss
 * user types the word of their trade: Kontoauszug, Lieferantenrechnung, Mahnung, relevé bancaire. This table
 * widens such a word (or phrase) to the English words the verbs carry, through the ONE matcher's query
 * synonyms (`SynonymTable` in `./matcher.ts`): the typed word still counts, so nothing it found before is lost.
 *
 * D172: a per-call choice, `get_api_catalog { synonyms: on | off }`, `on` by default, like the verb's `match` and
 * `typos`. Not a workspace setting: the verb is pre-workspace (the software contract) and the conformance guard
 * refuses an optional tenant on it (`test/api/conformance.test.mjs`), so there is no workspace to read one from.
 *
 * WHAT A ROW IS. `terms`: the words a person types, de-CH, fr-CH and it-CH, folded by the matcher (so "Kontoauszüge"
 * and "Kontoauszuege" are one key; a hyphen splits words, so "QR-Rechnung" is the phrase "qr rechnung"). `means`:
 * the alternatives, each a phrase whose every word must hit a verb (`vendor bill` keeps the plain "bill" of
 * `billing_*` out). A term must never be an English word a verb uses (`client`, `journal`, `stock`): a key
 * replaces nothing but adds alternatives to English queries too, and `test/search/catalog-synonyms.test.mjs`
 * holds that English queries rank exactly as without the table.
 *
 * PURE AND BROWSER-SAFE, like the matcher it feeds.
 */

import { STOP_WORDS, wordsOf, type SynonymTable } from './matcher.js';

export interface CatalogSynonymRow {
  readonly terms: readonly string[];
  readonly means: readonly string[];
}

const INVOICE = ['invoice'];
const VENDOR_BILL = ['vendor bill'];
const BANK_STATEMENT = ['bank statement', 'camt'];
const CREDIT_NOTE = ['credit note', 'vendor credit'];
const PAYMENT_ORDER = ['payment batch', 'pain001'];
const ENTRY = ['journal entry', 'post entry', 'reverse entry'];

/** The default table. Append a row next to its siblings; a term appears once in the whole table. */
export const CATALOG_SYNONYMS: readonly CatalogSynonymRow[] = [
  // Invoices and bills
  { terms: ['QR-Rechnung', 'QR-Rechnungen', 'QR-Einzahlungsschein', 'facture QR', 'QR-facture', 'fattura QR'], means: ['qr invoice', 'qr bill', 'qr payment', 'qr match'] },
  { terms: ['Rechnung', 'Rechnungen', 'facture', 'factures', 'fattura', 'fatture'], means: [...INVOICE, ...VENDOR_BILL] },
  { terms: ['Ausgangsrechnung', 'Ausgangsrechnungen', 'Debitorenrechnung', 'Kundenrechnung', 'facture client'], means: INVOICE },
  { terms: ['Lieferantenrechnung', 'Lieferantenrechnungen', 'Eingangsrechnung', 'Eingangsrechnungen', 'Kreditorenrechnung', 'facture fournisseur'], means: VENDOR_BILL },
  { terms: ['E-Rechnung', 'eRechnung', 'facture électronique'], means: ['ebill'] },
  { terms: ['Gutschrift', 'Gutschriften', 'note de crédit', 'avoir', 'nota di credito'], means: CREDIT_NOTE },
  { terms: ['Offerte', 'Offerten', 'Angebot', 'Angebote', 'devis', 'offre', 'preventivo', 'offerta'], means: ['quote'] },
  { terms: ['Mahnung', 'Mahnungen', 'Mahnlauf', 'Mahnwesen', 'Zahlungserinnerung', 'rappel', 'rappels', 'sommation', 'sollecito'], means: ['dunning'] },
  // Payments and the bank
  { terms: ['Zahlungsauftrag', 'Zahlungsaufträge', 'Zahlungslauf', 'ordre de paiement', 'ordine di pagamento'], means: PAYMENT_ORDER },
  { terms: ['Zahlung', 'Zahlungen', 'Zahlungseingang', 'paiement', 'paiements', 'pagamento'], means: ['payment'] },
  { terms: ['Kontoauszug', 'Kontoauszüge', 'Bankauszug', 'Bankauszüge', 'relevé bancaire', 'relevé de compte', 'extrait de compte', 'estratto conto'], means: BANK_STATEMENT },
  { terms: ['relevé'], means: ['statement'] },
  { terms: ['bancaire', 'bancaires'], means: ['bank'] },
  { terms: ['Bankkonto', 'compte bancaire'], means: ['bank account'] },
  { terms: ['Wechselkurs', 'Wechselkurse', 'taux de change', 'tasso di cambio'], means: ['exchange rate'] },
  { terms: ['Abgleich'], means: ['match', 'reconciliation'] },
  // The books
  { terms: ['Buchung', 'Buchungen', 'Buchungssatz', 'écriture', 'écriture comptable', 'registrazione'], means: ENTRY },
  { terms: ['Beleg', 'Belege', 'justificatif', 'pièce justificative', 'giustificativo'], means: ['receipt', 'voucher'] },
  { terms: ['Kontenplan', 'Kontorahmen', 'plan comptable', 'piano dei conti'], means: ['account'] },
  { terms: ['Hauptbuch', 'grand livre'], means: ['general ledger'] },
  { terms: ['Bilanz', 'bilan', 'bilancio'], means: ['balance sheet'] },
  { terms: ['Erfolgsrechnung', 'compte de résultat', 'conto economico'], means: ['income statement'] },
  { terms: ['Jahresabschluss', 'clôture annuelle'], means: ['close year', 'year end'] },
  { terms: ['Monatsabschluss', 'clôture mensuelle'], means: ['close month', 'month end'] },
  { terms: ['Abschreibung', 'Abschreibungen', 'amortissement', 'ammortamento'], means: ['depreciation'] },
  { terms: ['Anlage', 'Anlagen', 'Anlagevermögen', 'immobilisation', 'immobilisations'], means: ['asset'] },
  // VAT
  { terms: ['MWST', 'Mehrwertsteuer', 'TVA', 'IVA'], means: ['vat'] },
  { terms: ['MWST-Abrechnung', 'MWST-Abrechnungen', 'Mehrwertsteuerabrechnung', 'décompte TVA', 'rendiconto IVA'], means: ['vat return', 'vat settlement'] },
  { terms: ['Abrechnung', 'décompte'], means: ['settlement', 'return'] },
  // Contacts
  { terms: ['Kreditor', 'Kreditoren', 'Lieferant', 'Lieferanten', 'fournisseur', 'fournisseurs', 'créancier', 'fornitore'], means: ['vendor', 'supplier', 'creditor'] },
  { terms: ['Debitor', 'Debitoren', 'Kunde', 'Kunden', 'débiteur', 'débiteurs', 'cliente'], means: ['customer', 'receivable', 'open items'] },
  { terms: ['Mitarbeiter', 'Mitarbeitende', 'collaborateur', 'employé', 'dipendente'], means: ['employee'] },
  // Stock and orders
  { terms: ['Lager', 'Lagerbestand', 'Warenlager', 'inventaire', 'magazzino'], means: ['inventory', 'stock'] },
  { terms: ['Inventur'], means: ['stocktake'] },
  { terms: ['Artikel', 'articolo'], means: ['item'] },
  { terms: ['Preisliste', 'liste de prix', 'listino'], means: ['price list'] },
  { terms: ['Lieferschein', 'bon de livraison'], means: ['delivery note'] },
  { terms: ['Bestellung', 'Bestellungen', 'commande fournisseur'], means: ['purchase order', 'po'] },
  { terms: ['Auftrag', 'Aufträge', 'Kundenauftrag', 'commande', 'commande client'], means: ['sales order'] },
  { terms: ['Kasse', 'caisse', 'cassa'], means: ['cash'] },
  { terms: ['Kassenbuch', 'livre de caisse'], means: ['cash book'] },
  // People and time
  { terms: ['Zeiterfassung', 'Arbeitszeit', 'Stundenerfassung', 'saisie du temps'], means: ['time'] },
  { terms: ['Lohn', 'Löhne', 'Lohnabrechnung', 'Lohnlauf', 'salaire', 'salaires', 'fiche de salaire', 'stipendio'], means: ['payroll'] },
  { terms: ['Spesen', 'frais', 'note de frais', 'spese'], means: ['expense'] },
  { terms: ['Projekt', 'Projekte', 'projet', 'progetto'], means: ['project'] },
];

/** The folded key of a term or an alternative: its words, stop words kept, joined by one space. */
export function synonymKey(text: string): string {
  return wordsOf(text).join(' ');
}

/** The table as the matcher reads it. Throws on a term listed twice (two rows would silently fight over it). */
export function synonymTable(rows: readonly CatalogSynonymRow[] = CATALOG_SYNONYMS): SynonymTable {
  const table = new Map<string, (readonly string[])[]>();
  for (const row of rows) {
    const means = row.means.map((m) => wordsOf(m).filter((w) => !STOP_WORDS.has(w)));
    for (const term of row.terms) {
      const key = synonymKey(term);
      if (key === '') continue;
      if (table.has(key)) throw new Error(`catalogSynonyms: the term '${term}' is listed twice (key '${key}')`);
      table.set(key, means);
    }
  }
  return table;
}

/** The default table, built once (the rows are fixed for the life of the process). */
export const DEFAULT_CATALOG_SYNONYMS: SynonymTable = synonymTable();
