/**
 * D235 W0 (US-D03.13, US-D03.14, rows use-invoice-text and slip-content): the outward words of the order path in
 * the customer's language, de-CH, fr-CH, it-CH and en. The language is the one the customer's documents speak:
 * the template resolution of G05 (`resolveRenderTemplate`), which reads the contact's `lang` under the
 * per-contact language mode and the workspace's fixed language otherwise, so the invoice note and the
 * Lieferschein never speak another language than the invoice PDF beside them. Dates are `dd.mm.yyyy`.
 * No hard-coded German literal reaches a customer through the order path.
 */

import type { WorkspaceContext } from '../context.js';
import { resolveRenderTemplate } from '../customization/documentTemplates.js';

export type OrderLocale = 'de-CH' | 'fr-CH' | 'it-CH' | 'en';
const LOCALES: ReadonlySet<string> = new Set(['de-CH', 'fr-CH', 'it-CH', 'en']);

/**
 * D235 W2 (US-D03.30, US-D03.31): the workspace's default G05 template of a kind of the order path, resolved for
 * this contact (its footer lines, columns and language), or the built-in one when the kind has none. A
 * Lieferschein without a template of its own keeps speaking the invoice template's language (today's rule).
 */
export function defaultTemplateFor(
  ctx: WorkspaceContext,
  kind: 'invoice' | 'delivery_note' | 'order_confirmation' | 'proforma',
  contactId: string | null,
): { templateId: string | null; locale: string | null; footerLines: readonly string[]; lineItemColumns: readonly string[] } {
  const def = ctx.store.db
    .prepare('SELECT id FROM document_template WHERE workspace_id = ? AND document_kind = ? AND is_default = 1 AND archived = 0')
    .get(ctx.workspaceId, kind) as { id: string } | undefined;
  if (def === undefined) return { templateId: null, locale: null, footerLines: [], lineItemColumns: [] };
  const t = resolveRenderTemplate(ctx, { documentKind: kind, templateId: def.id, contactId });
  return { templateId: t.templateId, locale: t.locale, footerLines: t.footerLines, lineItemColumns: t.lineItemColumns };
}

/**
 * The language a document of this kind speaks to this contact: the workspace's default template of the kind
 * decides when there is one (G05: the contact's language under the per-contact mode, else the template's fixed
 * language); a Lieferschein or an Auftragsbestätigung without a template of its own follows the invoice
 * template; without any, the contact's own language (C00), else de-CH.
 */
export function customerLocale(
  ctx: WorkspaceContext,
  contactId: string | null,
  documentKind: 'invoice' | 'delivery_note' | 'order_confirmation' | 'proforma',
): OrderLocale {
  let locale: string | null = documentKind === 'invoice' ? null : defaultTemplateFor(ctx, documentKind, contactId).locale;
  if (locale === null) locale = defaultTemplateFor(ctx, 'invoice', contactId).locale;
  if (locale === null && contactId !== null) {
    const row = ctx.store.db.prepare('SELECT lang FROM contact WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, contactId) as
      | { lang: string | null }
      | undefined;
    locale = row?.lang ?? null;
  }
  return (locale !== null && LOCALES.has(locale) ? locale : 'de-CH') as OrderLocale;
}

/** An ISO day as `dd.mm.yyyy`. */
export function swissDate(isoDay: string): string {
  const [y, m, d] = isoDay.slice(0, 10).split('-');
  return `${d}.${m}.${y}`;
}

interface Words {
  order: string;
  note: string;
  notes: string;
  dated: string;
  and: string;
  slipTitle: string;
  sender: string;
  recipient: string;
  deliveryAddress: string;
  orderNumber: string;
  shipDate: string;
  itemNumber: string;
  item: string;
  quantity: string;
  /** D235 W1 (US-D03.21, ord-po): the customer's own order number. */
  customerReference: string;
  /** D235 W4 (US-D03.29, US-D03.31): the parcel and the net prices a Lieferschein may print. */
  carrier: string;
  tracking: string;
  packages: string;
  weight: string;
  unitPriceNet: string;
  lineNet: string;
  totalNet: string;
  /** US-D03.44: the lot, its last day and the serial number a slip line names. */
  lot: string;
  bestBefore: string;
  /**
   * US-J01.17: the word before the last day of a lot whose day is its use-by day. de, fr and it are the wording of the food
   * labelling ordinance (LIV, SR 817.022.16, Anhang 8 Ziff. 2.1, consolidation of 1 July 2025); the ordinance has no
   * English text, `use by` is the common English term.
   */
  useBy: string;
  serial: string;
  /** US-D03.50: the mark of a slip that is not issued yet. */
  draft: string;
}

const WORDS: Readonly<Record<OrderLocale, Words>> = {
  'de-CH': {
    order: 'Auftrag',
    note: 'Lieferschein',
    notes: 'Lieferscheine',
    dated: 'vom',
    and: 'und',
    slipTitle: 'Lieferschein',
    sender: 'Absender',
    recipient: 'Empfänger',
    deliveryAddress: 'Lieferadresse',
    orderNumber: 'Auftrag',
    shipDate: 'Lieferdatum',
    itemNumber: 'Artikelnummer',
    item: 'Artikel',
    quantity: 'Menge',
    customerReference: 'Ihre Bestellnummer',
    carrier: 'Versand',
    tracking: 'Sendungsnummer',
    packages: 'Pakete',
    weight: 'Gewicht',
    unitPriceNet: 'Preis netto',
    lineNet: 'Betrag netto',
    totalNet: 'Total netto',
    lot: 'Charge',
    bestBefore: 'haltbar bis',
    useBy: 'zu verbrauchen bis',
    serial: 'Seriennummer',
    draft: 'Entwurf',
  },
  'fr-CH': {
    order: 'Commande',
    note: 'bulletin de livraison',
    notes: 'bulletins de livraison',
    dated: 'du',
    and: 'et',
    slipTitle: 'Bulletin de livraison',
    sender: 'Expéditeur',
    recipient: 'Destinataire',
    deliveryAddress: 'Adresse de livraison',
    orderNumber: 'Commande',
    shipDate: 'Date de livraison',
    itemNumber: "Numéro d'article",
    item: 'Article',
    quantity: 'Quantité',
    customerReference: 'Votre numéro de commande',
    carrier: 'Transporteur',
    tracking: 'Numéro de suivi',
    packages: 'Colis',
    weight: 'Poids',
    unitPriceNet: 'Prix net',
    lineNet: 'Montant net',
    totalNet: 'Total net',
    lot: 'Lot',
    bestBefore: 'à utiliser de préférence avant le',
    useBy: "à consommer jusqu'au",
    serial: 'Numéro de série',
    draft: 'Projet',
  },
  'it-CH': {
    order: 'Ordine',
    note: 'bollettino di consegna',
    notes: 'bollettini di consegna',
    dated: 'del',
    and: 'e',
    slipTitle: 'Bollettino di consegna',
    sender: 'Mittente',
    recipient: 'Destinatario',
    deliveryAddress: 'Indirizzo di consegna',
    orderNumber: 'Ordine',
    shipDate: 'Data di consegna',
    itemNumber: 'Numero articolo',
    item: 'Articolo',
    quantity: 'Quantità',
    customerReference: "Il vostro numero d'ordine",
    carrier: 'Spedizione',
    tracking: 'Numero di tracciamento',
    packages: 'Colli',
    weight: 'Peso',
    unitPriceNet: 'Prezzo netto',
    lineNet: 'Importo netto',
    totalNet: 'Totale netto',
    lot: 'Lotto',
    bestBefore: 'da utilizzare preferibilmente entro il',
    useBy: 'da consumare entro',
    serial: 'Numero di serie',
    draft: 'Bozza',
  },
  en: {
    order: 'Order',
    note: 'delivery note',
    notes: 'delivery notes',
    dated: 'dated',
    and: 'and',
    slipTitle: 'Delivery note',
    sender: 'Sender',
    recipient: 'Recipient',
    deliveryAddress: 'Delivery address',
    orderNumber: 'Order',
    shipDate: 'Delivery date',
    itemNumber: 'Item number',
    item: 'Item',
    quantity: 'Quantity',
    customerReference: 'Your order number',
    carrier: 'Carrier',
    tracking: 'Tracking number',
    packages: 'Parcels',
    weight: 'Weight',
    unitPriceNet: 'Net price',
    lineNet: 'Net amount',
    totalNet: 'Net total',
    lot: 'Lot',
    bestBefore: 'best before',
    useBy: 'use by',
    serial: 'Serial number',
    draft: 'Draft',
  },
};

/** D235 W4 (US-D03.31): Rappen as `1'234.50` (the Swiss thousands mark), with the sign kept. */
export function swissMoney(minor: number): string {
  const sign = minor < 0 ? '-' : '';
  const abs = Math.abs(minor);
  const whole = Math.floor(abs / 100)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, "'");
  return `${sign}${whole}.${String(abs % 100).padStart(2, '0')}`;
}

export function orderWords(locale: OrderLocale): Words {
  return WORDS[locale];
}

function joinList(items: readonly string[], and: string): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} ${and} ${items[items.length - 1]}`;
}

/**
 * The note of an invoice made from an order: the order number and each Lieferschein with its ship day,
 * "Auftrag AU-2026-0012, Lieferscheine LS-2026-0031 vom 12.11.2026 und LS-2026-0034 vom 19.11.2026". A
 * pure-service order names the order only.
 */
export function orderInvoiceNote(
  locale: OrderLocale,
  orderNumber: string,
  notes: readonly { number: string; day: string }[],
  customerReference?: string | null,
): string {
  const w = WORDS[locale];
  // D235 W1 (US-D03.21, ord-po): the customer's order number is printed on the invoice, after the order's own.
  const ref = typeof customerReference === 'string' && customerReference.trim() !== '' ? `, ${w.customerReference} ${customerReference.trim()}` : '';
  if (notes.length === 0) return `${w.order} ${orderNumber}${ref}`;
  const named = notes.map((n) => `${n.number} ${w.dated} ${swissDate(n.day)}`);
  return `${w.order} ${orderNumber}${ref}, ${notes.length === 1 ? w.note : w.notes} ${joinList(named, w.and)}`;
}
