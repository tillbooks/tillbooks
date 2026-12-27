/** The words of the sheet in the four document languages, and the headings of the payment part. */
import { isItemUnit, type ItemUnit } from '../itemEnums.js';
import type { SheetKind, SheetLocale } from './model.js';

export interface SheetWords {
  kind: Readonly<Record<SheetKind, string>>;
  draft: string;
  cancelled: string;
  date: string;
  due: string;
  validUntil: string;
  supply: string;
  reference: string;
  toInvoice: string;
  /** The day a word was changed after the issue. */
  amended: string;
  position: string;
  description: string;
  itemNumber: string;
  vat: string;
  quantity: string;
  price: string;
  amount: string;
  carry: string;
  subtotal: string;
  net: string;
  on: string;
  total: string;
  options: string;
  /** Options that would cost VAT: their amounts stand without it. */
  optionsNet: string;
  option: string;
  priceOpen: string;
  /** D04.3a: the column or the row of a line's discount, and the word before a reduced price that is rounded. */
  discount: string;
  about: string;
  /** The reason of a line without tax, in our own words: Art. 23, Art. 7 and 8, Art. 21 MWSTG, and no code at all. */
  export: string;
  abroad: string;
  exempt: string;
  none: string;
  /** A code of the company's own without tax and without a name. */
  zero: string;
  page: (n: number, of: number) => string;
  /** The heads of the sources an invoice was made from. */
  source: Readonly<Record<string, string>>;
  /** The units TILL ships: one of it, several of it. A unit a company named itself prints as it is written. */
  unit: Readonly<Record<ItemUnit, readonly [string, string]>>;
  noPaymentPart: string;
  noPaymentReason: Readonly<Record<string, string>>;
}

/** Written the same in the four languages. */
const METRIC = { kg: ['kg', 'kg'], g: ['g', 'g'], l: ['l', 'l'], m: ['m', 'm'], m2: ['m²', 'm²'], m3: ['m³', 'm³'] } as const;

/** The word beside a quantity: «2 Stk», «1 Tag», «3 Tage». French counts everything below two as one. */
export function unitWord(unit: string | null, quantityMilli: number, locale: SheetLocale): string {
  const code = (unit ?? '').trim();
  if (!isItemUnit(code)) return code;
  const one = locale === 'fr-CH' ? Math.abs(quantityMilli) < 2000 : Math.abs(quantityMilli) === 1000;
  return sheetWords(locale).unit[code][one ? 0 : 1];
}

const DE: SheetWords = {
  kind: { invoice: 'Rechnung', credit_note: 'Gutschrift', quote: 'Offerte', order: 'Auftragsbestätigung' },
  draft: 'Entwurf',
  cancelled: 'Storniert',
  date: 'Datum',
  due: 'Fällig',
  validUntil: 'Gültig bis',
  supply: 'Leistung',
  reference: 'Ihre Referenz',
  toInvoice: 'Zu Rechnung',
  amended: 'Geändert am',
  position: 'Pos',
  description: 'Beschreibung',
  itemNumber: 'Artikelnummer',
  vat: 'MWST',
  quantity: 'Menge',
  price: 'Preis',
  amount: 'Betrag',
  carry: 'Übertrag',
  subtotal: 'Zwischensumme',
  net: 'Netto',
  on: 'auf',
  total: 'Total',
  options: 'Optionen',
  optionsNet: 'Optionen netto',
  option: 'Option',
  priceOpen: 'offen',
  discount: 'Rabatt',
  about: 'ca.',
  export: 'Steuerbefreit (Art. 23 MWSTG)',
  abroad: 'Leistung im Ausland (Art. 7 und 8 MWSTG)',
  none: 'Ohne MWST',
  zero: 'MWST 0 %',
  exempt: 'Von der Steuer ausgenommen (Art. 21 MWSTG)',
  page: (n, of) => `Seite ${n} von ${of}`,
  source: { order: 'Auftrag', delivery_note: 'Lieferschein', quote: 'Offerte', time: 'Stunden', expense: 'Spesen', series_period: 'Vertrag' },
  unit: { ...METRIC, piece: ['Stk', 'Stk'], hour: ['Std', 'Std'], day: ['Tag', 'Tage'], flat: ['pauschal', 'pauschal'] },
  noPaymentPart: 'Kein Zahlteil',
  noPaymentReason: {
    needs_qr_iban: 'IBAN fehlt',
    needs_creditor_address: 'Firmenadresse unvollständig',
    needs_customer: 'Kunde fehlt',
    needs_customer_address: 'Kundenadresse unvollständig',
    qr_iban_chf_only: 'eine QR-IBAN gilt nur für CHF',
    unsupported_currency: 'die QR-Rechnung gibt es nur in CHF und EUR',
    zero_total: 'nichts zu bezahlen',
    swiss_qr_payload_too_long: 'zu viele Angaben für den QR-Code',
    illegal_character: 'ein Zeichen im Namen oder in der Adresse ist im QR-Code nicht erlaubt',
    too_long: 'der Name oder die Adresse ist zu lang für den QR-Code',
    other: 'Angaben für den QR-Code fehlen oder passen nicht',
  },
};

const FR: SheetWords = {
  kind: { invoice: 'Facture', credit_note: 'Note de crédit', quote: 'Offre', order: 'Confirmation de commande' },
  draft: 'Projet',
  cancelled: 'Annulée',
  date: 'Date',
  due: 'Échéance',
  validUntil: "Valable jusqu'au",
  supply: 'Prestation',
  reference: 'Votre référence',
  toInvoice: 'Concerne la facture',
  amended: 'Modifié le',
  position: 'Pos',
  description: 'Description',
  itemNumber: "Numéro d'article",
  vat: 'TVA',
  quantity: 'Quantité',
  price: 'Prix',
  amount: 'Montant',
  carry: 'Report',
  subtotal: 'Sous-total',
  net: 'Net',
  on: 'sur',
  total: 'Total',
  options: 'Options',
  optionsNet: 'Options nettes',
  option: 'Option',
  priceOpen: 'ouvert',
  discount: 'Rabais',
  about: 'env.',
  export: 'Exonéré (art. 23 LTVA)',
  abroad: "Prestation à l'étranger (art. 7 et 8 LTVA)",
  none: 'Sans TVA',
  zero: 'TVA 0 %',
  exempt: 'Exclu du champ de la TVA (art. 21 LTVA)',
  page: (n, of) => `Page ${n} sur ${of}`,
  source: { order: 'Commande', delivery_note: 'Bulletin de livraison', quote: 'Offre', time: 'Heures', expense: 'Frais', series_period: 'Contrat' },
  unit: { ...METRIC, piece: ['pce', 'pces'], hour: ['h', 'h'], day: ['jour', 'jours'], flat: ['forfait', 'forfait'] },
  noPaymentPart: 'Pas de section paiement',
  noPaymentReason: {
    needs_qr_iban: 'IBAN manquant',
    needs_creditor_address: "adresse de l'entreprise incomplète",
    needs_customer: 'client manquant',
    needs_customer_address: 'adresse du client incomplète',
    qr_iban_chf_only: 'un QR-IBAN ne vaut que pour le CHF',
    unsupported_currency: "la QR-facture n'existe qu'en CHF et en EUR",
    zero_total: 'rien à payer',
    swiss_qr_payload_too_long: 'trop de données pour le code QR',
    illegal_character: "un caractère du nom ou de l'adresse n'est pas admis dans le code QR",
    too_long: "le nom ou l'adresse est trop long pour le code QR",
    other: 'données manquantes ou non admises pour le code QR',
  },
};

const IT: SheetWords = {
  kind: { invoice: 'Fattura', credit_note: 'Nota di credito', quote: 'Offerta', order: "Conferma d'ordine" },
  draft: 'Bozza',
  cancelled: 'Annullata',
  date: 'Data',
  due: 'Scadenza',
  validUntil: 'Valida fino al',
  supply: 'Prestazione',
  reference: 'Vostro riferimento',
  toInvoice: 'Relativa alla fattura',
  amended: 'Modificato il',
  position: 'Pos',
  description: 'Descrizione',
  itemNumber: 'Numero articolo',
  vat: 'IVA',
  quantity: 'Quantità',
  price: 'Prezzo',
  amount: 'Importo',
  carry: 'Riporto',
  subtotal: 'Subtotale',
  net: 'Netto',
  on: 'su',
  total: 'Totale',
  options: 'Opzioni',
  optionsNet: 'Opzioni nette',
  option: 'Opzione',
  priceOpen: 'aperto',
  discount: 'Sconto',
  about: 'ca.',
  export: 'Esente (art. 23 LIVA)',
  abroad: "Prestazione all'estero (art. 7 e 8 LIVA)",
  none: 'Senza IVA',
  zero: 'IVA 0 %',
  exempt: "Esclusa dall'imposta (art. 21 LIVA)",
  page: (n, of) => `Pagina ${n} di ${of}`,
  source: { order: 'Ordine', delivery_note: 'Bollettino di consegna', quote: 'Offerta', time: 'Ore', expense: 'Spese', series_period: 'Contratto' },
  unit: { ...METRIC, piece: ['pz', 'pz'], hour: ['h', 'h'], day: ['giorno', 'giorni'], flat: ['forfait', 'forfait'] },
  noPaymentPart: 'Nessuna sezione pagamento',
  noPaymentReason: {
    needs_qr_iban: 'IBAN mancante',
    needs_creditor_address: "indirizzo dell'azienda incompleto",
    needs_customer: 'cliente mancante',
    needs_customer_address: 'indirizzo del cliente incompleto',
    qr_iban_chf_only: 'un QR-IBAN vale solo per il CHF',
    unsupported_currency: 'la QR-fattura esiste solo in CHF e in EUR',
    zero_total: 'niente da pagare',
    swiss_qr_payload_too_long: 'troppi dati per il codice QR',
    illegal_character: "un carattere del nome o dell'indirizzo non è ammesso nel codice QR",
    too_long: "il nome o l'indirizzo è troppo lungo per il codice QR",
    other: 'dati mancanti o non ammessi per il codice QR',
  },
};

const EN: SheetWords = {
  kind: { invoice: 'Invoice', credit_note: 'Credit note', quote: 'Quote', order: 'Order confirmation' },
  draft: 'Draft',
  cancelled: 'Cancelled',
  date: 'Date',
  due: 'Due',
  validUntil: 'Valid until',
  supply: 'Supply',
  reference: 'Your reference',
  toInvoice: 'For invoice',
  amended: 'Amended on',
  position: 'No.',
  description: 'Description',
  itemNumber: 'Item number',
  vat: 'VAT',
  quantity: 'Quantity',
  price: 'Price',
  amount: 'Amount',
  carry: 'Carried forward',
  subtotal: 'Subtotal',
  net: 'Net',
  on: 'on',
  total: 'Total',
  options: 'Options',
  optionsNet: 'Options, net',
  option: 'Option',
  priceOpen: 'open',
  discount: 'Discount',
  about: 'approx.',
  export: 'Zero-rated (Art. 23 Swiss VAT Act)',
  abroad: 'Supplied abroad (Art. 7 and 8 Swiss VAT Act)',
  none: 'Without VAT',
  zero: 'VAT 0 %',
  exempt: 'Exempt (Art. 21 Swiss VAT Act)',
  page: (n, of) => `Page ${n} of ${of}`,
  source: { order: 'Order', delivery_note: 'Delivery note', quote: 'Quote', time: 'Hours', expense: 'Expenses', series_period: 'Contract' },
  unit: { ...METRIC, piece: ['pc', 'pcs'], hour: ['h', 'h'], day: ['day', 'days'], flat: ['flat rate', 'flat rate'] },
  noPaymentPart: 'No payment part',
  noPaymentReason: {
    needs_qr_iban: 'IBAN missing',
    needs_creditor_address: 'company address incomplete',
    needs_customer: 'customer missing',
    needs_customer_address: 'customer address incomplete',
    qr_iban_chf_only: 'a QR-IBAN carries CHF only',
    unsupported_currency: 'the QR-bill exists in CHF and EUR only',
    zero_total: 'nothing to pay',
    swiss_qr_payload_too_long: 'too much data for the QR code',
    illegal_character: 'a character in the name or address is not allowed in the QR code',
    too_long: 'the name or address is too long for the QR code',
    other: 'data for the QR code missing or not allowed',
  },
};

const WORDS: Readonly<Record<SheetLocale, SheetWords>> = { 'de-CH': DE, 'fr-CH': FR, 'it-CH': IT, en: EN };

export function sheetWords(locale: SheetLocale): SheetWords {
  return WORDS[locale];
}

export interface SlipWords {
  paymentPart: string;
  receipt: string;
  account: string;
  reference: string;
  additional: string;
  payableBy: string;
  payableByBlank: string;
  currency: string;
  amount: string;
  acceptance: string;
  separate: string;
}

/**
 * The headings of the payment part, SIX Implementation Guidelines QR-bill v2.4, annex C, table 23, as this repository read
 * them on 13.12.2026 (`web/src/data/qr-slip-headings.ts`; a test holds the two tables equal):
 * https://www.six-group.com/dam/download/banking-services/standardization/qr-bill/ig-qr-bill-v2.4-en.pdf
 */
const SLIP: Readonly<Record<SheetLocale, SlipWords>> = {
  'de-CH': {
    paymentPart: 'Zahlteil', receipt: 'Empfangsschein', account: 'Konto / Zahlbar an', reference: 'Referenz', additional: 'Zusätzliche Informationen',
    payableBy: 'Zahlbar durch', payableByBlank: 'Zahlbar durch (Name/Adresse)', currency: 'Währung', amount: 'Betrag', acceptance: 'Annahmestelle', separate: 'Vor der Einzahlung abzutrennen',
  },
  'fr-CH': {
    paymentPart: 'Section paiement', receipt: 'Récépissé', account: 'Compte / Payable à', reference: 'Référence', additional: 'Informations supplémentaires',
    payableBy: 'Payable par', payableByBlank: 'Payable par (nom/adresse)', currency: 'Monnaie', amount: 'Montant', acceptance: 'Point de dépôt', separate: 'A détacher avant le versement',
  },
  'it-CH': {
    paymentPart: 'Sezione pagamento', receipt: 'Ricevuta', account: 'Conto / Pagabile a', reference: 'Riferimento', additional: 'Informazioni supplementari',
    payableBy: 'Pagabile da', payableByBlank: 'Pagabile da (nome/indirizzo)', currency: 'Valuta', amount: 'Importo', acceptance: 'Punto di accettazione', separate: 'Da staccare prima del versamento',
  },
  en: {
    paymentPart: 'Payment part', receipt: 'Receipt', account: 'Account / Payable to', reference: 'Reference', additional: 'Additional information',
    payableBy: 'Payable by', payableByBlank: 'Payable by (name/address)', currency: 'Currency', amount: 'Amount', acceptance: 'Acceptance point', separate: 'Separate before paying in',
  },
};

export function slipWords(locale: SheetLocale): SlipWords {
  return SLIP[locale];
}

/** Rappen as `1'234.50`, the sign kept. */
export function money(minor: number): string {
  const abs = Math.abs(minor);
  const whole = String(Math.floor(abs / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, "'");
  return `${minor < 0 ? '-' : ''}${whole}.${String(abs % 100).padStart(2, '0')}`;
}

/** Thousandths as `1'234.5`, without trailing zeros. */
export function quantity(milli: number): string {
  const abs = Math.abs(milli);
  const whole = String(Math.floor(abs / 1000)).replace(/\B(?=(\d{3})+(?!\d))/g, "'");
  const frac = String(abs % 1000).padStart(3, '0').replace(/(?<!0)0+$/, '');
  return `${milli < 0 ? '-' : ''}${whole}${frac === '' ? '' : `.${frac}`}`;
}

/** Basis points as `8.1 %`. */
export function percent(bp: number): string {
  return `${String(bp / 100)} %`;
}
