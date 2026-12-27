/**
 * US-A07.34: the cells of the guard table, first version, written by the critic of the frame (build 1). Every figure is worked out by
 * hand from the stories (US-A06.11, US-A07.22 to US-A07.26, US-A07.45) and never read off the engine. Invented data only.
 *
 * One sale of 1'000.00 net with `UST81`, or one bill of 1'000.00 net with `VST-M`, on the first day; the event on the second one. A cell is
 * what the return of the period of the EVENT shows for it, as { Ziffer: [base, tax] } in Rappen, or the code that refuses.
 */

/** What the table does not run yet. The count may fall and never rise: a new event or method owes its row here or a cell. */
export const OWED_COLUMNS = ['Pauschal (US-A05.16)', 'start of the duty (US-A05.14)', 'end of the duty (US-A07.27)', 'filed before the repair (US-A07.34)'];
export const OWED_EVENTS = [
  'recovery of a write-off', 'Skonto on two codes', 'move of account', 're-map of an activity', 'advance invoice', 'item account before issue', 'tax correction',
  'bill correction', 'supplier return', 'expense reversal', 'asset reversal', 'reclass of a bill', 'cash desk refund', 'undo', 'payment taken back',
  'series run', 'refund in a payout', 'netting of an Anzahlung', 'imported open item',
];
export const OWED_MAX = 23;

/** The first day, the day of the event, and the period that is read. */
export const CHANGES = {
  none: { first: '2026-02-10', second: '2026-08-10' },
  approval: { first: '2026-05-10', second: '2026-08-10' },
  'effektiv to saldo': { first: '2025-11-10', second: '2026-02-10' },
  'saldo to effektiv': { first: '2025-11-10', second: '2026-02-10' },
  'rate 2024': { first: '2023-12-10', second: '2024-01-16' },
};
export const WORLDS = ['effektiv', 'saldo, one activity', 'saldo, two activities', 'not liable'];
export const EVENTS = ['reverse', 'credit note', 'Skonto', 'write-off', 'late invoice', 'move of code', 'supplier credit', 'void of a bill'];

/** 200, 299 and the Ziffer of the tax: what taking `base` with `tax` off a sale shows. */
const sale = (code, base, tax) => ({ 200: [base, 0], 299: [base, 0], [code]: [base, tax] });
const is = (expected, todo, since = 0) => ({ expected, since, ...(todo ? { todo } : {}) });
const no = (reason) => ({ entfaellt: reason });
const same = (events, cell) => Object.fromEntries(events.map((e) => [e, cell]));
const SALES = EVENTS.slice(0, 5);
const PURCHASES = EVENTS.slice(5);

const NO_INPUT = same(PURCHASES, no('no input tax is deducted under a flat rate (MWSTG Art. 37)'));
const ONE_METHOD = (why) => same(EVENTS, no(why));
/** Asked at the payment, for a Skonto as for a write-off (US-A06.11). */
const ASKED = { Skonto: is('skonto_vat_needs_decision'), 'write-off': is('write_off_vat_needs_decision') };
const OPEN = 'lines_across_change_open';
/** A bill of the Saldo time carried its tax as cost: nothing was deducted, nothing comes back («the other direction is clean», US-A07.26). */
const CLEAN = same(PURCHASES, is({}));
const NOT_LIABLE = 'needs_vat_config';

// 1'081.00 gross; Skonto 20.00 net (21.62 gross); write-off 50.00 gross. 2023: 1'077.00 gross, 21.54, 50.00.
export const CELLS = {
  effektiv: {
    none: {
      reverse: is(sale(303, -100000, -8100)),
      'credit note': is(sale(303, -100000, -8100)),
      Skonto: is(sale(303, -2000, -162)),
      'write-off': is(sale(303, -4625, -375)), // 50.00 / 1.081
      'late invoice': is(sale(303, 100000, 8100)),
      'move of code': is({ 400: [-100000, -8100], 405: [100000, 8100] }),
      'supplier credit': is({ 400: [-100000, -8100] }),
      'void of a bill': is({ 400: [-100000, -8100] }),
    },
    approval: ONE_METHOD('an approval is a word of the Saldosteuersatz'),
    'effektiv to saldo': {
      reverse: is(OPEN, 'US-A07.23 (V3a)'),
      'credit note': is(OPEN, 'US-A07.24 (V3b)'),
      ...ASKED,
      'late invoice': is(OPEN, 'US-A07.25 (N2)'),
      ...same(PURCHASES, is(OPEN, 'US-A07.26 (N4)')),
    },
    'saldo to effektiv': ONE_METHOD('the book of this row starts effektiv'),
    'rate 2024': {
      reverse: is(sale(302, -100000, -7700)),
      'credit note': is(sale(302, -100000, -7700)),
      Skonto: is(sale(302, -2000, -154)),
      'write-off': is(sale(302, -4643, -357)), // 50.00 / 1.077
      'late invoice': is(sale(302, 100000, 7700)),
      'move of code': is({ 400: [-100000, -7700], 405: [100000, 7700] }),
      'supplier credit': is({ 400: [-100000, -7700] }),
      'void of a bill': is({ 400: [-100000, -7700] }),
    },
  },
  'saldo, one activity': {
    none: { // 6,2 %
      reverse: is(sale(323, -108100, -6702)),
      'credit note': is(sale(323, -108100, -6702)),
      Skonto: is(sale(323, -2162, -134)),
      'write-off': is(sale(323, -5000, -310)),
      'late invoice': is(sale(323, 108100, 6702)),
      ...NO_INPUT,
    },
    approval: { // 6,2 % up to 30.06.2026, 5,3 % after
      reverse: is(OPEN, 'US-A07.22 (V2)'),
      'credit note': is(OPEN, 'US-A07.22 (V2)'),
      ...ASKED,
      'late invoice': is(OPEN, 'US-A07.45 (N35)'),
      ...NO_INPUT,
    },
    'effektiv to saldo': ONE_METHOD('the book of this row starts under Saldo'),
    'saldo to effektiv': {
      reverse: is(OPEN, 'US-A07.23 (V3a)'),
      'credit note': is(OPEN, 'US-A07.24 (V3b)'),
      ...ASKED,
      'late invoice': is(OPEN, 'US-A07.25 (N2)'),
      ...CLEAN,
    },
    'rate 2024': { // 5,9 % in 2023, 6,2 % from 2024
      reverse: is(sale(322, -107700, -6354), 'US-A07.22 (N7)'),
      'credit note': is(sale(322, -107700, -6354), 'US-A07.22 (N7)'),
      ...ASKED,
      'late invoice': is(sale(322, 107700, 6354), 'US-A07.45 (N35)'),
      ...NO_INPUT,
    },
  },
  'saldo, two activities': {
    none: { // the sale is Reparatur, 5,3 %; the other activity is Handel, 2,1 %
      reverse: is(sale(323, -108100, -5729)),
      'credit note': is(sale(323, -108100, -5729)),
      Skonto: is(sale(323, -2162, -115)),
      'write-off': is(sale(323, -5000, -265)),
      'late invoice': is(sale(323, 108100, 5729)),
      ...NO_INPUT,
    },
    approval: { // Reparatur 5,3 % up to 30.06.2026, 3,7 % after
      reverse: is(OPEN, 'US-A07.22 (V2)'),
      'credit note': is(OPEN, 'US-A07.22 (V2)'),
      ...ASKED,
      'late invoice': is(OPEN, 'US-A07.45 (N35)'),
      ...NO_INPUT,
    },
    'effektiv to saldo': ONE_METHOD('the book of this row starts under Saldo'),
    'saldo to effektiv': {
      reverse: is(OPEN, 'US-A07.23 (V3a)'),
      'credit note': is(OPEN, 'US-A07.24 (V3b)'),
      ...ASKED,
      'late invoice': is(OPEN, 'US-A07.25 (N2)'),
      ...CLEAN,
    },
    'rate 2024': { // Reparatur 5,1 % in 2023, 5,3 % from 2024
      reverse: is(sale(322, -107700, -5493), 'US-A07.22 (N7)'),
      'credit note': is(sale(322, -107700, -5493), 'US-A07.22 (N7)'),
      ...ASKED,
      'late invoice': is(sale(322, 107700, 5493), 'US-A07.45 (N35)'),
      ...NO_INPUT,
    },
  },
  'not liable': {
    none: { ...same(EVENTS, is(NOT_LIABLE)), 'move of code': no('a book outside the duty deducts no input tax, so no code moves') },
    ...Object.fromEntries(Object.keys(CHANGES).slice(1).map((c) => [c, ONE_METHOD(c === 'rate 2024' ? 'no VAT is charged, so no rate changes' : 'a book without a method changes none')])),
  },
};
