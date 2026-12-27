/**
 * The unit of a Serie line, every case (`docs/planning/lane-rulings/serie-line-units-cut.md`): each stored line, each thing
 * a person does to it, units on and off, through the form's own functions and the real engine. What a cell must show is
 * worked out from the stored line and from the same article picked on a new line. Invented data.
 */
import { afterAll, describe, expect, it } from 'vitest';

import { engineBook, type EngineBook, type Row } from '../Documents/page/draftHarness';
import type { PickerItem } from '../Documents/ItemPicker';
import de from './messages.de-CH.json';
import en from './messages.en.json';
import type { ScheduleLineDto } from './Recurring';
import type { EditorLine } from './RecurringEditor';
import { asForm, oneOffAsForm, pickedLine, serieLines, unitsToSay } from './serieLine';

interface World {
  book: EngineBook;
  items: Record<'A' | 'B' | 'C' | 'D', PickerItem>;
  catalog: { id: string; unit?: string | null }[];
}

/** A is the article of the stored lines, sold in boxes of 12; B is sold by the piece, C in boxes of 6, D has no unit. */
function world(): World {
  const book = engineBook();
  book.must('settings_set', { key: 'items.units', value: 'on' });
  const boxed = (name: string, price: number, num: number) => {
    const itemId = book.item(name, price, { unit: 'piece' });
    book.must('item_unit_set', { itemId, unit: 'box', num, den: 1 });
    book.must('update_item', { itemId, patch: { unitSales: 'box' } });
    return itemId;
  };
  const ids = { A: boxed('Sirup', 1000, 12), B: book.item('Kabel', 700, { unit: 'piece' }), C: boxed('Wein', 2000, 6), D: book.item('Anfahrt', 5000) };
  const catalog = book.must('list_items', {}).items as World['catalog'];
  const pick = (id: string) => ({ ...(catalog.find((i) => i.id === id) as object), defaultTaxCode: 'UST81' }) as unknown as PickerItem;
  return { book, catalog, items: { A: pick(ids.A), B: pick(ids.B), C: pick(ids.C), D: pick(ids.D) } };
}

const units = (w: World, value: 'on' | 'off') => w.book.must('settings_set', { key: 'items.units', value });
const answer = async (w: World, verb: string, input: Row): Promise<Row> => (await w.book.transport(verb, input)).body as Row;

/** What the form sends for its lines. */
async function said(w: World, lines: EditorLine[], stored: boolean) {
  return serieLines(lines, {
    catalog: w.catalog,
    units: await unitsToSay(lines, w.catalog, (itemId) => answer(w, 'item_unit_list', { itemId })),
    fallbackDescription: 'Wartung',
    stored,
  });
}

const HEAD = { interval: 'monthly', anchorDate: '2099-01-01', name: 'Wartung' };
let key = 0;
const create = (w: World, lines: Row[]) => w.book.must('create_recurring_schedule', { ...HEAD, contactId: w.book.contactId, lines }).schedule as Row & { lines: ScheduleLineDto[]; nextOnly?: ScheduleLineDto[] };
const read = (w: World, id: unknown) => (w.book.must('list_recurring_schedules').schedules as Row[]).find((s) => s.id === id) as ReturnType<typeof create>;
const raw = (w: World, id: unknown) => JSON.stringify(w.book.row('SELECT * FROM recurring_schedule WHERE id = ?', id as string));

const BLANK: EditorLine = { description: '', quantity: '1', unitPrice: '', taxCode: '', lineId: null };
const pick = (line: EditorLine, item: PickerItem): EditorLine => ({ ...line, ...pickedLine(line, item) });
const priced = (line: EditorLine, unitPrice: string): EditorLine => ({ ...line, unitPrice, fill: false });

type Act = (line: EditorLine, w: World) => EditorLine;
const ACTS: Record<string, Act> = {
  'A1 text': (l) => ({ ...l, description: `${l.description} neu` }),
  'A2 quantity 1': (l) => ({ ...l, quantity: '1' }),
  'A3 price': (l) => ({ ...l, unitPrice: '15.00' }),
  'A4 unit emptied': (l) => ({ ...l, unit: '' }),
  'A5 unit box': (l) => ({ ...l, unit: 'box' }),
  'A6 same': (l, w) => pick(l, w.items.A),
  'A7 same, emptied': (l, w) => ({ ...pick(l, w.items.A), unit: '' }),
  'A8 same, box': (l, w) => ({ ...pick(l, w.items.A), unit: ' box ' }),
  'A9 by the piece': (l, w) => pick(l, w.items.B),
  'A10 in boxes': (l, w) => pick(l, w.items.C),
  'A11 without a unit': (l, w) => pick(l, w.items.D),
  'A12 in boxes, piece': (l, w) => ({ ...pick(l, w.items.C), unit: 'piece' }),
  'A13 same, quantity 1': (l, w) => ({ ...pick(l, w.items.A), quantity: '1' }),
  'A14 same, priced': (l, w) => priced(pick(l, w.items.A), '33.00'),
  'A14 another, priced': (l, w) => priced(pick(l, w.items.C), '33.00'),
  'A15 another, then the same': (l, w) => pick(pick(l, w.items.C), w.items.A),
  'A16 in boxes, box': (l, w) => ({ ...pick(l, w.items.C), unit: 'box' }),
};
const ANOTHER = ['A9', 'A10', 'A11', 'A12', 'A14 another', 'A16'];

interface State {
  /** The setting the line was stored under, and the one it is edited under. */
  made: 'on' | 'off';
  now: 'on' | 'off';
  item?: true;
  unit?: 'Std' | 'box' | 'Karton';
  noId?: true | undefined;
  /** The box holds 10 by now. */
  changed?: true;
}
const both = (name: string, of: Omit<State, 'made' | 'now'>): [string, State][] => [[`${name}, units on`, { ...of, made: 'on', now: 'on' }], [`${name}, units off`, { ...of, made: 'off', now: 'off' }]];
const STATES: [string, State][] = [
  ...both('S1 text', {}),
  ...both('S1 text in Std', { unit: 'Std' }),
  ...both('S2 stock unit', { item: true }),
  ['S3 boxes, units on', { made: 'on', now: 'on', item: true, unit: 'box' }],
  ['S3 boxes, units off since', { made: 'on', now: 'off', item: true, unit: 'box' }],
  ...both('S4 Karton', { item: true, unit: 'Karton' }),
  ...both('S5 stock unit, no id', { item: true, noId: true }),
  ['S5 boxes, no id, units on', { made: 'on', now: 'on', item: true, unit: 'box', noId: true }],
  ['S5 boxes, no id, units off', { made: 'on', now: 'off', item: true, unit: 'box', noId: true }],
  ...both('S5 Karton, no id', { item: true, unit: 'Karton', noId: true }),
  ['S6 boxes, 10 in a box since', { made: 'on', now: 'on', item: true, unit: 'box', changed: true }],
  ['S6 boxes, no id, 10 in a box since', { made: 'on', now: 'on', item: true, unit: 'box', changed: true, noId: true }],
  ['S7 text box, units on since', { made: 'off', now: 'on', item: true, unit: 'box' }],
  ['S7 text box, no id, units on since', { made: 'off', now: 'on', item: true, unit: 'box', noId: true }],
];
const DISCOUNTS: [string, Row][] = [['10 %', { percentBp: 1000 }], ['10.00', { amountMinor: 1000 }]];

/** A unit that is the stock unit's name and no unit are the same thing. */
const shape = (line: ScheduleLineDto) => ({
  itemId: line.itemId ?? null,
  unit: line.unit === undefined || line.unit === null || (line.unit === 'piece' && line.unitNum === undefined) ? null : line.unit,
  factor: line.unitNum === undefined || line.unitNum === null ? null : `${line.unitNum}/${line.unitDen}`,
  price: line.unitPriceMinor,
  quantity: line.quantityMilli ?? 1000,
});

const stamped = (s: State) => s.made === 'on' && s.unit === 'box';
const storedLine = (w: World, s: State, discount: Row | null): Row => ({
  description: s.item ? 'Sirup' : 'Montage',
  quantityMilli: 3000,
  unitPriceMinor: stamped(s) ? 12000 : 1000,
  taxCode: 'UST81',
  ...(s.item ? { itemId: w.items.A.id } : {}),
  ...(stamped(s) ? { unit: 'box', unitNum: 12, unitDen: 1 } : s.unit !== undefined ? { unit: s.unit } : s.item && s.made === 'on' ? { unit: 'piece', unitNum: 1, unitDen: 1 } : {}),
  ...(discount !== null ? { discount } : {}),
});

/** A Serie with this line in the given field, under the setting of the state. */
function stand(w: World, s: State, discount: Row | null, field: 'lines' | 'nextOnly' = 'lines') {
  units(w, s.made);
  const line = storedLine(w, s, s.noId && field === 'lines' ? null : discount); // a regular line with a discount always has its id
  const made = create(w, field === 'lines' ? [line] : [{ description: 'Pauschale', quantityMilli: 1000, unitPriceMinor: 100, taxCode: 'UST81' }]);
  if (field === 'nextOnly') w.book.must('update_recurring_schedule', { scheduleId: made.id, patch: {}, nextOnly: [line] });
  if (s.noId) {
    const column = field === 'lines' ? 'lines_json' : 'next_only';
    const kept = JSON.parse((w.book.row(`SELECT ${column} AS v FROM recurring_schedule WHERE id = ?`, made.id as string) as { v: string }).v) as Row[];
    w.book.plant(`UPDATE recurring_schedule SET ${column} = ? WHERE id = ?`, JSON.stringify(kept.map(({ id: _id, ...rest }) => rest)), made.id as string);
  }
  units(w, s.now);
  return read(w, made.id);
}

/** The refusals the paper allows, by name. */
function mayRefuse(s: State, act: string, fixed: boolean): string[] {
  const out: string[] = [];
  const same = /^A(6|8|13|15) /.test(act);
  const saysBox = !ANOTHER.some((a) => act.startsWith(a)) && !/^A(4|7) /.test(act);
  if (stamped(s) && s.now === 'off') out.push(...(s.noId ? (saysBox ? ['unit_factor_invalid'] : []) : same ? ['setting_off'] : []));
  if (stamped(s) && s.noId && s.changed && saysBox) out.push('unit_factor_changed');
  if (fixed) out.push('discount_above_line');
  return out;
}

const worded = (code: string) => {
  expect((de.recurring.error as Record<string, unknown>)[code], `${code} has German words`).toBeTypeOf('string');
  expect((en.recurring.error as Record<string, unknown>)[code], `${code} has English words`).toBeTypeOf('string');
};

/** The unit, the factor and the price of the article A in a unit, as the book has them. */
const inUnit = (unit: string | null, num?: number) => ({ unit, factor: num === undefined ? null : `${num}/1`, price: 1000 * (num ?? 1) });

/** What a cell that changes nothing about the article must show. */
function expected(s: State, act: string, was: ReturnType<typeof shape>): Partial<ReturnType<typeof shape>> {
  const a = act.split(' ')[0] as string;
  const keepsText = s.item === true && s.unit !== undefined && !stamped(s) && !s.noId && s.now === 'on'; // rule L1
  const live = s.changed ? 10 : 12;
  // A text without an id whose name the article knows by now takes its factor.
  const asWas = s.noId && s.unit === 'box' && !stamped(s) && s.now === 'on' ? { unit: 'box', factor: `${live}/1` } : { unit: was.unit, factor: was.factor };
  if (a === 'A1') return { ...was, ...asWas };
  if (a === 'A2') return { ...was, ...asWas, quantity: 1000 };
  if (a === 'A3') return { ...was, ...asWas, price: 1500 };
  if (a === 'A14') return { ...was, ...asWas, price: 3300 };
  const box = (): { unit: string; factor: string | null } =>
    stamped(s) ? { unit: 'box', factor: '12/1' } : s.item && s.now === 'on' && !(keepsText && s.unit === 'box') ? { unit: 'box', factor: `${live}/1` } : { unit: 'box', factor: null };
  if (a === 'A4') return { ...was, ...(keepsText ? {} : { unit: null, factor: null }) };
  if (a === 'A5') return { ...was, ...box() };
  const unit = a === 'A7' ? (keepsText ? { unit: was.unit, factor: null } : { unit: null, factor: null }) : a === 'A8' ? box() : asWas;
  // A line without an id and without a unit is priced as a new line: the article is sold in boxes.
  const fresh = s.noId === true && s.unit === undefined && s.now === 'on' && a !== 'A8' ? { unit: 'box', factor: `${live}/1` } : unit;
  const num = fresh.factor === null ? undefined : Number(fresh.factor.split('/')[0]);
  return { ...was, ...inUnit(fresh.unit, num), quantity: a === 'A13' ? 1000 : was.quantity };
}

/** What another article comes in, by the book: a unit the person typed on a line without an article stays. */
function ofAnother(s: State, act: string): Partial<ReturnType<typeof shape>> {
  const on = s.now === 'on';
  if (act === 'A12 in boxes, piece') return { unit: null, factor: null, price: 2000 };
  if (act === 'A16 in boxes, box') return on ? { unit: 'box', factor: '6/1', price: 12000 } : { unit: 'box', factor: null, price: 2000 };
  const typed = s.item ? null : s.unit ?? null;
  if (act.startsWith('A14')) return { unit: typed, factor: null, price: 3300 };
  if (act.startsWith('A10') && on && typed === null) return { unit: 'box', factor: '6/1', price: 12000 };
  return { unit: typed, factor: null, price: act.startsWith('A9') ? 700 : act.startsWith('A10') ? 2000 : 5000 };
}

const counted = { cells: 0, refused: 0 };
afterAll(() => {
  // The grid stands on its whole width: a state or an action that falls out of it is seen here.
  expect(counted.cells).toBeGreaterThan(500);
  expect(counted.refused).toBeGreaterThan(10);
});

describe('the line of a Serie', () => {
  for (const [name, s] of STATES) {
    it(name, async () => {
      const w = world();
      for (const [off, discount] of DISCOUNTS) {
        if (s.noId && off !== '10 %') continue;
        for (const [act, does] of Object.entries(ACTS)) {
          if (!s.item && /^A(6|7|8|13|14 same|15) ?/.test(act)) continue;
          const where = `${name} · ${act} · ${off}`;
          const cell = s.changed ? world() : w;
          const serie = stand(cell, s, discount);
          if (s.changed) cell.book.must('item_unit_set', { itemId: cell.items.A.id, unit: 'box', num: 10, den: 1, reason: 'Neue Packung' });
          const line = serie.lines[0] as ScheduleLineDto;
          const was = shape(line);
          const before = raw(cell, serie.id);
          const form = does(asForm(line), cell);
          const got = await answer(cell, 'update_recurring_schedule', { scheduleId: serie.id, patch: { lines: await said(cell, [form], true) }, idempotencyKey: `g${++key}` });
          counted.cells += 1;
          if (got.ok !== true) {
            counted.refused += 1;
            expect(mayRefuse(s, act, off === '10.00' && s.noId !== true), `${where}: ${JSON.stringify(got)}`).toContain(got.error);
            worded(got.error as string);
            expect(raw(cell, serie.id), `${where}: nothing is stored`).toBe(before);
            continue;
          }
          const after = read(cell, serie.id).lines[0] as ScheduleLineDto;
          const another = ANOTHER.some((a) => act.startsWith(a));
          if (another) {
            const fresh = create(cell, await said(cell, [does({ ...BLANK, quantity: form.quantity, ...(s.item || s.unit === undefined ? {} : { unit: s.unit }) }, cell)], false));
            expect(shape(after), where).toEqual(shape(fresh.lines[0] as ScheduleLineDto));
            expect(shape(after), where).toMatchObject(ofAnother(s, act));
          } else {
            expect(shape(after), where).toEqual(expected(s, act, was));
          }
          expect(after.discount, `${where}: the discount`).toEqual(another || s.noId ? undefined : line.discount);
          expect(after.taxCode, where).toBe('UST81');
          if (!act.startsWith('A1 ') && !/^A(6|7|8|9|1\d)/.test(act)) expect(after.description, where).toBe(line.description);
        }
      }
    }, 120_000);
  }

  it('an article that is archived since: its emptied box is the stock unit', async () => {
    const w = world();
    const serie = stand(w, { made: 'on', now: 'on', item: true, unit: 'box' }, { percentBp: 1000 });
    const gone = { ...w, catalog: w.catalog.filter((i) => i.id !== w.items.A.id) };
    const lines = await said(gone, [{ ...asForm(serie.lines[0] as ScheduleLineDto), unit: '' }], true);
    w.book.must('update_recurring_schedule', { scheduleId: serie.id, patch: { lines } });
    expect(shape(read(w, serie.id).lines[0] as ScheduleLineDto)).toMatchObject({ unit: null, factor: null, price: 12000 });
  });

  it('a planned change and an introductory price store the line as a change of today does', async () => {
    for (const how of ['effectiveFrom', 'introductory'] as const) {
      const w = world();
      const serie = stand(w, { made: 'on', now: 'on', item: true }, { percentBp: 1000 });
      const lines = await said(w, [pick(asForm(serie.lines[0] as ScheduleLineDto), w.items.C)], true);
      w.book.must('update_recurring_schedule', { scheduleId: serie.id, ...(how === 'effectiveFrom' ? { patch: { lines }, effectiveFrom: '2099-03-01' } : { patch: {}, introductory: { periods: 2, lines } }) });
      const row = w.book.row('SELECT lines_json, pending_change FROM recurring_schedule WHERE id = ?', serie.id as string) as { lines_json: string; pending_change: string };
      const written = (how === 'effectiveFrom' ? (JSON.parse(row.pending_change) as { lines: ScheduleLineDto[] }).lines : (JSON.parse(row.lines_json) as ScheduleLineDto[]))[0] as ScheduleLineDto;
      expect(shape(written), how).toMatchObject({ itemId: w.items.C.id, unit: 'box', factor: '6/1', price: 12000 });
      expect(written.discount, how).toBeUndefined();
    }
  });
});

describe('a one-off line', () => {
  // US-A12.10: every one-off line is read under an id, also one stored without, so what it holds stays as with any named line.
  for (const [name, state] of STATES) {
    const s: State = { ...state, noId: undefined };
    it(name, async () => {
      for (const [act, does] of Object.entries(ACTS).slice(0, 3)) {
        const w = world();
        const serie = stand(w, state, { percentBp: 1000 }, 'nextOnly');
        if (s.changed) w.book.must('item_unit_set', { itemId: w.items.A.id, unit: 'box', num: 10, den: 1, reason: 'Neue Packung' });
        const line = (serie.nextOnly as ScheduleLineDto[])[0] as ScheduleLineDto;
        const before = raw(w, serie.id);
        const got = await answer(w, 'update_recurring_schedule', { scheduleId: serie.id, patch: {}, nextOnly: await said(w, [does(oneOffAsForm(line), w)], true), idempotencyKey: `g${++key}` });
        counted.cells += 1;
        if (got.ok !== true) {
          expect(mayRefuse(s, act, false), `${name} · ${act}: ${JSON.stringify(got)}`).toContain(got.error);
          worded(got.error as string);
          expect(raw(w, serie.id)).toBe(before);
          continue;
        }
        const after = (read(w, serie.id).nextOnly as ScheduleLineDto[])[0] as ScheduleLineDto;
        expect(shape(after), `${name} · ${act}`).toEqual(expected(s, act, shape(line)));
        expect(after.discount, `${name} · ${act}`).toEqual(line.discount);
      }
    }, 60_000);
  }
});
