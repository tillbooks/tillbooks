/**
 * D236 Einkauf (rows ek-send-pdf, ek-po-language, ek-po-texts, ek-line-sku, ek-po-incoterms, ek-po-deliver-to): the
 * purchase order as a PDF, rendered from the order's own rows, in the supplier's language, and FILED ONCE in E00
 * linked to the order (entity kind `po`) when it is sent. A Buchungsbeleg-relevant business paper (MWSTG Art. 70
 * Abs. 2, OR 958f): it is kept, never re-rendered once sent; an amendment's new revision gets its own file.
 *
 * A minimal, valid PDF (one base-14 font, WinAnsi so the umlauts survive, the A11/A15 builder pattern). The register
 * is Sie: this is correspondence to a third party, not the Studio's du. Nothing posts (P3) and nothing is mailed
 * here (P8): `po_send` returns `transmitted:false`; `po_mail` (`poMail.ts`) mails the filed paper.
 */

import type { WorkspaceContext } from '../context.js';
import { placeAddress, placeOf } from './linePlaces.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { uploadFileBytes, linkFile } from '../files/files.js';
import { readPo, readPoLines } from './poShared.js';
import { qtyWithUnit } from './orderUnit.js';
import { lineMoneyOf, MILLI, priceIsUnknown } from './poLineMath.js';
import { poDetail } from './purchaseOrders.js';
import { paymentTermsRuleOf } from '../setup/paymentTermsRule.js';
import { poDocumentTitle } from '../procurement/rfq.js';

export type PoLang = 'de-CH' | 'fr-CH' | 'it-CH' | 'en';
type Lang = PoLang;

const WORDS: Record<Lang, Record<string, string>> = {
  'de-CH': {
    title: 'Bestellung', number: 'Nummer', date: 'Bestelldatum', expected: 'Liefertermin', supplier: 'Lieferant',
    deliverTo: 'Lieferadresse', terms: 'Zahlungsfrist', days: 'Tage', monthEnd: 'Monatsende', monthEndDays: '{n} Tage ab Monatsende', daysMonthEnd: '{n} Tage, dann Monatsende', incoterm: 'Lieferbedingungen', shipVia: 'Versandart',
    pos: 'Pos.', text: 'Text', sku: 'Art.-Nr.', qty: 'Menge', price: 'Preis', amount: 'Betrag', net: 'Total netto',
    vat: 'MWST (erwartet)', gross: 'Total brutto', revision: 'Revision', reference: 'Ihre Referenz', storno: 'Stornierung', reason: 'Grund', rfq: 'Anfrage',
  },
  'fr-CH': {
    title: 'Commande', number: 'Numéro', date: 'Date de commande', expected: 'Date de livraison', supplier: 'Fournisseur',
    deliverTo: 'Adresse de livraison', terms: 'Délai de paiement', days: 'jours', monthEnd: 'fin du mois', monthEndDays: '{n} jours après la fin du mois', daysMonthEnd: '{n} jours, puis fin du mois', incoterm: 'Conditions de livraison', shipVia: 'Mode d\'expédition',
    pos: 'Pos.', text: 'Texte', sku: 'N° art.', qty: 'Quantité', price: 'Prix', amount: 'Montant', net: 'Total net',
    vat: 'TVA (attendue)', gross: 'Total brut', revision: 'Révision', reference: 'Votre référence', storno: 'Annulation', reason: 'Motif', rfq: 'Demande d\'offre',
  },
  'it-CH': {
    title: 'Ordinazione', number: 'Numero', date: 'Data d\'ordine', expected: 'Data di consegna', supplier: 'Fornitore',
    deliverTo: 'Indirizzo di consegna', terms: 'Termine di pagamento', days: 'giorni', monthEnd: 'fine mese', monthEndDays: '{n} giorni dalla fine del mese', daysMonthEnd: '{n} giorni, poi fine mese', incoterm: 'Condizioni di consegna', shipVia: 'Modalità di spedizione',
    pos: 'Pos.', text: 'Testo', sku: 'N. art.', qty: 'Quantità', price: 'Prezzo', amount: 'Importo', net: 'Totale netto',
    vat: 'IVA (prevista)', gross: 'Totale lordo', revision: 'Revisione', reference: 'Vostro riferimento', storno: 'Annullamento', reason: 'Motivo', rfq: 'Richiesta d\'offerta',
  },
  en: {
    title: 'Purchase order', number: 'Number', date: 'Order date', expected: 'Delivery date', supplier: 'Supplier',
    deliverTo: 'Deliver to', terms: 'Payment terms', days: 'days', monthEnd: 'end of the month', monthEndDays: '{n} days after the end of the month', daysMonthEnd: '{n} days, then the end of the month', incoterm: 'Delivery terms', shipVia: 'Ship via',
    pos: 'Item', text: 'Text', sku: 'SKU', qty: 'Qty', price: 'Price', amount: 'Amount', net: 'Total net',
    vat: 'VAT (expected)', gross: 'Total gross', revision: 'Revision', reference: 'Your reference', storno: 'Cancellation', reason: 'Reason', rfq: 'Request for quotation',
  },
};

/** The order's payment terms in words: the days, and how they are counted when that is not plain days (A00 §12). */
function termsWords(w: Record<string, string>, days: number, rule: unknown): string {
  const known = paymentTermsRuleOf(rule);
  if (known === 'days') return `${days} ${w.days}`;
  if (days === 0) return w.monthEnd as string;
  return (known === 'month_end_days' ? (w.monthEndDays as string) : (w.daysMonthEnd as string)).replace('{n}', String(days));
}

/** Swiss money: apostrophe thousands, two decimals. */
function money(minor: number, currency: string): string {
  const neg = minor < 0;
  const abs = Math.abs(minor);
  const whole = Math.floor(abs / 100).toString().replace(/\B(?=(\d{3})+(?!\d))/g, "'");
  return `${neg ? '-' : ''}${currency} ${whole}.${String(abs % 100).padStart(2, '0')}`;
}

function swissDate(iso: string | null): string {
  if (iso === null) return '';
  const [y, m, d] = iso.slice(0, 10).split('-');
  return `${d}.${m}.${y}`;
}

/** Escape a string for a PDF literal; WinAnsi carries the umlauts. Characters outside latin1 become '?'. */
function pdfText(text: string): string {
  const latin = [...text].map((ch) => (ch.charCodeAt(0) <= 0xff ? ch : '?')).join('');
  return latin.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

function buildPdf(pages: readonly string[]): Buffer {
  const objects: string[] = [];
  const pageIds: number[] = [];
  let nextId = 4;
  for (const _ of pages) {
    pageIds.push(nextId);
    nextId += 2;
  }
  objects.push('<< /Type /Catalog /Pages 2 0 R >>');
  objects.push(`<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`);
  objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  pages.forEach((content, i) => {
    const id = pageIds[i]!;
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${id + 1} 0 R >>`);
    objects.push(`<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`);
  });
  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(pdf, 'latin1'));
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(pdf, 'latin1');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) pdf += `${String(off).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(pdf, 'latin1');
}

/** The order's language: its own, else the supplier's, else de-CH. */
function langOf(own: string | null, supplier: string | null): Lang {
  const raw = own ?? supplier ?? 'de-CH';
  return (['de-CH', 'fr-CH', 'it-CH', 'en'] as const).includes(raw as Lang) ? (raw as Lang) : 'de-CH';
}

/** The headline of the paper: Storno, the title (or the request for quotation), the number and the revision. */
function headlineOf(ctx: WorkspaceContext, poId: string, lang: Lang, po: { number: string; revision: number; storno: boolean }): string {
  const w = WORDS[lang];
  // D236 ek-rfq-print (purchasing.rfq_documents): a draft prints as a request for quotation (`poDocumentTitle`).
  const title = poDocumentTitle(ctx, poId) === 'Anfrage' ? w.rfq : w.title;
  return `${po.storno ? `${w.storno}: ` : ''}${title} ${po.number}${po.revision > 1 ? `  (${w.revision} ${po.revision})` : ''}`;
}

/** D236 ek-po-cancel, ek-send-pdf: the E00 file name of the paper the order's current state files (order, revision, Storno). */
export function poPdfFilename(po: { number: string; revision: number; status: string }): string {
  return `${po.number}${po.revision > 1 ? `-rev${po.revision}` : ''}${po.status === 'cancelled' ? '-storno' : ''}.pdf`;
}

/**
 * D236 ek-send-mail: the mail subject and language of the paper the order's current state is (the PDF's own
 * headline, so the subject and the attachment never disagree).
 */
export function poMailHeadline(ctx: WorkspaceContext, poId: string): { subject: string; lang: Lang } | undefined {
  const po = readPo(ctx, poId);
  if (po === undefined) return undefined;
  const own = (ctx.store.db.prepare('SELECT language FROM purchase_order WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, po.id) as { language: string | null } | undefined)?.language ?? null;
  const supplier = (ctx.store.db.prepare('SELECT lang FROM contact WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, po.supplier_contact_id) as { lang: string | null } | undefined)?.lang ?? null;
  const lang = langOf(own, supplier);
  return { subject: headlineOf(ctx, po.id, lang, { number: po.number, revision: po.revision, storno: po.status === 'cancelled' }).replace(/ {2}/g, ' '), lang };
}

interface PoPdfModel {
  lines: string[];
}

/** The text lines of the order, in its language (the order's `language`, else the supplier's, else de-CH). */
function modelOf(ctx: WorkspaceContext, poId: string): Result {
  const detail = poDetail(ctx, poId);
  if (!detail.ok) return detail;
  const po = (detail as unknown as { po: Record<string, unknown> }).po;
  const rows = readPoLines(ctx, poId);
  const supplier = ctx.store.db
    .prepare('SELECT name, address_street, address_house_no, address_zip, address_city, address_country, lang FROM contact WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, po.supplierContactId) as
    | { name: string; address_street: string | null; address_house_no: string | null; address_zip: string | null; address_city: string | null; address_country: string | null; lang: string | null }
    | undefined;
  const company = ctx.store.db.prepare('SELECT name FROM workspace WHERE id = ?').get(ctx.workspaceId) as { name: string } | undefined;
  const lang = langOf(po.language as string | null, supplier?.lang ?? null);
  const w = WORDS[lang];
  const cur = po.currency as string;
  const out: string[] = [];
  out.push(company?.name ?? '');
  out.push('');
  // D236 ek-po-cancel: a cancelled order renders as its Storno, with the reason when one was kept.
  const storno = po.status === 'cancelled';
  out.push(headlineOf(ctx, poId, lang, { number: po.number as string, revision: po.revision as number, storno }));
  if (storno && po.cancelReason !== null && po.cancelReason !== undefined) out.push(`${w.reason}: ${po.cancelReason as string}`);
  out.push(`${w.date}: ${swissDate(po.orderDate as string | null)}`);
  if (po.expectedOn !== null) out.push(`${w.expected}: ${swissDate(po.expectedOn as string)}`);
  if (po.supplierReference !== null) out.push(`${w.reference}: ${po.supplierReference as string}`);
  out.push('');
  out.push(`${w.supplier}:`);
  if (supplier !== undefined) {
    out.push(supplier.name);
    const street = [supplier.address_street, supplier.address_house_no].filter((x) => x !== null && x !== '').join(' ');
    if (street !== '') out.push(street);
    const city = [supplier.address_zip, supplier.address_city].filter((x) => x !== null && x !== '').join(' ');
    if (city !== '') out.push(city);
    if (supplier.address_country !== null && supplier.address_country !== 'CH') out.push(supplier.address_country);
  }
  if (po.deliverToText !== null) {
    out.push('');
    out.push(`${w.deliverTo}:`);
    for (const l of String(po.deliverToText).split('\n')) out.push(l);
  } else if (po.deliverToKind === 'customer' && typeof po.deliverToContactId === 'string') {
    // D236 ek-po-deliver-to, ek-drop-order: the customer's address, read from the contact (no copy stored).
    const c = ctx.store.db
      .prepare('SELECT name, address_street, address_house_no, address_zip, address_city, address_country FROM contact WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, po.deliverToContactId) as
      | { name: string; address_street: string | null; address_house_no: string | null; address_zip: string | null; address_city: string | null; address_country: string | null }
      | undefined;
    if (c !== undefined) {
      out.push('');
      out.push(`${w.deliverTo}:`);
      out.push(c.name);
      const street = [c.address_street, c.address_house_no].filter((x) => x !== null && x !== '').join(' ');
      if (street !== '') out.push(street);
      const city = [c.address_zip, c.address_city].filter((x) => x !== null && x !== '').join(' ');
      if (city !== '') out.push(city);
      if (c.address_country !== null && c.address_country !== 'CH') out.push(c.address_country);
    }
  }
  // D354 buy-places: with a place on some lines, the others need to say where they go.
  const ownPlace = placeOf({ location_id: po.locationId as string | null });
  if (po.deliverToText === null && po.deliverToKind !== 'customer' && ownPlace !== null && rows.some((l) => placeOf(l) !== null)) {
    out.push('', `${w.deliverTo}:`, ...placeAddress(ctx, ownPlace));
  }
  if (po.paymentTermsDays !== null) out.push(`${w.terms}: ${termsWords(w, po.paymentTermsDays as number, po.paymentTermsRule)}`);
  if (po.incoterm !== null) out.push(`${w.incoterm}: Incoterms 2020 ${po.incoterm as string}${po.incotermPlace !== null ? ` ${po.incotermPlace as string}` : ''}`);
  if (po.shipVia !== null) out.push(`${w.shipVia}: ${po.shipVia as string}`);
  if (po.headerText !== null) {
    out.push('');
    for (const l of String(po.headerText).split('\n')) out.push(l);
  }
  out.push('');
  out.push(`${w.pos}  ${w.text}  |  ${w.sku}  |  ${w.qty}  |  ${w.price}  |  ${w.amount}`);
  rows.forEach((l, i) => {
    const m = lineMoneyOf(l);
    const x = l as typeof l & { supplier_sku?: string | null; purchase_unit?: string | null; purchase_factor?: number | null };
    // ek-line-unit: 1 Karton at 60.00 must never read as 1 piece at 60.00.
    const qty = qtyWithUnit(m.qtyMilli / MILLI, x.purchase_unit, x.purchase_factor);
    const unit = m.unitPriceMicro % 10_000 === 0 ? (m.unitPriceMicro / 1_000_000).toFixed(2) : (m.unitPriceMicro / 1_000_000).toFixed(6).replace(/(?<!0)0+$/, '');
    const price = `${cur} ${unit}${m.priceUnit > 1 ? ` / ${m.priceUnit}` : ''}`;
    // A draft asks for the price nobody has yet: the supplier reads an empty cell, never 0.00.
    const cells = priceIsUnknown(l) ? ['', ''] : [price, money(m.lineTotalRappen, cur)];
    out.push(`${i + 1}  ${l.description ?? ''}  |  ${x.supplier_sku ?? ''}  |  ${qty}  |  ${cells.join('  |  ')}`);
    const place = placeOf(l);
    if (place !== null) out.push(`    ${w.deliverTo}: ${placeAddress(ctx, place).join(', ')}`);
  });
  if (!rows.some(priceIsUnknown)) {
    out.push('');
    out.push(`${w.net}: ${money(po.netRappen as number, cur)}`);
    if ((po.vatRappen as number) !== 0) {
      out.push(`${w.vat}: ${money(po.vatRappen as number, cur)}`);
      out.push(`${w.gross}: ${money(po.grossRappen as number, cur)}`);
    }
  }
  if (po.footerText !== null) {
    out.push('');
    for (const l of String(po.footerText).split('\n')) out.push(l);
  }
  return ok({ lines: out, lang });
}

/** Render the PDF bytes of an order (read only; `po_render`). */
export function renderPoPdf(ctx: WorkspaceContext, poId: string): Result {
  const model = modelOf(ctx, poId);
  if (!model.ok) return model;
  const lines = (model as unknown as PoPdfModel).lines;
  const perPage = 60;
  const pages: string[] = [];
  for (let i = 0; i < Math.max(1, lines.length); i += perPage) {
    const chunk = lines.slice(i, i + perPage);
    const ops = ['BT', '/F1 10 Tf', '12 TL', '50 800 Td'];
    for (const l of chunk) ops.push(`(${pdfText(l)}) Tj T*`);
    ops.push('ET');
    pages.push(ops.join('\n'));
  }
  const bytes = buildPdf(pages);
  return ok({ bytes, lang: (model as unknown as { lang: string }).lang });
}

/** `po_render` (D236 ek-send-pdf): the order's PDF as base64, a READ that files nothing. */
export function poRender(ctx: WorkspaceContext, input: { poId?: string }): Result {
  const capable = ctx.capabilities.assert('read_master_data');
  if (!capable.ok) return capable;
  const po = readPo(ctx, input.poId);
  if (po === undefined) return err('not_found', { poId: input.poId });
  const rendered = renderPoPdf(ctx, po.id);
  if (!rendered.ok) return rendered;
  const bytes = (rendered as unknown as { bytes: Buffer }).bytes;
  return ok({ poId: po.id, filename: `${po.number}.pdf`, mime: 'application/pdf', contentBase64: bytes.toString('base64'), bytes: bytes.byteLength });
}

/**
 * File the sent order's PDF ONCE in E00, linked to the order (entity kind `po`). Runs inside `po_send`'s
 * transaction: a failure rolls the send back. Answers `{ fileId }`.
 */
export function filePoPdf(ctx: WorkspaceContext, poId: string): Result {
  const po = readPo(ctx, poId);
  if (po === undefined) return err('not_found', { poId });
  const rendered = renderPoPdf(ctx, po.id);
  if (!rendered.ok) return rendered;
  const bytes = (rendered as unknown as { bytes: Buffer }).bytes;
  // D236 ek-po-cancel: the Storno of a sent order is its own file beside the sent one, never a re-render of it.
  const storno = po.status === 'cancelled';
  const name = poPdfFilename(po);
  const stored = uploadFileBytes(ctx, bytes, { title: name, filename: name, mime: 'application/pdf', tags: storno ? ['bestellung', 'storno'] : ['bestellung'] });
  if (!stored.ok) return stored;
  const fileId = (stored as unknown as { file: { id: string } }).file.id;
  const linked = linkFile(ctx, { fileId, entityKind: 'po', entityId: po.id });
  if (!linked.ok) return linked;
  return ok({ fileId });
}
