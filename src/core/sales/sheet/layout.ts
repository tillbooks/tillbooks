/**
 * THE one layout of a document's paper: `layoutSheet(model)` decides every page, line break and position, in points.
 * Pure: no store, no clock, no measuring in a browser. `drawSheetPdf` draws the result as a PDF, the Studio as SVG.
 *
 * The page is the owner's pick of 22.12.2026 (`docs/planning/artifacts/beleg-final-2212.html`, `paperHtml`), its pixels
 * taken as 0.75 pt. One thing stands elsewhere than on the pick: the recipient's block starts 50 mm from the top and
 * 118 mm from the left, so that it shows in a window envelope (A11 US-A11.7).
 *
 * Page breaks (`docs/planning/invoice-build-contract-2212.md`, section 3), each held by `test/sales/sheet-layout.test.mjs`:
 *  - a source head or group never stands alone at the foot of a page: it goes with the row below it, and a manual break
 *    directly after a head moves in front of it
 *  - a description or a text runs on over the page, two lines at least on each side
 *  - a table that runs on carries «Übertrag» at its foot and again at the top of the next page, below the repeated head
 *  - the totals are never split
 *  - the payment part stands once, at the foot of the last page; when the closing block (totals, texts, closing text)
 *    leaves no room above it, the block moves to the next page with it; a block longer than that page flows, and the
 *    part gets the page after it
 */
import { PT_PER_MM } from '../swiss-qr-graphic.js';
import { PAGE_HEIGHT, PAGE_WIDTH } from './model.js';
import type { SheetLineRow, SheetModel, SheetOp, SheetPage, SheetRef, SheetRow, SheetVat } from './model.js';
import { baseline, layoutPaymentPart, PART_HEIGHT } from './paymentPart.js';
import { printable, textWidth, wrap } from './text.js';
import { discountLabel } from '../discountOnPaper.js';
import { money, percent, quantity, sheetWords, slipWords, unitWord } from './words.js';

const LEFT = 48;
const RIGHT = PAGE_WIDTH - 48;
const WIDTH = RIGHT - LEFT;
const TOP = 42;
const SIZE = 9;
const LINE = 12;
/** Above and below the text of a table row. */
const PAD = 3.75;
const ROW = LINE + 2 * PAD;
const BLOCK_GAP = 7.5;
const DIM = 0.4;
const HAIR = 0.8;
const COLUMN_GAP = 7.5;
const RECIPIENT_X = 118 * PT_PER_MM;
const RECIPIENT_Y = 50 * PT_PER_MM;
const FOOT_SIZE = 7.5;
const FOOT_LINE = 9.5;
const FOOT_MARGIN = 24;
/** The logo fits in 60 x 15 mm above the sender's name, so that the recipient keeps the window of the envelope. */
const LOGO = { width: 60 * PT_PER_MM, height: 15 * PT_PER_MM, gap: 7.5 } as const;
/** The separation note above the payment part. */
const NOTE_HEIGHT = 12;

/** The printable area of a page, for the caller that checks it (the payment part runs to the page's edges). */
export const PRINTABLE = { left: LEFT, right: RIGHT, top: TOP, bottom: PAGE_HEIGHT - FOOT_MARGIN } as const;

interface Columns {
  position: { x: number };
  description: { x: number; width: number };
  /** From the description to the amount column: texts, heads, the lines below a name. */
  wide: { x: number; width: number };
  vat: { right: number } | null;
  quantity: { right: number };
  unit: { x: number; width: number };
  price: { right: number };
  /** D04.3a: only where a line has a discount and the paper gives it a column. */
  discount: { right: number } | null;
  amount: { right: number; left: number };
}

type Placed = Exclude<SheetRow, { kind: 'page_break' }> & { breakBefore: boolean };

/** Manual breaks become a flag on the row they stand before, moved in front of the heads they would leave alone. */
function withBreaks(rows: readonly SheetRow[]): { rows: Placed[]; breakAtEnd: boolean } {
  const out: Placed[] = [];
  let pending = false;
  for (const row of rows) {
    if (row.kind === 'page_break') {
      let head = out.length;
      while (head > 0 && out[head - 1]!.kind === 'group') head -= 1;
      if (head < out.length) out[head]!.breakBefore = true;
      else pending = true;
      continue;
    }
    out.push({ ...row, breakBefore: pending });
    pending = false;
  }
  return { rows: out, breakAtEnd: pending };
}

interface TextStyle {
  x: number;
  width: number;
  size: number;
  line: number;
  bold?: boolean;
  gray?: number;
  ref: SheetRef;
}

/** A line of a run whose lines differ in weight, colour or in what they belong to; `beside` draws what stands next to it. */
interface StyledLine {
  text: string;
  gray: number;
  ref: SheetRef;
  bold?: boolean;
  beside?: (base: number) => void;
}

/** A line of a block whose columns stand side by side: `at` is its distance from the top of the block. */
interface StackLine {
  at: number;
  x: number;
  line: number;
  size: number;
  text: string;
  ref: SheetRef;
  bold?: boolean;
  gray?: number;
  right?: boolean;
}

/** How many lines of a run have to stand together at its start: one line alone never stays behind on either page. */
const start = (lines: number): number => (lines <= 3 ? lines : 2);
/** A footer of more lines than this is no footer: it is set once, below the closing text, and never dropped. */
const FOOTER_LINES = 12;

class Flow {
  readonly pages: SheetOp[][] = [[]];
  y = TOP;
  /** Nothing of the document's flow stands on this page yet. */
  fresh = true;
  /** The table is open: a new page repeats its head and carries the sum. */
  table: { columns: Columns } | null = null;
  run = 0;
  amounts = 0;
  private ruledAt = -1;

  constructor(
    private readonly model: SheetModel,
    readonly bottom: number,
  ) {}

  get ops(): SheetOp[] {
    return this.pages[this.pages.length - 1]!;
  }

  /** The lowest point a block may reach: in the table the carry-over keeps its place. */
  get limit(): number {
    return this.table === null ? this.bottom : this.bottom - ROW;
  }

  text(x: number, y: number, size: number, value: string, ref: SheetRef, style: { bold?: boolean; gray?: number; right?: boolean } = {}): void {
    if (value === '') return;
    const bold = style.bold === true;
    const width = textWidth(value, size, bold);
    this.ops.push({ op: 'text', x: style.right === true ? x - width : x, y, size, bold, gray: style.gray ?? 0, text: value, width, ref });
  }

  rule(y: number, x1 = LEFT, x2 = RIGHT, thickness = 0.5, gray = HAIR): void {
    this.ops.push({ op: 'rule', x1, y1: y, x2, y2: y, thickness, gray });
    this.ruledAt = y;
  }

  newPage(): void {
    const table = this.table;
    const carry = table !== null && this.amounts > 0;
    if (carry) this.carryRow(table.columns, 'foot');
    this.pages.push([]);
    const w = sheetWords(this.model.locale);
    // What this page continues. The customer's name stands beside it where it fits whole; it is never cut.
    const title = printable([w.kind[this.model.kind], this.model.number ?? w.draft].join(' '));
    const named = printable([title, this.model.recipient[0] ?? ''].filter((t) => t !== '').join(' · ')).replace(/\n/g, ' ');
    this.text(LEFT, TOP + baseline(SIZE, LINE), SIZE, textWidth(named, SIZE) <= WIDTH ? named : title, { kind: 'running' }, { gray: DIM });
    this.y = TOP + LINE + 12;
    if (table !== null) {
      this.columnHead(table.columns);
      if (carry) this.carryRow(table.columns, 'top');
    }
    this.fresh = true;
  }

  private carryRow(c: Columns, field: 'foot' | 'top'): void {
    // A row that runs on ends here for this page: the line below it is drawn now.
    if (field === 'foot' && this.ruledAt !== this.y) this.rule(this.y);
    const base = this.y + PAD + baseline(SIZE, LINE);
    this.text(c.wide.x, base, SIZE, sheetWords(this.model.locale).carry, { kind: 'carry', field }, { gray: DIM });
    this.text(c.amount.right, base, SIZE, money(this.run), { kind: 'carry', field }, { right: true });
    this.y += ROW;
    if (field === 'top') this.rule(this.y);
  }

  columnHead(c: Columns): void {
    const w = sheetWords(this.model.locale);
    const base = this.y + PAD + baseline(SIZE, LINE);
    const ref: SheetRef = { kind: 'columns' };
    this.text(c.position.x, base, SIZE, w.position, ref, { gray: DIM });
    this.text(c.description.x, base, SIZE, w.description, ref, { gray: DIM });
    if (c.vat !== null) this.text(c.vat.right, base, SIZE, w.vat, ref, { gray: DIM, right: true });
    this.text(c.quantity.right, base, SIZE, w.quantity, ref, { gray: DIM, right: true });
    this.text(c.price.right, base, SIZE, w.price, ref, { gray: DIM, right: true });
    if (c.discount !== null) this.text(c.discount.right, base, SIZE, w.discount, ref, { gray: DIM, right: true });
    this.text(c.amount.right, base, SIZE, `${w.amount} ${this.model.currency}`, ref, { gray: DIM, right: true });
    this.y += ROW;
    this.rule(this.y, LEFT, RIGHT, 0.75, DIM);
  }

  /** Start a new page unless `height` fits here. */
  ensure(height: number): void {
    if (this.y + height > this.limit + 0.001 && !this.fresh) this.newPage();
  }

  /**
   * A run of lines that may continue on the next page. `lead` draws what stands beside the first line. Two lines at least
   * stay together on each side of a break. `after` is what has to stand below its last line on the same page (a head and
   * what it leads to).
   */
  lines(lines: readonly (string | StyledLine)[], style: TextStyle, pad: number, lead?: (base: number) => void, after = 0): void {
    let rest = [...lines];
    let first = true;
    while (rest.length > 0) {
      const room = Math.floor((this.limit - this.y - 2 * pad + 0.001) / style.line);
      let take = Math.min(room, rest.length);
      if (take < rest.length && rest.length - take < 2) take = rest.length - 2;
      const ends = this.y + 2 * pad + rest.length * style.line + after;
      if (take === rest.length && after > 0 && ends > this.limit + 0.001 && !(this.fresh && rest.length <= 3)) take = rest.length - 2;
      if (take < Math.min(2, rest.length) && !this.fresh) {
        this.newPage();
        if (this.table !== null && pad === 0) this.y += PAD;
        continue;
      }
      take = Math.max(1, take);
      const chunk = rest.slice(0, take);
      this.y += pad;
      chunk.forEach((t, i) => {
        const base = this.y + baseline(style.size, style.line);
        if (first && i === 0) lead?.(base);
        const line: StyledLine = typeof t === 'string' ? { text: t, gray: style.gray ?? 0, ref: style.ref } : t;
        this.text(style.x, base, style.size, line.text, line.ref, { bold: line.bold ?? style.bold === true, gray: line.gray });
        line.beside?.(base);
        this.y += style.line;
      });
      this.y += pad;
      this.fresh = false;
      first = false;
      rest = rest.slice(take);
      if (rest.length > 0) {
        this.newPage();
        // The table's head and carry-over end with a line: a text that runs on keeps the row's distance from it.
        if (this.table !== null && pad === 0) this.y += PAD;
      }
    }
  }

  /** A block of columns side by side; one longer than the page goes on over the next, each column in its place. */
  stack(lines: readonly StackLine[]): void {
    let shift = 0;
    const top = this.y;
    let end = top;
    for (const l of [...lines].sort((a, b) => a.at - b.at)) {
      if (top + l.at - shift + l.line > this.limit + 0.001 && !this.fresh) {
        this.newPage();
        shift = top + l.at - this.y;
        end = this.y;
      }
      const y = top + l.at - shift;
      this.text(l.x, y + baseline(l.size, l.line), l.size, l.text, l.ref, { bold: l.bold === true, gray: l.gray ?? 0, right: l.right === true });
      this.fresh = false;
      end = Math.max(end, y + l.line);
    }
    this.y = end;
  }

  /** A paragraph over the whole width with its space below. */
  paragraph(body: string, ref: SheetRef, style: { gray?: number } = {}): void {
    const text = printable(body).replace(/(?<!\n)\n+$/, '');
    if (text.trim() === '') return;
    this.lines(wrap(text, WIDTH, SIZE), { x: LEFT, width: WIDTH, size: SIZE, line: LINE, ref, ...style }, 0);
    this.y = Math.min(this.y + BLOCK_GAP, Math.max(this.y, this.bottom));
  }
}

const paragraphHeight = (body: string): number => {
  const text = printable(body).replace(/(?<!\n)\n+$/, '');
  return text.trim() === '' ? 0 : wrap(text, WIDTH, SIZE).length * LINE + BLOCK_GAP;
};

/** The name beside the figures, and the run over the whole width below it: description, item number, supply date. */
function lineTexts(row: SheetLineRow, model: SheetModel, c: Columns): { name: string[]; unit: string[]; below: StyledLine[] } {
  const w = sheetWords(model.locale);
  const text = printable(row.description).replace(/(?<!\n)\n+$/, '');
  const cut = text.indexOf('\n');
  const name = (cut < 0 ? text : text.slice(0, cut)) + (row.optional ? ` (${w.option})` : '');
  const run = (value: string, field: string, gray = 0): StyledLine[] => wrap(value, c.wide.width, SIZE).map((t) => ({ text: t, gray, ref: { kind: 'line', id: row.id, field } }));
  const names = wrap(name, c.description.width, SIZE);
  // A unit wider than its column runs on below itself in the same type, never smaller and never cut: the extent of the
  // supply is what MWSTG Art. 26 Abs. 2 lit. d asks for.
  const unit = wrap(printable(unitWord(row.unit, row.quantityMilli, model.locale)).replace(/\n/g, ' ').trim(), c.unit.width, SIZE);
  while (names.length < unit.length) names.push('');
  return {
    name: names,
    unit,
    below: [
      ...(cut < 0 ? [] : run(text.slice(cut + 1), 'description')),
      ...(row.itemNumber !== null ? run(`${w.itemNumber} ${printable(row.itemNumber)}`, 'item_number', DIM) : []),
      ...(row.supply !== null ? run(`${w.supply} ${row.supply}`, 'supply', DIM) : []),
    ],
  };
}

/** What the column says: «−10 %», «−50.00». */
const takenOff = (d: { percentBp: number | null; discountMinor: number }): string => `\u2212${d.percentBp === null ? money(d.discountMinor) : percent(d.percentBp)}`;
/** The unit price as the paper says it. */
const priceText = (l: SheetLineRow, w: ReturnType<typeof sheetWords>): string => (l.priceOpen ? w.priceOpen : `${l.priceAbout === true ? `${w.about} ` : ''}${money(l.unitPriceMinor)}`);
/** The amount beside the line: before its discount where that has its own row. */
const besideLine = (l: SheetLineRow): number => (l.discount?.as === 'row' ? l.amountMinor + l.discount.discountMinor : l.amountMinor);

/** The columns, as wide as their widest figure, so that no amount is ever cut or runs into its neighbour. */
function columnsOf(model: SheetModel): Columns {
  const w = sheetWords(model.locale);
  const lines = model.rows.filter((r): r is SheetLineRow => r.kind === 'line');
  const widest = (least: number, values: readonly string[], bold = false): number => Math.max(least, ...values.map((v) => textWidth(v, SIZE, bold)));
  let sum = 0;
  let peak = 0;
  for (const l of lines) {
    if (!l.optional) sum += l.amountMinor;
    peak = Math.max(peak, Math.abs(sum), Math.abs(besideLine(l)));
  }
  const amountWidth = widest(66, [`${w.amount} ${model.currency}`, `-${money(peak)}`], true);
  const priceWidth = widest(52, [w.price, ...lines.map((l) => priceText(l, w))]);
  const taken = lines.flatMap((l) => (l.discount?.as === 'column' ? [takenOff(l.discount)] : []));
  const discountWidth = taken.length > 0 ? widest(44, [w.discount, ...taken]) : 0;
  const units = [...new Set(lines.map((l) => printable(unitWord(l.unit, l.quantityMilli, model.locale))))];
  const unitWidth = Math.min(60, widest(28, units));
  const quantityWidth = widest(36, [w.quantity, ...lines.map((l) => quantity(l.quantityMilli))]);
  const mixed = new Set(model.vat.map((v) => `${v.kind}:${v.rateBp}`)).size > 1;
  const vatWidth = mixed ? widest(28, [w.vat, ...lines.map((l) => (l.rateBp === null ? '' : percent(l.rateBp)))]) : 0;
  const positionWidth = widest(16.5, [w.position, ...lines.map((l) => String(l.position))]);
  const amountLeft = RIGHT - amountWidth;
  const discountRight = amountLeft - COLUMN_GAP;
  const priceRight = taken.length > 0 ? discountRight - discountWidth - COLUMN_GAP : discountRight;
  const unitLeft = priceRight - priceWidth - COLUMN_GAP - unitWidth;
  const quantityRight = unitLeft - COLUMN_GAP;
  const vatRight = quantityRight - quantityWidth - COLUMN_GAP;
  const x = LEFT + positionWidth + COLUMN_GAP;
  return {
    position: { x: LEFT },
    description: { x, width: Math.max(60, (mixed ? vatRight - vatWidth - COLUMN_GAP : vatRight) - x) },
    wide: { x, width: amountLeft - COLUMN_GAP - x },
    vat: mixed ? { right: vatRight } : null,
    quantity: { right: quantityRight },
    unit: { x: unitLeft, width: unitWidth },
    price: { right: priceRight },
    discount: taken.length > 0 ? { right: discountRight } : null,
    amount: { right: RIGHT, left: amountLeft },
  };
}

function header(f: Flow, model: SheetModel): void {
  const w = sheetWords(model.locale);
  // The sender at the left, the VAT number and the contact at the right.
  let y = 0;
  let block: StackLine[] = [];
  const rightWidth = 170;
  const put = (lines: readonly string[], x: number, size: number, line: number, ref: SheetRef, style: { bold?: boolean; gray?: number; right?: boolean }): void => {
    for (const text of lines) {
      block.push({ at: y, x, line, size, text, ref, ...style });
      y += line;
    }
  };
  if (model.logo !== null) {
    const scale = Math.min(LOGO.width / model.logo.width, LOGO.height / model.logo.height);
    const height = model.logo.height * scale;
    f.ops.push({ op: 'image', x: LEFT, y: TOP, width: model.logo.width * scale, height, fileId: model.logo.fileId, ref: { kind: 'logo' } });
    y = height + LOGO.gap;
  }
  put(wrap(printable(model.sender.name), WIDTH - rightWidth - 18, 10.5, true), LEFT, 10.5, 13.5, { kind: 'sender' }, { bold: true });
  put(wrap(printable(model.sender.address.filter((a) => a !== '').join(', ')), WIDTH - rightWidth - 18, SIZE), LEFT, SIZE, LINE, { kind: 'sender' }, {});
  y = 0;
  put(model.sender.right.flatMap((t) => wrap(printable(t), rightWidth, SIZE)), RIGHT, SIZE, 13.5, { kind: 'sender' }, { gray: DIM, right: true });
  f.stack(block);
  // The recipient in the window of the envelope; below a sender's block that is longer than that, below it.
  f.y = f.pages.length === 1 ? Math.max(RECIPIENT_Y, f.y + 12) : f.y + 12;
  const top = f.y;
  const page = f.pages.length;
  y = 0;
  block = [];
  put(model.recipient.flatMap((t) => wrap(printable(t), RIGHT - RECIPIENT_X, SIZE)), RECIPIENT_X, SIZE, LINE, { kind: 'recipient' }, {});
  f.stack(block);
  f.y = (f.pages.length === page ? Math.max(f.y, top + 54) : f.y) + 21;

  const title = model.title !== null && model.title.trim() !== '' ? model.title : w.kind[model.kind];
  f.lines(wrap(printable(title), WIDTH, 13.5, true), { x: LEFT, width: WIDTH, size: 13.5, line: 18, bold: true, ref: { kind: 'title' } }, 0);
  f.y += 4.5;

  // The facts in one line where they fit, label dim, value beside it.
  let x = LEFT;
  let open = false;
  const nextLine = (): void => {
    if (!open) return;
    f.y += LINE;
    x = LEFT;
    open = false;
  };
  for (const fact of model.facts) {
    const label = printable(fact.label).replace(/\n/g, ' ');
    const value = printable(fact.value).replace(/\n/g, ' ').trim();
    if (value === '') continue;
    const lw = textWidth(`${label} `, SIZE);
    const vw = textWidth(value, SIZE);
    if (lw + vw > WIDTH) {
      nextLine();
      f.lines([label], { x: LEFT, width: WIDTH, size: SIZE, line: LINE, gray: DIM, ref: { kind: 'facts' } }, 0);
      f.lines(wrap(value, WIDTH, SIZE), { x: LEFT, width: WIDTH, size: SIZE, line: LINE, ref: { kind: 'facts' } }, 0);
      continue;
    }
    if (open && x + lw + vw > RIGHT) nextLine();
    if (!open) f.ensure(LINE);
    f.text(x, f.y + baseline(SIZE, LINE), SIZE, label, { kind: 'facts' }, { gray: DIM });
    f.text(x + lw, f.y + baseline(SIZE, LINE), SIZE, value, { kind: 'facts' });
    x += lw + vw + 12;
    open = true;
    f.fresh = false;
  }
  nextLine();
  f.y += BLOCK_GAP;
  if (model.intro !== null) f.paragraph(model.intro, { kind: 'intro' });
  for (const t of model.headTexts) f.paragraph(t.body, { kind: 'part', id: t.id });
}

function groupSums(rows: readonly Placed[]): Map<string, number> {
  const sums = new Map<string, number>();
  let open: string | null = null;
  for (const r of rows) {
    if (r.kind === 'group') {
      open = r.id;
      sums.set(open, 0);
    } else if (r.kind === 'line' && open !== null && !r.optional) sums.set(open, sums.get(open)! + r.amountMinor);
  }
  return sums;
}

function table(f: Flow, model: SheetModel, rows: readonly Placed[]): void {
  const w = sheetWords(model.locale);
  const c = columnsOf(model);
  const sums = groupSums(rows);
  const headWidth = c.wide.width;
  const headLines = (r: { label: string; reference: string | null }): { label: string[]; reference: string[] } => {
    const label = printable(r.label).replace(/\n/g, ' ');
    const reference = printable(r.reference ?? '').replace(/\n/g, ' ').trim();
    const beside = textWidth(`${label}  `, SIZE, true) + textWidth(reference, SIZE);
    return { label: wrap(label, headWidth, SIZE, true), reference: reference === '' ? [] : beside <= headWidth ? [reference] : wrap(reference, headWidth, SIZE) };
  };
  const headBeside = (h: { label: string[]; reference: string[] }): boolean =>
    h.label.length === 1 && h.reference.length === 1 && textWidth(`${h.label[0]}  `, SIZE, true) + textWidth(h.reference[0]!, SIZE) <= headWidth;
  const headHeight = (h: { label: string[]; reference: string[] }): number => 2 * PAD + (h.label.length + (headBeside(h) ? 0 : h.reference.length)) * LINE;
  const subtotalLines = (r: { label: string | null }): string[] =>
    wrap(r.label !== null && r.label.trim() !== '' ? printable(r.label).replace(/\n/g, ' ').trim() : w.subtotal, headWidth, SIZE);

  /** D04.3a: the row below the line that says what comes off, first of what stands below its name. */
  const withDiscountRow = (r: SheetLineRow, t: ReturnType<typeof lineTexts>): ReturnType<typeof lineTexts> => {
    const d = r.discount;
    if (d?.as !== 'row') return t;
    const gray = r.optional ? DIM : 0;
    const ref = (field: string): SheetRef => ({ kind: 'line', id: r.id, field });
    const row: StyledLine = {
      text: discountLabel(d, w, percent),
      gray,
      ref: ref('discount'),
      beside: (base) => f.text(c.amount.right, base, SIZE, `\u2212${money(d.discountMinor)}`, ref('discount_amount'), { right: true, gray }),
    };
    return { ...t, below: [row, ...t.below] };
  };
  // Every row is wrapped once, whoever asks first.
  const wrapped = new Map<string, ReturnType<typeof lineTexts>>();
  const lineOf = (r: SheetLineRow): ReturnType<typeof lineTexts> => {
    const known = wrapped.get(r.id) ?? withDiscountRow(r, lineTexts(r, model, c));
    wrapped.set(r.id, known);
    return known;
  };
  const textsOf = (r: { body: string }): string[] => wrap(printable(r.body).replace(/(?<!\n)\n+$/, ''), c.wide.width, SIZE);

  /** What has to stand together at the start of a row: a head with everything it leads to. */
  const least = (i: number): number => {
    const r = rows[i];
    if (r === undefined) return 0;
    if (r.kind === 'group') return headHeight(headLines(r)) + least(i + 1);
    if (r.kind === 'subtotal') return 2 * PAD + start(subtotalLines(r).length) * LINE;
    if (r.kind === 'text') return 2 * PAD + start(textsOf(r).length) * LINE;
    const t = lineOf(r);
    // The name goes with the first two lines below it (three when there are three: one would stand alone on the next page).
    return 2 * PAD + (t.name.length > 3 ? 2 : t.name.length + (t.below.length <= 3 ? t.below.length : 2)) * LINE;
  };

  if (rows[0]?.breakBefore === true && !f.fresh) f.newPage();
  if (f.y + ROW + least(0) + ROW > f.bottom && !f.fresh) f.newPage();
  f.columnHead(c);
  f.table = { columns: c };

  rows.forEach((r, i) => {
    if (i > 0 && r.breakBefore && !f.fresh) f.newPage();
    f.ensure(least(i));
    if (r.kind === 'group') {
      const h = headLines(r);
      const ref: SheetRef = { kind: 'part', id: r.id };
      const one = headBeside(h);
      const style = { x: c.wide.x, width: headWidth, size: SIZE, line: LINE, ref };
      const sum = (base: number): void => {
        f.text(c.amount.right, base, SIZE, money(sums.get(r.id) ?? 0), { ...ref, field: 'sum' }, { bold: true, right: true });
        if (one) f.text(c.wide.x + textWidth(`${h.label[0]!}  `, SIZE, true), base, SIZE, h.reference[0]!, ref, { gray: DIM });
      };
      f.lines(
        [
          ...h.label.map((text, k): StyledLine => ({ text, gray: 0, bold: true, ref, ...(k === 0 ? { beside: sum } : {}) })),
          ...(one ? [] : h.reference.map((text): StyledLine => ({ text, gray: DIM, ref }))),
        ],
        style,
        PAD,
        undefined,
        least(i + 1),
      );
    } else if (r.kind === 'subtotal') {
      const ref: SheetRef = { kind: 'part', id: r.id };
      const sum = (base: number): void => f.text(c.amount.right, base, SIZE, money(f.run), { ...ref, field: 'sum' }, { right: true });
      f.lines(
        subtotalLines(r).map((text, k): StyledLine => ({ text, gray: DIM, ref, ...(k === 0 ? { beside: sum } : {}) })),
        { x: c.wide.x, width: headWidth, size: SIZE, line: LINE, ref },
        PAD,
      );
    } else if (r.kind === 'text') {
      f.lines(textsOf(r), { x: c.wide.x, width: c.wide.width, size: SIZE, line: LINE, ref: { kind: 'part', id: r.id } }, PAD);
    } else {
      const t = lineOf(r);
      const ref = (field: string): SheetRef => ({ kind: 'line', id: r.id, field });
      const named = t.name.map((text, k): StyledLine => ({ text, gray: 0, ref: ref('description'), beside: (base) => f.text(c.unit.x, base, SIZE, t.unit[k] ?? '', ref('unit')) }));
      f.lines(named, { x: c.description.x, width: c.description.width, size: SIZE, line: LINE, ref: ref('description') }, PAD, (base) => {
        f.text(c.position.x, base, SIZE, String(r.position), ref('position'), { gray: DIM });
        if (c.vat !== null && r.rateBp !== null) f.text(c.vat.right, base, SIZE, percent(r.rateBp), ref('vat'), { right: true });
        f.text(c.quantity.right, base, SIZE, quantity(r.quantityMilli), ref('quantity'), { right: true });
        f.text(c.price.right, base, SIZE, priceText(r, w), ref('price'), { right: true, gray: r.priceOpen ? DIM : 0 });
        if (c.discount !== null && r.discount?.as === 'column') f.text(c.discount.right, base, SIZE, takenOff(r.discount), ref('discount'), { right: true, gray: r.optional ? DIM : 0 });
        if (!r.priceOpen) f.text(c.amount.right, base, SIZE, money(besideLine(r)), ref('amount'), { right: true, gray: r.optional ? DIM : 0 });
        if (!r.optional) f.run += r.amountMinor;
        f.amounts += 1;
      });
      if (t.below.length > 0) {
        f.y -= PAD; // it belongs to the name above it: no second gap
        f.lines(t.below, { x: c.wide.x, width: c.wide.width, size: SIZE, line: LINE, ref: ref('description') }, 0);
        f.y = Math.min(f.y + PAD, f.limit);
      }
    }
    f.rule(f.y);
  });
  f.table = null;
}

const vatLabel = (v: SheetVat, model: SheetModel): string => {
  const w = sheetWords(model.locale);
  return v.kind === 'output' ? `${w.vat} ${percent(v.rateBp)}` : v.reason != null ? printable(v.reason).replace(/\n/g, ' ') : w[v.kind];
};

interface TotalRow {
  label: string[];
  value: string;
  bold: boolean;
  gray: number;
  field: string;
}

/** The totals: net, one row per rate with its base, the total. A company that charges no VAT shows the total alone. */
function totalRows(model: SheetModel): { rows: TotalRow[]; left: number; height: number } {
  const w = sheetWords(model.locale);
  const rows: Omit<TotalRow, 'label'>[] = [];
  const labels: string[] = [];
  const add = (label: string, value: string, field: string, style: { bold?: boolean; gray?: number } = {}): void => {
    labels.push(label);
    rows.push({ value, field, bold: style.bold === true, gray: style.gray ?? 0 });
  };
  const speaks = model.vat.some((v) => v.kind !== 'none');
  if (speaks) {
    add(w.net, money(model.netMinor), 'net');
    for (const v of model.vat) add(`${vatLabel(v, model)}${model.vat.length > 1 ? ` ${w.on} ${money(v.netMinor)}` : ''}`, money(v.taxMinor), `vat:${v.kind}:${v.rateBp}`);
  }
  add(`${w.total} ${model.currency}`, money(model.totalMinor), 'total', { bold: true });
  const options = model.rows.flatMap((r) => (r.kind === 'line' && r.optional ? [r] : []));
  if (options.length > 0) {
    // Their amounts stand without the VAT they would cost, and the word says so.
    const net = options.some((r) => (r.rateBp ?? 0) > 0);
    add(net ? w.optionsNet : w.options, money(options.reduce((n, r) => n + r.amountMinor, 0)), net ? 'options:net' : 'options', { gray: DIM });
  }
  const valueWidth = Math.max(...rows.map((r) => textWidth(r.value, r.bold ? 10.5 : SIZE, r.bold)));
  const labelWidth = Math.min(WIDTH - valueWidth - 18, Math.max(200 - valueWidth, ...labels.map((l, i) => textWidth(l, rows[i]!.bold ? 10.5 : SIZE, rows[i]!.bold))));
  const full = rows.map((r, i) => ({ ...r, label: wrap(labels[i]!, labelWidth + 0.01, r.bold ? 10.5 : SIZE, r.bold) }));
  return { rows: full, left: RIGHT - valueWidth - 18 - labelWidth, height: 9 + full.reduce((n, r) => n + r.label.length * 13.5 + (r.bold ? 9 : 0), 0) + 12 };
}

function totals(f: Flow, model: SheetModel): void {
  const t = totalRows(model);
  f.ensure(t.height);
  f.y += 9;
  for (const r of t.rows) {
    const size = r.bold ? 10.5 : SIZE;
    if (r.bold) {
      if (t.rows[0] !== r) f.rule(f.y + 3, t.left, RIGHT, 0.75, DIM);
      f.y += 6;
    }
    r.label.forEach((label, i) => {
      // Only a block taller than a page breaks: `ensure` above has made room for every other one.
      f.ensure(13.5);
      const base = f.y + baseline(size, 13.5);
      f.text(t.left, base, size, label, { kind: 'totals', field: r.field }, { bold: r.bold, gray: r.gray });
      if (i === 0) f.text(RIGHT, base, size, r.value, { kind: 'totals', field: r.field }, { bold: r.bold, gray: r.gray, right: true });
      f.y += 13.5;
      f.fresh = false;
    });
    if (r.bold) f.y += 3;
  }
  f.y += 12;
  f.fresh = false;
}

export function layoutSheet(model: SheetModel): SheetPage[] {
  const w = sheetWords(model.locale);
  const all = model.footerLines.flatMap((l) => wrap(printable(l), WIDTH, FOOT_SIZE));
  const footer = all.length <= FOOTER_LINES ? all : [];
  const footHeight = 6 + footer.length * FOOT_LINE + FOOT_LINE;
  const pageBottom = PAGE_HEIGHT - FOOT_MARGIN - footHeight;
  const partTop = PAGE_HEIGHT - PART_HEIGHT;
  const partBottom = partTop - NOTE_HEIGHT - footHeight;

  const f = new Flow(model, pageBottom);
  header(f, model);
  const { rows, breakAtEnd } = withBreaks(model.rows);
  table(f, model, rows);
  if (breakAtEnd && !f.fresh) f.newPage();

  // The closing block goes to the page of the payment part when it fits above it.
  const closing = [
    ...model.footTexts.map((t) => ({ body: t.body, ref: { kind: 'part', id: t.id } as SheetRef })),
    ...(model.outro !== null ? [{ body: model.outro, ref: { kind: 'outro' } as SheetRef }] : []),
  ];
  const height = totalRows(model).height + closing.reduce((n, b) => n + paragraphHeight(b.body), 0) + (footer.length < all.length ? all.length * FOOT_LINE : 0);
  if (model.payment !== null && f.y + height > partBottom && height <= partBottom - (TOP + LINE + 12) && !f.fresh) f.newPage();
  totals(f, model);
  for (const b of closing) f.paragraph(b.body, b.ref);
  if (footer.length < all.length) f.lines(all, { x: LEFT, width: WIDTH, size: FOOT_SIZE, line: FOOT_LINE, gray: DIM, ref: { kind: 'footer' } }, 0);
  if (model.payment === null && model.paymentNote !== null) f.paragraph(model.paymentNote, { kind: 'payment_note' }, { gray: DIM });
  if (model.payment !== null && f.y - BLOCK_GAP > partBottom) f.newPage();

  const count = f.pages.length;
  const mark = model.cancelled ? w.cancelled : model.draft ? w.draft : null;
  return f.pages.map((ops, i) => {
    const last = i === count - 1;
    const out: SheetOp[] = [];
    if (mark !== null) {
      const size = 90;
      const word = printable(mark);
      out.push({ op: 'watermark', text: word, x: PAGE_WIDTH / 2, y: 360, size, width: textWidth(word, size, true), angle: 24, gray: 0.94 });
    }
    out.push(...ops);
    let y = (last && model.payment !== null ? partBottom : pageBottom) + 6;
    const foot = (x: number, value: string, kind: 'footer' | 'page_number', right = false): void => {
      if (value === '') return;
      const width = textWidth(value, FOOT_SIZE);
      out.push({ op: 'text', x: right ? x - width : x, y: y + baseline(FOOT_SIZE, FOOT_LINE), size: FOOT_SIZE, bold: false, gray: DIM, text: value, width, ref: { kind } });
    };
    for (const line of footer) {
      foot(LEFT, line, 'footer');
      y += FOOT_LINE;
    }
    const page = w.page(i + 1, count);
    // The company's name stands whole at the top of page one; it is repeated here where it fits whole, never cut.
    const name = printable(model.sender.name).replace(/\n/g, ' ');
    foot(LEFT, textWidth(name, FOOT_SIZE) <= WIDTH - textWidth(page, FOOT_SIZE) - 18 ? name : '', 'footer');
    foot(RIGHT, page, 'page_number', true);
    if (last && model.payment !== null) {
      const note = slipWords(model.locale).separate;
      const width = textWidth(note, 7);
      out.push({ op: 'text', x: (PAGE_WIDTH - width) / 2, y: partTop - 4, size: 7, bold: false, gray: 0, text: note, width, ref: { kind: 'separation' } });
      out.push(layoutPaymentPart(model.payment, model.locale, mark, 0, partTop));
    }
    return { number: i + 1, width: PAGE_WIDTH, height: PAGE_HEIGHT, ops: out };
  });
}
