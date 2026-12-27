/**
 * The sheet: what stands on a document's paper (`SheetModel`) and the positioned drawing ops it becomes (`SheetPage`).
 * Points (1/72 inch), origin at the top left of an A4 page, `y` of a text is its baseline. The PDF writer and the Studio
 * draw the same ops; nothing else decides a position.
 */

export type SheetLocale = 'de-CH' | 'fr-CH' | 'it-CH' | 'en';
export type SheetKind = 'invoice' | 'credit_note' | 'quote' | 'order';

export const PAGE_WIDTH = 595.28;
export const PAGE_HEIGHT = 841.89;

// --- The model ---------------------------------------------------------------------------------------------

export interface SheetLineRow {
  kind: 'line';
  id: string;
  /** The number in the first column. */
  position: number;
  /** The first line is the name beside the figures; what follows runs over the whole width. */
  description: string;
  itemNumber: string | null;
  quantityMilli: number;
  unit: string | null;
  unitPriceMinor: number;
  /** An invoice line without a price yet prints no price and no amount (a draft only). */
  priceOpen: boolean;
  /** What the line comes to, less its discount. */
  amountMinor: number;
  /** D04.3a: the unit price is the reduced one, rounded. */
  priceAbout?: true;
  /** D04.3a: what comes off, between price and amount, or in a row of its own below the line, which then shows its amount before it. */
  discount?: { as: 'column' | 'row'; percentBp: number | null; discountMinor: number };
  /** Null: this line bears no VAT statement. */
  rateBp: number | null;
  /** The date or period of the supply, printed when the line's differs from the document's (Art. 26 Abs. 2 lit. c). */
  supply: string | null;
  /** An optional position of a quote: shown, not added up. */
  optional: boolean;
}

export type SheetRow =
  | SheetLineRow
  | { kind: 'group'; id: string; label: string; reference: string | null }
  | { kind: 'text'; id: string; body: string }
  | { kind: 'subtotal'; id: string; label: string | null }
  | { kind: 'page_break'; id: string };

export interface SheetVat {
  rateBp: number;
  /**
   * `output`: a rate. `export`, `abroad`, `exempt`: 0 % with its reason (Art. 23, Art. 7 and 8, Art. 21 MWSTG). `zero`: 0 %
   * for the `reason` the company's own code states. `none`: no VAT statement.
   */
  kind: 'output' | 'export' | 'abroad' | 'exempt' | 'zero' | 'none';
  reason?: string | null;
  netMinor: number;
  taxMinor: number;
}

/** What the payment part prints, parsed from the one Swiss QR payload (`paymentPart.ts`). */
export interface PaymentPartData {
  /** The modules of the Swiss QR Code, one string of 0 and 1 per row; null on a draft and on a cancelled invoice: nothing to scan. */
  modules: readonly string[] | null;
  iban: string;
  creditor: { name: string; street: string; place: string };
  debtor: { name: string; street: string; place: string } | null;
  reference: string;
  additional: string[];
  /** Alternative procedures, the name first ("eBill", "B/..."). */
  procedures: { name: string; rest: string }[];
  currency: string;
  amount: string;
}

export interface SheetModel {
  kind: SheetKind;
  locale: SheetLocale;
  draft: boolean;
  /** Cancelled: the word across the page, the payment part struck through. */
  cancelled: boolean;
  number: string | null;
  currency: string;
  title: string | null;
  /** The template's logo, its size in its own points; null without one, or with one that cannot be drawn. */
  logo: { fileId: string; width: number; height: number } | null;
  sender: { name: string; address: string[]; right: string[] };
  recipient: string[];
  facts: { label: string; value: string }[];
  intro: string | null;
  headTexts: { id: string; body: string }[];
  rows: SheetRow[];
  /** Shows the MWST column: more than one rate stands on the document. */
  vat: SheetVat[];
  netMinor: number;
  taxMinor: number;
  totalMinor: number;
  footTexts: { id: string; body: string }[];
  outro: string | null;
  footerLines: readonly string[];
  payment: PaymentPartData | null;
  /** Why there is no payment part, in the document's language; null when none is expected. */
  paymentNote: string | null;
}

// --- The ops ----------------------------------------------------------------------------------------------

/** What a drawn text belongs to, so a click on the sheet finds its place and a test finds every row. */
export interface SheetRef {
  kind: 'line' | 'part' | 'logo' | 'sender' | 'recipient' | 'title' | 'facts' | 'intro' | 'outro' | 'columns' | 'carry' | 'totals' | 'payment_note' | 'separation' | 'running' | 'footer' | 'page_number';
  id?: string;
  /** `amount`, `quantity`, ... on a line; `foot` or `top` on a carry-over. */
  field?: string;
}

export interface TextOp {
  op: 'text';
  x: number;
  /** The baseline. */
  y: number;
  size: number;
  bold: boolean;
  /** 0 is black, 1 is white. */
  gray: number;
  text: string;
  /** The text's width in points: the Studio sets it as `textLength`, so its face can not move anything. */
  width: number;
  ref?: SheetRef;
}

export interface RuleOp {
  op: 'rule';
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  thickness: number;
  gray: number;
}

/** The logo. The file is named, not carried: a reader fetches it with `files_get_content`. */
export interface ImageOp {
  op: 'image';
  x: number;
  /** The top edge. */
  y: number;
  width: number;
  height: number;
  fileId: string;
  ref: SheetRef;
}

export interface WatermarkOp {
  op: 'watermark';
  text: string;
  /** The middle of the text. */
  x: number;
  y: number;
  size: number;
  width: number;
  /** Degrees, counter-clockwise. */
  angle: number;
  gray: number;
}

export interface PaymentPartOp {
  op: 'payment_part';
  x: number;
  y: number;
  width: number;
  height: number;
  texts: TextOp[];
  rules: RuleOp[];
  /** Pairs of scissors on the separation lines, as polylines and circles. */
  circles: { x: number; y: number; r: number; thickness: number }[];
  /**
   * The Swiss QR Code, 46 x 46 mm, with the layers of its Swiss cross (`dark`: black, else white). `modules` null: a
   * draft or a cancelled invoice, the field is struck through instead. 5 mm around it stay white.
   */
  code: {
    x: number;
    y: number;
    size: number;
    modules: readonly string[] | null;
    cross: { x: number; y: number; width: number; height: number; dark: boolean }[];
  };
  /** The sections whose texts had to be shortened with "..."; the code carries them whole. */
  shortened: string[];
}

export type SheetOp = TextOp | RuleOp | ImageOp | WatermarkOp | PaymentPartOp;

export interface SheetPage {
  number: number;
  width: number;
  height: number;
  ops: SheetOp[];
}
