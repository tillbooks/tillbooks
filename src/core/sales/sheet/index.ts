/** Draw a sheet: model, pages and PDF in one step, so the Studio's page and the file can not differ. Pure. */
import type { SwissQrCodeGraphic } from '../swiss-qr-graphic.js';
import { sheetModel, sheetWarnings } from './content.js';
import type { NoPayment, SheetSource } from './content.js';
import type { DrawnImage } from './image.js';
import { layoutSheet } from './layout.js';
import type { PaymentPartData, SheetModel, SheetPage } from './model.js';
import { drawSheetPdf } from './pdf.js';
import { printable } from './text.js';
import { sheetWords } from './words.js';

export { layoutSheet } from './layout.js';
export { sheetModel } from './content.js';
export type { SheetContent, SheetLogo, SheetPart, SheetSource } from './content.js';
export type { PaymentPartData, SheetModel, SheetOp, SheetPage } from './model.js';

/** The modules of a symbol as rows of 0 and 1, for the ops. */
export const moduleRows = (g: SwissQrCodeGraphic): string[] => g.modules.map((row) => row.map((dark) => (dark ? '1' : '0')).join(''));

/** Every character of the model that no face has, in the order met. */
export function unprintableIn(model: SheetModel): string[] {
  const missing = new Set<string>();
  const walk = (v: unknown): void => {
    if (typeof v === 'string') printable(v, missing);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v !== null && typeof v === 'object') Object.values(v).forEach(walk);
  };
  walk(model);
  return [...missing];
}

export interface Sheet {
  model: SheetModel;
  /** The image of `model.logo`. */
  logo: DrawnImage | null;
  pages: SheetPage[];
  warnings: ({ code: string } & Record<string, unknown>)[];
}

export function sheetOf(source: SheetSource, payment: PaymentPartData | null, noPayment: NoPayment | null): Sheet {
  const model = sheetModel(source, payment, noPayment);
  const characters = unprintableIn(model);
  const pages = layoutSheet(model);
  const shortened = pages.flatMap((p) => p.ops).flatMap((o) => (o.op === 'payment_part' ? o.shortened : []));
  return {
    model,
    logo: source.logo == null || 'problem' in source.logo.image ? null : source.logo.image,
    pages,
    warnings: [
      ...sheetWarnings(source),
      ...(characters.length > 0 ? [{ code: 'characters_not_printable', characters }] : []),
      ...(shortened.length > 0 ? [{ code: 'payment_part_shortened', fields: shortened }] : []),
    ],
  };
}

/** The sheet as a file. `graphic` and `payload` are the one symbol and the one payload its payment part shows. */
export function sheetPdf(sheet: Sheet, qr: { graphic: SwissQrCodeGraphic; payload: string } | null, noPayment: { detail: string } | null): string {
  const { model } = sheet;
  return drawSheetPdf(sheet.pages, {
    title: [sheetWords(model.locale).kind[model.kind], model.number ?? ''].join(' ').trim(),
    language: model.locale,
    logo: sheet.logo,
    graphic: qr?.graphic ?? null,
    payload: qr?.payload ?? null,
    comment: noPayment === null ? null : `NoPaymentPart: ${noPayment.detail}`,
  });
}
