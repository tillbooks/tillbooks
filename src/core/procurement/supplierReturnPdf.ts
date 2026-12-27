/**
 * D236 Einkauf (slice E, A55 follow-up): the supplier return as a PDF, the Rücksendeschein that goes in the box and to
 * the supplier. `supplier_return_render` is a READ: it renders the return from its own rows (number, date, the
 * receipt and the order it came from, each line with its quantity and expected credit, the expected net, VAT and
 * gross) in the supplier's language and answers the bytes as base64. It files nothing and books nothing (P3), and
 * nothing is mailed (P8). Filing the paper once in E00 on send would need a `supplier_return` entity kind in the
 * customization registry, which this slice does not own: recorded in A55 as the next step.
 *
 * A minimal, valid PDF (one base-14 font, WinAnsi so the umlauts survive), the pattern of `purchase/poPdf.ts`. The
 * register is Sie: correspondence to a third party.
 */

import { qtyWithUnit } from '../purchase/orderUnit.js';
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { supplierReturnGet } from './supplierReturn.js';

export type ReturnLang = 'de-CH' | 'fr-CH' | 'it-CH' | 'en';

type WordKey =
  | 'title' | 'bonus' | 'date' | 'supplier' | 'receipt' | 'order' | 'reason' | 'pos' | 'text' | 'qty' | 'amount' | 'net' | 'vat'
  | 'gross' | 'theirNumber' | 'request' | 'draft' | 'cancelled' | 'reversed' | 'defective' | 'wrong_item' | 'excess' | 'quality';

const WORDS: Record<ReturnLang, Record<WordKey, string>> = {
  'de-CH': {
    title: 'Rücksendung', bonus: 'Bonusanforderung', date: 'Datum', supplier: 'Lieferant', receipt: 'Wareneingang', order: 'Bestellung', theirNumber: 'Ihre Rücksendenummer',
    reason: 'Grund', pos: 'Pos.', text: 'Text', qty: 'Menge', amount: 'Gutschrift erwartet', net: 'Total netto', vat: 'MWST',
    gross: 'Total brutto', request: 'Bitte stellen Sie uns für diese Rücksendung eine Gutschrift aus.', draft: 'Entwurf', cancelled: 'Storniert', reversed: 'Storniert',
    defective: 'defekt', wrong_item: 'falscher Artikel', excess: 'Überlieferung', quality: 'Qualitätsmangel',
  },
  'fr-CH': {
    title: 'Retour', bonus: 'Demande de bonus', date: 'Date', supplier: 'Fournisseur', receipt: 'Réception', order: 'Commande', theirNumber: 'Votre numéro de retour',
    reason: 'Motif', pos: 'Pos.', text: 'Texte', qty: 'Quantité', amount: 'Avoir attendu', net: 'Total net', vat: 'TVA',
    gross: 'Total brut', request: 'Nous vous prions de nous établir une note de crédit pour ce retour.', draft: 'Projet', cancelled: 'Annulé', reversed: 'Annulé',
    defective: 'défectueux', wrong_item: 'mauvais article', excess: 'livraison excédentaire', quality: 'défaut de qualité',
  },
  'it-CH': {
    title: 'Reso', bonus: 'Richiesta di bonus', date: 'Data', supplier: 'Fornitore', receipt: 'Entrata merce', order: 'Ordinazione', theirNumber: 'Vostro numero di reso',
    reason: 'Motivo', pos: 'Pos.', text: 'Testo', qty: 'Quantità', amount: 'Nota di credito attesa', net: 'Totale netto', vat: 'IVA',
    gross: 'Totale lordo', request: 'Vi preghiamo di emetterci una nota di credito per questo reso.', draft: 'Bozza', cancelled: 'Annullato', reversed: 'Annullato',
    defective: 'difettoso', wrong_item: 'articolo errato', excess: 'fornitura eccedente', quality: 'difetto di qualità',
  },
  en: {
    title: 'Supplier return', bonus: 'Bonus request', date: 'Date', supplier: 'Supplier', receipt: 'Goods receipt', order: 'Purchase order', theirNumber: 'Your return number',
    reason: 'Reason', pos: 'Item', text: 'Text', qty: 'Qty', amount: 'Credit expected', net: 'Total net', vat: 'VAT',
    gross: 'Total gross', request: 'Please issue a credit note for this return.', draft: 'Draft', cancelled: 'Cancelled', reversed: 'Cancelled',
    defective: 'defective', wrong_item: 'wrong item', excess: 'excess delivery', quality: 'quality defect',
  },
};

/** The four reason codes of the default list read in words; a workspace's own code prints as it is. */
const REASON_WORDS: ReadonlySet<string> = new Set<WordKey>(['defective', 'wrong_item', 'excess', 'quality']);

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
  const pageIds = pages.map((_, i) => 4 + i * 2);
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

function langOf(raw: string | null): ReturnLang {
  return (['de-CH', 'fr-CH', 'it-CH', 'en'] as const).includes(raw as ReturnLang) ? (raw as ReturnLang) : 'de-CH';
}

interface ReturnHead {
  id: string;
  number: string;
  kind: string;
  status: string;
  supplierContactId: string;
  returnDate: string;
  reasonCode: string | null;
  note: string | null;
  agreement: { state: string; supplierRef: string | null } | null;
  currency: string;
  expectedNetMinor: number;
  expectedTaxMinor: number;
  expectedGrossMinor: number;
  grNumber: string | null;
  poNumber: string | null;
}

interface ReturnLineView {
  lineNo: number;
  description: string | null;
  qty: number;
  purchaseUnit?: string | null;
  purchaseFactor?: number | null;
  reasonCode: string | null;
  expectedNetMinor: number;
}

/** The text lines of the paper and its language. The detail is the one `supplier_return_get` answers. */
export function supplierReturnPdfLines(ctx: WorkspaceContext, head: ReturnHead, lines: readonly ReturnLineView[]): { lines: string[]; lang: ReturnLang } {
  const supplier = ctx.store.db
    .prepare('SELECT name, address_street, address_house_no, address_zip, address_city, address_country, lang FROM contact WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, head.supplierContactId) as
    | { name: string; address_street: string | null; address_house_no: string | null; address_zip: string | null; address_city: string | null; address_country: string | null; lang: string | null }
    | undefined;
  const company = ctx.store.db.prepare('SELECT name FROM workspace WHERE id = ?').get(ctx.workspaceId) as { name: string } | undefined;
  const lang = langOf(supplier?.lang ?? null);
  const w = WORDS[lang];
  const reasonText = (code: string | null) => (code === null ? '' : REASON_WORDS.has(code) ? w[code as WordKey] : code);
  const cur = head.currency;
  const out: string[] = [];
  out.push(company?.name ?? '');
  out.push('');
  const marker = head.status === 'draft' ? `${w.draft}: ` : head.status === 'cancelled' || head.status === 'reversed' ? `${w[head.status as WordKey]}: ` : '';
  out.push(`${marker}${head.kind === 'bonus' ? w.bonus : w.title} ${head.number}`);
  out.push(`${w.date}: ${swissDate(head.returnDate)}`);
  if (head.grNumber !== null) out.push(`${w.receipt}: ${head.grNumber}`);
  if (head.poNumber !== null) out.push(`${w.order}: ${head.poNumber}`);
  // D353: the supplier's own number for the return they agreed to, so their goods-in finds it.
  if (head.agreement?.state === 'agreed' && head.agreement.supplierRef !== null) out.push(`${w.theirNumber}: ${head.agreement.supplierRef}`);
  if (head.reasonCode !== null) out.push(`${w.reason}: ${reasonText(head.reasonCode)}`);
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
  out.push('');
  const goods = head.kind !== 'bonus';
  out.push(goods ? `${w.pos}  ${w.text}  |  ${w.qty}  |  ${w.reason}  |  ${w.amount}` : `${w.pos}  ${w.text}  |  ${w.amount}`);
  for (const l of lines) {
    out.push(
      goods
        ? `${l.lineNo}  ${l.description ?? ''}  |  ${qtyWithUnit(l.qty, l.purchaseUnit, l.purchaseFactor)}  |  ${reasonText(l.reasonCode ?? head.reasonCode)}  |  ${money(l.expectedNetMinor, cur)}`
        : `${l.lineNo}  ${l.description ?? ''}  |  ${money(l.expectedNetMinor, cur)}`,
    );
  }
  out.push('');
  out.push(`${w.net}: ${money(head.expectedNetMinor, cur)}`);
  if (head.expectedTaxMinor !== 0) {
    out.push(`${w.vat}: ${money(head.expectedTaxMinor, cur)}`);
    out.push(`${w.gross}: ${money(head.expectedGrossMinor, cur)}`);
  }
  if (head.note !== null && head.note !== '') {
    out.push('');
    for (const l of head.note.split('\n')) out.push(l);
  }
  if (head.expectedGrossMinor > 0) {
    out.push('');
    out.push(w.request);
  }
  return { lines: out, lang };
}

/** The file name of a return's paper. */
export function supplierReturnPdfFilename(number: string): string {
  return `${number}.pdf`;
}

/**
 * `supplier_return_render`: the return's PDF as base64, a READ (`read_master_data`, the same as `supplier_return_get`,
 * whose tenant-scoped read it reuses: a foreign or unknown id is `not_found`). Every status renders: a draft carries
 * "Entwurf" in its headline, a cancelled or reversed return "Storniert".
 */
export function supplierReturnRender(ctx: WorkspaceContext, input: { returnId?: string }): Result {
  if (typeof input.returnId !== 'string' || input.returnId.length === 0) return err('invalid_input', { field: 'returnId' });
  const got = supplierReturnGet(ctx, { returnId: input.returnId });
  if (!got.ok) return got;
  const detail = got as unknown as { supplierReturn: ReturnHead; lines: ReturnLineView[] };
  const { lines, lang } = supplierReturnPdfLines(ctx, detail.supplierReturn, detail.lines);
  const perPage = 60;
  const pages: string[] = [];
  for (let i = 0; i < Math.max(1, lines.length); i += perPage) {
    const ops = ['BT', '/F1 10 Tf', '12 TL', '50 800 Td'];
    for (const l of lines.slice(i, i + perPage)) ops.push(`(${pdfText(l)}) Tj T*`);
    ops.push('ET');
    pages.push(ops.join('\n'));
  }
  const bytes = buildPdf(pages);
  return ok({
    returnId: detail.supplierReturn.id,
    filename: supplierReturnPdfFilename(detail.supplierReturn.number),
    mime: 'application/pdf',
    lang,
    contentBase64: bytes.toString('base64'),
    bytes: bytes.byteLength,
  });
}
