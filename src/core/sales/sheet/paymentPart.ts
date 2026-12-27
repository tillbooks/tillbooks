/**
 * The QR payment part with receipt, 210 x 105 mm: what it prints (parsed from the ONE Swiss QR payload an invoice
 * froze, so the printed account can never differ from the scanned one) and where. Pure.
 *
 * Figures: SIX Implementation Guidelines QR-bill v2.4 (24.02.2026), chapter 3, and the Style Guide QR-bill v1.1
 * (19.12.2025), as this repository read them on 13.12.2026 (`docs/ux/benchmarks/_research-qr-tool-raw.md`,
 * `web/src/lib/qr-bill-layout.ts`):
 * https://www.six-group.com/dam/download/banking-services/standardization/qr-bill/ig-qr-bill-v2.4-en.pdf
 * https://www.six-group.com/dam/download/banking-services/standardization/qr-bill/style-guide-qr-bill-en.pdf
 *  - receipt 62 x 105 mm at the left, payment part 148 x 105 mm beside it, at the foot of the page
 *  - Helvetica (or Arial, Frutiger, Liberation Sans), black; titles 11 pt bold; payment part headings 8 pt bold with
 *    values of 10 pt (headings 6 to 10 pt, values 2 pt larger), receipt 6 pt bold and 8 pt; procedures 7 pt
 *  - Swiss QR Code 46 x 46 mm with 5 mm free on every side
 *  - IBAN and creditor reference in groups of 4, QR reference in groups of 5 from the right, amount with a blank as
 *    thousands separator and two decimals
 *  - in a PDF: lines with a pair of scissors, or the note "Separate before paying in" above the line, outside the part
 *  - the receipt may leave out street and number when there is no room (IG 3.6.2)
 */
import { crossRects, PT_PER_MM } from '../swiss-qr-graphic.js';
import type { PaymentPartData, PaymentPartOp, RuleOp, SheetLocale, TextOp } from './model.js';
import { printable, textWidth, wrap } from './text.js';
import { slipWords } from './words.js';

export const PART_WIDTH = 210 * PT_PER_MM;
export const PART_HEIGHT = 105 * PT_PER_MM;
export const RECEIPT_WIDTH = 62 * PT_PER_MM;

// --- What it prints ----------------------------------------------------------------------------------------

export const groupIban = (iban: string): string => iban.replace(/\s+/g, '').replace(/(.{4})(?=.)/g, '$1 ');

export function groupReference(type: string, reference: string): string {
  const ref = reference.replace(/\s+/g, '');
  if (type === 'QRR') return ref.replace(/\B(?=(\d{5})+(?!\d))/g, ' ');
  return ref.replace(/(.{4})(?=.)/g, '$1 ');
}

/** `1949.75` as `1 949.75`. */
export const groupAmount = (amount: string): string => {
  const [whole = '', frac] = amount.split('.');
  return `${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ' ')}${frac === undefined ? '' : `.${frac}`}`;
};

export interface SlipAddress {
  name: string;
  street?: string | null;
  buildingNo?: string | null;
  postalCode: string;
  town: string;
  country: string;
}

export function slipAddress(a: SlipAddress): { name: string; street: string; place: string } {
  const place = [a.postalCode, a.town].filter((p) => p !== '').join(' ');
  return {
    name: a.name,
    street: [a.street ?? '', a.buildingNo ?? ''].filter((p) => p !== '').join(' '),
    place: a.country !== '' && a.country !== 'CH' ? `${a.country}-${place}` : place,
  };
}

/**
 * The printed values of a payload, in the encoder's own element order (`qrbill.ts`, IG table 8): 4 the IBAN, 5 to 11 the
 * creditor, 19 the amount, 20 the currency, 21 to 27 the debtor, 28 and 29 the reference, 30 the message, 33 and 34 the alternative procedures.
 */
export function paymentPartFromPayload(payload: string, modules: readonly string[] | null, printBilling = false): PaymentPartData {
  const e = payload.split('\r\n');
  const at = (i: number): string => e[i - 1] ?? '';
  const address = (i: number): SlipAddress => ({ name: at(i + 1), street: at(i + 2), buildingNo: at(i + 3), postalCode: at(i + 4), town: at(i + 5), country: at(i + 6) });
  return {
    modules,
    iban: groupIban(at(4)),
    creditor: slipAddress(address(5)),
    debtor: at(21) === '' ? null : slipAddress(address(21)),
    reference: at(28) === 'NON' ? '' : groupReference(at(28), at(29)),
    // The billing information (element 32, Swico S1) is for a machine and stays in the code unless
    // `invoices.print_billing_info` asks for it: the guidelines do not require it in print.
    additional: [at(30), printBilling ? at(32) : ''].filter((t) => t !== ''),
    procedures: [at(33), at(34)].filter((t) => t !== '').map((t) => ({ name: t.split('/')[0] ?? '', rest: t.split('/').slice(1).join('/') })),
    currency: at(20),
    amount: groupAmount(at(19)),
  };
}

/** The account of a draft: which one it is can be read, but nobody can pay into it by copying it. */
export function maskedIban(iban: string): string {
  const c = iban.replace(/\s+/g, '').toUpperCase();
  return groupIban(c.slice(0, 8) + 'x'.repeat(Math.max(0, c.length - 9)) + c.slice(-1));
}

/** The part of an invoice nobody shall pay any more: who, whom and how much, without the code, the reference or a full IBAN. */
export function struckPaymentPart(payload: string): PaymentPartData {
  const part = paymentPartFromPayload(payload, null);
  return { ...part, iban: maskedIban(part.iban), reference: '', additional: [], procedures: [] };
}

// --- Where it prints ---------------------------------------------------------------------------------------

/** Helvetica's ascent and descent in em, for a baseline in the middle of its line box. */
const ASCENT = 0.905;
const DESCENT = 0.212;
export const baseline = (size: number, line: number): number => (line - (ASCENT + DESCENT) * size) / 2 + ASCENT * size;

interface Block {
  heading: string;
  lines: string[];
  /** A field to fill in by hand under the heading, in mm. */
  box?: { w: number; h: number };
}
interface Type {
  heading: number;
  value: number;
  line: number;
  gap: number;
}

const mm = (v: number): number => v * PT_PER_MM;

function text(x: number, y: number, size: number, bold: boolean, value: string): TextOp {
  return { op: 'text', x, y, size, bold, gray: 0, text: value, width: textWidth(value, size, bold) };
}

/** The corner marks of a field to fill in, 3 mm long, 0.75 pt. */
function corners(x: number, y: number, w: number, h: number): RuleOp[] {
  const out: RuleOp[] = [];
  const l = mm(3);
  for (const [cx, cy, dx, dy] of [[x, y, l, l], [x + w, y, -l, l], [x, y + h, l, -l], [x + w, y + h, -l, -l]] as const) {
    out.push({ op: 'rule', x1: cx, y1: cy, x2: cx + dx, y2: cy, thickness: 0.75, gray: 0 });
    out.push({ op: 'rule', x1: cx, y1: cy, x2: cx, y2: cy + dy, thickness: 0.75, gray: 0 });
  }
  return out;
}

function column(blocks: readonly Block[], x: number, top: number, width: number, t: Type): { texts: TextOp[]; rules: RuleOp[]; height: number; shortened?: boolean } {
  const texts: TextOp[] = [];
  const rules: RuleOp[] = [];
  let y = top;
  blocks.forEach((b, i) => {
    if (i > 0) y += t.gap;
    texts.push(text(x, y + baseline(t.heading, t.line), t.heading, true, b.heading));
    y += t.line;
    if (b.box !== undefined) {
      rules.push(...corners(x, y + mm(0.7), mm(b.box.w), mm(b.box.h)));
      y += mm(0.7 + b.box.h);
    }
    for (const line of b.lines.flatMap((l) => wrap(l, width, t.value))) {
      texts.push(text(x, y + baseline(t.value, t.line), t.value, false, line));
      y += t.line;
    }
  });
  return { texts, rules, height: y - top };
}

/**
 * The first of these columns that fits. When not even the smallest permitted type holds every letter (two names of 70 wide
 * capitals), the texts are shortened with "..." and the caller says so (`payment_part_shortened`): the code keeps them whole.
 */
function firstFit(variants: readonly { blocks: readonly Block[]; type: Type }[], x: number, top: number, width: number, height: number): ReturnType<typeof column> {
  for (const v of variants) {
    const c = column(v.blocks, x, top, width, v.type);
    if (c.height <= height + 0.01) return c;
  }
  const last = variants[variants.length - 1]!;
  const clip = (b: Block, max: number): Block => ({
    ...b,
    lines: b.lines.map((l) => {
      const lines = wrap(l, width, last.type.value);
      if (lines.length <= max) return l;
      let kept = `${lines.slice(0, max).join(' ')}...`;
      while (kept.length > 4 && wrap(kept, width, last.type.value).length > max) kept = `${kept.slice(0, -4).trimEnd()}...`;
      return kept;
    }),
  });
  for (const max of [2, 1]) {
    const c = column(last.blocks.map((b) => clip(b, max)), x, top, width, last.type);
    if (c.height <= height + 0.01 || max === 1) return { ...c, shortened: true };
  }
  throw new Error('unreachable');
}

/** A small pair of scissors around (x, y), its blades along the line: two rings and two crossing blades. */
function scissors(x: number, y: number, vertical: boolean): { rules: RuleOp[]; circles: PaymentPartOp['circles'] } {
  const at = (along: number, across: number): [number, number] => (vertical ? [x + mm(across), y + mm(along)] : [x + mm(along), y + mm(across)]);
  const blade = (a: [number, number], b: [number, number]): RuleOp => ({ op: 'rule', x1: a[0], y1: a[1], x2: b[0], y2: b[1], thickness: 0.6, gray: 0 });
  return {
    rules: [blade(at(-1.15, -0.65), at(2.4, 0.75)), blade(at(-1.15, 0.65), at(2.4, -0.75))],
    circles: [-1.05, 1.05].map((across) => {
      const [cx, cy] = at(-1.8, across);
      return { x: cx, y: cy, r: mm(0.75), thickness: 0.6 };
    }),
  };
}

/**
 * The part with its receipt, its top left corner at (`x`, `y`). Every text stays inside; the separation lines run on the
 * edges, and the note above the upper line is the caller's (it stands outside the part).
 */
export function layoutPaymentPart(data: PaymentPartData, locale: SheetLocale, struckWord: string | null, x: number, y: number): PaymentPartOp {
  const w = slipWords(locale);
  const clean = (t: string): string => printable(t).replace(/\n/g, ' ');
  const lines = (a: { name: string; street: string; place: string }, street: boolean): string[] => [a.name, ...(street ? [a.street] : []), a.place].map(clean).filter((l) => l !== '');
  const X = (v: number): number => x + mm(v);
  const Y = (v: number): number => y + mm(v);
  const texts: TextOp[] = [];
  const rules: RuleOp[] = [];
  const circles: PaymentPartOp['circles'] = [];

  texts.push(text(X(5), Y(5) + baseline(11, 11), 11, true, w.receipt), text(X(67), Y(5) + baseline(11, 11), 11, true, w.paymentPart));

  // The receipt: information 52 x 56 mm from (5, 12).
  const receipt = (street: boolean): Block[] => [
    { heading: w.account, lines: [data.iban, ...lines(data.creditor, street)] },
    ...(data.reference !== '' ? [{ heading: w.reference, lines: [data.reference] }] : []),
    data.debtor !== null ? { heading: w.payableBy, lines: lines(data.debtor, street) } : { heading: w.payableByBlank, lines: [], box: { w: 52, h: 20 } },
  ];
  const small: Type = { heading: 6, value: 8, line: 9, gap: 9 };
  const left = firstFit(
    [
      { blocks: receipt(true), type: small },
      { blocks: receipt(true), type: { ...small, gap: 4.5 } },
      { blocks: receipt(false), type: small },
      { blocks: receipt(false), type: { ...small, gap: 4.5 } },
    ],
    X(5),
    Y(12),
    mm(52),
    mm(56),
  );
  texts.push(...left.texts);
  rules.push(...left.rules);

  // Currency and amount: the receipt at (5, 68), the payment part at (67, 68). Then the acceptance point at the right.
  const amount = (cx: number, ax: number, heading: number, value: number, line: number): void => {
    texts.push(text(X(cx), Y(68) + baseline(heading, line), heading, true, w.currency), text(X(ax), Y(68) + baseline(heading, line), heading, true, w.amount));
    texts.push(text(X(cx), Y(68) + line + baseline(value, line), value, false, data.currency));
    if (data.amount !== '') texts.push(text(X(ax), Y(68) + line + baseline(value, line), value, false, data.amount));
  };
  amount(5, 18, 6, 8, 9);
  amount(67, 82, 8, 10, 11);
  if (data.amount === '') rules.push(...corners(X(27), Y(72), mm(30), mm(10)), ...corners(X(73), Y(74), mm(40), mm(15)));
  texts.push(text(X(57) - textWidth(w.acceptance, 6, true), Y(82) + baseline(6, 9), 6, true, w.acceptance));

  // The payment part: information 87 x 85 mm from (118, 5).
  const right: Block[] = [
    { heading: w.account, lines: [data.iban, ...lines(data.creditor, true)] },
    ...(data.reference !== '' ? [{ heading: w.reference, lines: [data.reference] }] : []),
    ...(data.additional.length > 0 ? [{ heading: w.additional, lines: data.additional.map(clean) }] : []),
    data.debtor !== null ? { heading: w.payableBy, lines: lines(data.debtor, true) } : { heading: w.payableByBlank, lines: [], box: { w: 65, h: 25 } },
  ];
  const info = firstFit(
    [
      { blocks: right, type: { heading: 8, value: 10, line: 11, gap: 11 } },
      { blocks: right, type: { heading: 8, value: 10, line: 11, gap: 5.5 } },
      { blocks: right, type: { heading: 6, value: 8, line: 9, gap: 9 } },
      { blocks: right, type: { heading: 6, value: 8, line: 9, gap: 4.5 } },
    ],
    X(118),
    Y(5),
    mm(87),
    mm(85),
  );
  texts.push(...info.texts);
  rules.push(...info.rules);

  let procedureCut = false;
  // Alternative procedures, 138 x 10 mm from (67, 90), 7 pt, the name in bold.
  data.procedures.forEach((p, i) => {
    const base = Y(90) + i * 9 + baseline(7, 9);
    const name = clean(p.name);
    texts.push(text(X(67), base, 7, true, name));
    const start = X(67) + textWidth(`${name} `, 7, true);
    const rest = clean(p.rest);
    const room = X(205) - start;
    let kept = rest;
    while (textWidth(kept, 7) > room) kept = `${kept.replace(/\.\.\.$/, '').slice(0, -1).trimEnd()}...`;
    if (kept !== rest) procedureCut = true;
    texts.push(text(start, base, 7, false, kept));
  });

  // The separation lines with their scissors.
  rules.push({ op: 'rule', x1: x, y1: y, x2: x + PART_WIDTH, y2: y, thickness: 0.5, gray: 0 });
  rules.push({ op: 'rule', x1: X(62), y1: y, x2: X(62), y2: y + PART_HEIGHT, thickness: 0.5, gray: 0 });
  for (const s of [scissors(X(5), y, false), scissors(X(62), Y(6), true)]) {
    rules.push(...s.rules);
    circles.push(...s.circles);
  }

  const code = {
    x: X(67),
    y: Y(17),
    size: mm(46),
    modules: data.modules,
    cross: data.modules === null ? [] : crossRects(23).map((r) => ({ x: X(67 + r.x), y: Y(17 + r.y), width: mm(r.width), height: mm(r.height), dark: r.dark })),
  };
  if (data.modules === null) {
    // A draft or a cancelled invoice: the place of the code, struck through, with the word on it. There is nothing to scan.
    const { x: cx, y: cy, size } = code;
    for (const [x1, y1, x2, y2] of [[cx, cy, cx + size, cy], [cx, cy + size, cx + size, cy + size], [cx, cy, cx, cy + size], [cx + size, cy, cx + size, cy + size], [cx, cy, cx + size, cy + size], [cx, cy + size, cx + size, cy]] as const) {
      rules.push({ op: 'rule', x1, y1, x2, y2, thickness: 0.5, gray: 0.6 });
    }
    if (struckWord !== null) {
      const word = printable(struckWord);
      texts.push(text(cx + (size - textWidth(word, 10, true)) / 2, cy + mm(7) + baseline(10, 11), 10, true, word));
    }
  }
  const shortened = [...(left.shortened === true ? ['receipt'] : []), ...(info.shortened === true ? ['payment_part'] : []), ...(procedureCut ? ['procedures'] : [])];
  return { op: 'payment_part', x, y, width: PART_WIDTH, height: PART_HEIGHT, texts, rules, circles, code, shortened };
}
