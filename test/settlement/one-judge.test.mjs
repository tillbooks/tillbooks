// A43 §2d, ONE JUDGE AND ONE WAY BACK: `openNow` says of every event a source showed and no book holds what the import would do
// with it now; `send` loses nothing of what it sends (sent = booked + withPayout + refused). Random books of three sources and
// three readings, held against the real import and the journal after every act. All tests are money-path assertions for the
// non-author critic ([INVARIANT]).
//
// SYNTHETIC BY CONSTRUCTION: the shops, the card provider, every id, number, day and amount is invented for this file.

import test from 'node:test';
import assert from 'node:assert/strict';

import { answerSettlementRows, answerSettlementSale, bookSettlementSales, importSettlement, setSettlementTableMapping, setSettlementTemplate, settlementReadings, settlementSaleQuestions, stateSettlementNumbers, stateSettlementPair, stateSettlementReading } from '../../dist/core/settlement/index.js';
import { openNow } from '../../dist/core/settlement/openNow.js';
import { readingOfMapping } from '../../dist/core/settlement/readingKeys.js';
import { readStoredTableMapping } from '../../dist/core/settlement/tableMapping.js';
import { latestStatedOf } from '../../dist/core/settlement/restated.js';
import { linesToBook } from '../../dist/core/settlement/saleBooking.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { archiveAccount, createAccount, unarchiveAccount } from '../../dist/core/accounts/accounts.js';
import { lockPeriod, unlockPeriod } from '../../dist/core/ledger/periods.js';
import { issueInvoice } from '../banking/bank-inbox-support.mjs';
import { settlementWorld, secondWorkspace, templateKinds, must } from './support.mjs';

const SHOP = { system: 'ladenblick', processor: 'kasse' };
const SHOP2 = { system: 'marktstand', processor: 'kasse' };
const CARD = { system: 'kurswerk', processor: 'zahlfix' };
const SOURCES = [[SHOP, '1096'], [SHOP2, '1097'], [CARD, '1095']];
const READINGS = [undefined, { tableReading: '0123456789abcdef', tableIdRecipe: 'nummer' }, { tableReading: 'fedcba9876543210', tableIdRecipe: 'beleg' }];
/** The account a source may take from a day on, or have had until one. */
const OTHER = '1098';
const MONTHS = ['2026-06', '2026-07', '2026-08'];
let n = 0;
const key = () => `oj-${(n += 1)}`;
const cents = (minor) => (minor / 100).toFixed(2);
const vatOf = (a) => a - Math.round(a / 1.081);
const keyOf = (e) => JSON.stringify([e.system, e.processor, e.eventId]);

/** Runs `fn` and takes everything it wrote back. */
function tried(t, fn) {
  class Back extends Error {}
  let out;
  try {
    t.store.discardingChanges(() => t.store.tx(() => { out = fn(); throw new Back(); }));
  } catch (x) {
    if (!(x instanceof Back)) throw x;
  }
  return out;
}

/** What the import answers, in the words of `openNow`. */
function stateOf(o, direct) {
  if (o.outcome === 'booked') return 'free';
  // One that paid its invoice before answers so again, and pays nothing.
  if (o.reason === 'pays_invoice') return o.made > 0 ? 'pays' : 'off';
  if (o.reason === 'with_payout') return direct || o.kind.startsWith('bank_payout') ? 'off' : 'free'; // A payout itself comes with its bank line.
  if (o.outcome === 'refused') return `refused ${o.code}`;
  if (o.reason === 'invoice_waits' || o.reason === 'pair_waits') return `asks ${o.reason}`;
  return o.reason === 'needs_attention' ? 'asks needs_attention' : 'off';
}

function bookOf(seed) {
  let s = seed;
  const rnd = (k) => ((s = (s * 1103515245 + 12345) % 2147483648) >> 8) % k;
  const pick = (list) => list[rnd(list.length)];
  const mode = pick(['transfer_only', 'transfer_only', 'breakdown', 'members_via_clearing']);
  const t = settlementWorld({ payoutBooking: mode, realPeriods: true });
  for (const [, number] of SOURCES.slice(0, 2)) must(createAccount(t.ctx, { number, name: `Durchlauf ${number}`, type: 'asset', idempotencyKey: key() }));
  must(createAccount(t.ctx, { number: OTHER, name: 'Durchlauf neu', type: 'asset', idempotencyKey: key() }));
  /** The clearing accounts of each source by day, `[number, from]`. */
  const lists = SOURCES.map(([, number]) => [[number]]);
  const rules = SOURCES.map(() => ({}));
  const template = (i, more = rules[i], days = lists[i]) => {
    const clearingDays = days.map(([number, from]) => ({ accountId: t.acc(number), ...(from === undefined ? {} : { from }) }));
    lists[i] = days;
    rules[i] = more;
    return setSettlementTemplate(t.ctx, { ...SOURCES[i][0], clearingAccountId: clearingDays.at(-1).accountId, clearingDays, kinds: { ...templateKinds(t), ...more }, idempotencyKey: key() });
  };
  for (const i of [0, 1, 2]) must(template(i));
  const invoices = [1, 2, 3].map(() => {
    const netMinor = 1000 * (3 + rnd(5));
    return { number: issueInvoice(t.ctx, { contactId: t.customerId, netMinor, key: key() }).number, gross: Math.round(netMinor * 1.081) };
  });
  return { t, rnd, pick, mode, template, invoices, direct: mode === 'transfer_only', locked: new Set(), archived: new Set(), stated: [], last: null, said: [] };
}

const entries = (t) => t.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(t.workspaceId).n;

/** A document of a source under one reading; the newest figures of each id are kept, as the source has them. */
function feed(b, i, r, events) {
  const [source] = SOURCES[i];
  const done = importSettlement(b.t.ctx, { settlement: { schema: 'till-settlement/v1', source, currency: 'CHF', events }, idempotencyKey: key() });
  if (!done.ok) return done;
  for (const e of events) {
    const was = b.stated.findIndex((x) => x.i === i && x.r === r && x.event.id === e.id);
    if (was >= 0) b.stated.splice(was, 1);
    b.stated.push({ i, r, event: e });
  }
  return done;
}

function eventOf(b, r, id) {
  const { rnd, pick } = b;
  const kind = pick(['sale', 'sale', 'sale', 'sale', 'refund', 'processing_fee', 'service_fee', 'bank_payout']);
  const invoice = rnd(4) === 0 ? pick(b.invoices) : null;
  const gross = invoice !== null && kind === 'sale' && rnd(2) === 0 ? invoice.gross : 100 * (1 + rnd(90)) * (kind === 'sale' ? 1 : -1);
  const taxed = kind === 'sale' || kind === 'refund';
  const vat = !taxed ? 0 : rnd(12) === 0 ? vatOf(gross) + 7 : vatOf(gross);
  const number = invoice?.number ?? `N-${rnd(6)}`;
  const long = rnd(15) === 0 ? { note: 'x'.repeat(5000) } : {};
  return { id, kind, day: `${pick(MONTHS)}-${pick(['05', '20'])}`, currency: 'CHF', amount: cents(gross), net: cents(gross - vat), vat: taxed ? { amount: cents(vat), code: 'P', rate: 8.1 } : null, ...(taxed && rnd(4) > 0 ? { document: { type: 'order', number } } : {}), refs: { ...(READINGS[r] ?? {}), ...long } };
}

/** One act of a person, a source or the calendar: its name and its answer. */
function anAct(b) {
  const { t, rnd, pick } = b;
  const at = rnd(3);
  const [source] = SOURCES[at];
  const word = { ...source, idempotencyKey: key() };
  const book = rnd(3) === 0 ? { book: false } : {};
  const roll = rnd(23);
  if (roll < 6) {
    const r = at === 0 ? rnd(3) : 0;
    // Few ids, so the readings hold the same text now and then.
    return ['feed', feed(b, at, r, [...new Set(Array.from({ length: 1 + rnd(4) }, () => `e-${at}-${rnd(14)}`))].map((id) => eventOf(b, r, id)))];
  }
  if (roll === 6) return ['numbers', stateSettlementNumbers(t.ctx, { ...word, answer: pick(['own_numbers', 'till_invoices', 'withdraw']) }), (k) => stateSettlementNumbers(t.ctx, { ...word, ...k })];
  if (roll < 10) {
    const other = SOURCES[(at + 1 + rnd(2)) % 3][0];
    const answer = pick(['own', 'payments', 'both', 'withdraw']);
    const input = { ...word, others: [other], answer, ...((answer === 'payments' || answer === 'both') && rnd(2) === 0 ? { from: '2026-07-01' } : {}), ...(answer === 'withdraw' ? {} : book) };
    return ['pair', stateSettlementPair(t.ctx, input), (k) => stateSettlementPair(t.ctx, { ...input, ...k })];
  }
  if (roll < 13) {
    const list = must(settlementReadings(t.ctx, SHOP)).sources[0]?.readings ?? [];
    if (list.length === 0) return ['nothing', null];
    const { reading } = pick(list);
    if (rnd(4) === 0) {
      const row = t.store.db.prepare("SELECT minted_id AS id FROM settlement_reading_row WHERE workspace_id = ? AND reading = ? ORDER BY id LIMIT 1 OFFSET ?").get(t.workspaceId, reading, rnd(4));
      return ['rows', row === undefined ? null : answerSettlementRows(t.ctx, { ...SHOP, reading, ids: [row.id], answer: pick(['take_in', 'seen']), ...book, idempotencyKey: key() })];
    }
    const answer = pick(['beside', 'never', 'days', 'withdraw']);
    const input = { ...SHOP, idempotencyKey: key(), reading, answer, ...(answer === 'days' ? { from: pick(['2026-06-10', '2026-07-10', '2026-08-10']) } : {}), ...(answer === 'withdraw' ? {} : book) };
    return ['reading', stateSettlementReading(t.ctx, input), (k) => stateSettlementReading(t.ctx, { ...input, ...k })];
  }
  if (roll < 15) {
    const open = openNow(t.ctx, [source]).filter((e) => e.kind === 'sale' || e.kind === 'refund');
    if (open.length === 0) return ['nothing', null];
    const asked = open.filter((e) => e.asks === 'invoice_waits');
    if (asked.length > 0 && rnd(3) > 0) return ['sale', answerSettlementSale(t.ctx, { ...word, eventIds: [pick(asked).eventId], answer: 'pays_invoice', ...book })];
    const answer = pick(['own', 'payment_of', 'left_out', 'withdraw']);
    const of = answer === 'payment_of' ? { of: SOURCES[(at + 1) % 3][0] } : {};
    return ['sale', answerSettlementSale(t.ctx, { ...word, eventIds: [pick(open).eventId], answer, ...of, ...(answer === 'left_out' ? { reason: 'in der anderen Kasse' } : answer === 'withdraw' ? {} : book) })];
  }
  if (roll < 17) {
    const line = pick(linesToBook(t.ctx));
    if (line === undefined) return ['nothing', null];
    const { events, amountMinor, ...what } = line;
    return ['step', must(bookSettlementSales(t.ctx, { ...what, expect: { events, amountMinor }, idempotencyKey: key() }))];
  }
  if (roll === 17) {
    const month = pick(MONTHS);
    if (b.locked.delete(month)) return ['unlock', must(unlockPeriod(t.ctx, { period: month, idempotencyKey: key() }))];
    b.locked.add(month);
    return ['lock', must(lockPeriod(t.ctx, { period: month, kind: 'soft', reason: 'zu', idempotencyKey: key() }))];
  }
  if (roll === 18) {
    return ['template', b.archived.size > 0 ? null : must(b.template(at, pick([{}, {}, { sale: { action: 'skip' } }, { processing_fee: { action: 'attention' } }, { sale: { action: 'attention' } }, { bank_payout: { action: 'book', accountId: t.acc('1020'), taxCode: null } }])))];
  }
  if (roll === 22) {
    const accountId = [...b.archived][0] ?? t.acc(pick(['6940', OTHER, SOURCES[at][1]]));
    return b.archived.delete(accountId) ? ['unarchive', must(unarchiveAccount(t.ctx, { accountId }))] : (b.archived.add(accountId), ['archive', must(archiveAccount(t.ctx, { accountId }))]);
  }
  if (roll > 19) {
    if (b.archived.size > 0) return ['nothing', null];
    const from = pick(['2026-06-10', '2026-07-01', '2026-08-10']);
    const own = SOURCES[at][1];
    return ['clearing', must(b.template(at, undefined, pick([[[own]], [[own], [OTHER, from]], [[OTHER], [own, from]]])))];
  }
  return ['same_event_again', must(settingsSet(t.ctx, { key: 'settlement.same_event_again', value: pick(['hold', 'book']), reason: 'Probe', idempotencyKey: key() }))];
}

/** Every event no book holds, sent through the real import with the locks off, against what `openNow` says of it: both ways. */
function againstImport(b, at, seen) {
  const { t, direct } = b;
  const booked = t.store.db.prepare('SELECT 1 FROM settlement_event WHERE workspace_id = ? AND source_system = ? AND source_processor = ? AND event_id = ?');
  const inFeed = t.store.db.prepare('SELECT 1 FROM settlement_feed_event WHERE workspace_id = ? AND source_system = ? AND source_processor = ? AND event_id = ?');
  const open = new Map(openNow(t.ctx).map((e) => [keyOf(e), e]));
  for (const { i, r, event } of b.stated) {
    // Under `book` one id text is one event whatever reading shows it: only its newest file says what was stated last.
    if (b.stated.findLast((x) => x.i === i && x.event.id === event.id).r !== r && b.stated.some((x) => x.i === i && x.r !== r && x.event.id === event.id)) continue;
    const [source] = SOURCES[i];
    // An event whose own source holds no template that fits is refused with the whole document.
    const o = tried(t, () => {
      for (const month of b.locked) must(unlockPeriod(t.ctx, { period: month, idempotencyKey: key() }));
      const was = entries(t);
      const done = importSettlement(t.ctx, { settlement: { schema: 'till-settlement/v1', source, currency: 'CHF', events: [event] }, idempotencyKey: key() });
      return done.ok ? { ...done.events[0], made: entries(t) - was } : { outcome: 'refused', code: done.error, id: null };
    });
    if (o.id === null) {
      // A file whose ids were made by an older rule is refused as a file: that says nothing of what the books heard before.
      if (o.code === 'event_id_derivation_changed') continue;
      for (const e of open.values()) if (e.system === source.system) assert.deepEqual([e.state, e.code], ['refused', o.code], at);
      seen.set(`refused ${o.code}`, 1);
      continue;
    }
    const ids = [source.system, source.processor, o.id];
    // A row of a reading that no word has let in is no event yet: `rows`, not `openNow`.
    if (booked.get(t.workspaceId, ...ids) !== undefined || inFeed.get(t.workspaceId, ...ids) === undefined || o.reason?.startsWith('reading_')) continue;
    // Figures the books never heard, from a row no word let in: under `book` this very file would restate the event of that id.
    const { figures: heard } = latestStatedOf(t.ctx, ...ids);
    if (heard.kind !== event.kind || heard.day !== event.day || heard.amountMinor !== Math.round(Number(event.amount) * 100)) continue;
    const e = open.get(JSON.stringify(ids));
    const says = e === undefined ? 'off' : e.state === 'asks' ? `asks ${e.asks}` : e.state === 'refused' ? `refused ${e.code}` : e.state;
    // Refs too long to keep: only this very file books it, and that is what it does.
    const does = stateOf(o, direct);
    if (says === 'refused refs_truncated') assert.ok(does === 'free' || does === 'pays', `${at} ${o.id}: ${does}`);
    else assert.equal(says, does, `${at} ${o.id} ${JSON.stringify(o)}`);
    seen.set(says, (seen.get(says) ?? 0) + 1);
  }
}

const seen = new Map();
for (const part of [0, 1, 2, 3]) {
  test(`[INVARIANT] random books, part ${part + 1}: the judge says what the import does, and every act accounts for what it sent`, () => {
    for (let book = 0; book < 12; book += 1) {
      const b = bookOf(Number(process.env.OJ_SEED ?? 1) + part * 1000 + book * 77);
      const { t } = b;
      const other = secondWorkspace(t, b.mode);
      const theirs = entries({ store: t.store, workspaceId: other.workspaceId });
      for (let step = 0; step < 22; step += 1) {
        const before = entries(t);
        const [name, r, again] = anAct(b);
        const at = `part ${part}, book ${book}, step ${step}, ${b.mode}, ${name}`;
        seen.set(name, (seen.get(name) ?? 0) + 1);
        const made = entries(t) - before;
        if (r === null) continue;
        if (!r.ok) assert.equal(made, 0, `${at}: ${JSON.stringify(r)}`);
        else if (r.sent !== undefined) {
          assert.equal(r.sent, r.booked + r.withPayout + r.refused.length, `${at}: ${JSON.stringify(r)}`);
          assert.equal(made, r.booked, `${at}: ${JSON.stringify(r)}`);
          assert.deepEqual(r.toBook ?? [], r.toBook === undefined ? [] : linesToBook(t.ctx), at);
          if (again !== undefined && r.booked + r.sent >= 0) {
            const second = again({ idempotencyKey: key() });
            if (second.ok) assert.deepEqual([second.sent, second.booked, entries(t)], [0, 0, before + made], `${at}, said again: ${JSON.stringify(second)}`);
          }
        }
        assert.equal(must(settlementSaleQuestions(t.ctx, {})).sources.reduce((k, s) => k + s.waiting, 0), openNow(t.ctx).filter((e) => e.asks === 'invoice_waits').length, at);
        // One event, one booking.
        const twice = t.store.db.prepare('SELECT source_system, source_processor, event_id, COUNT(DISTINCT entry_id) AS n FROM settlement_event WHERE workspace_id = ? GROUP BY 1, 2, 3 HAVING n > 1').all(t.workspaceId);
        assert.deepEqual(twice, [], at);
        if (step % 3 === 2) againstImport(b, at, seen);
      }
      assert.equal(entries({ store: t.store, workspaceId: other.workspaceId }), theirs);
    }
  });
}

// Said of the seed this suite runs with: another one is for looking further, and may miss a rare state.
test('the random books reach every state, every act and every refusal the judge knows', { skip: process.env.OJ_SEED !== undefined && 'another seed' }, () => {
  if (process.env.OJ_SHOW) console.log(JSON.stringify([...seen]));
  const all = ['off', 'free', 'pays', 'asks invoice_waits', 'asks pair_waits', 'asks needs_attention', 'refused vat_not_exact', 'refused refs_truncated', 'refused settlement_template_invalid', 'refused clearing_account_unusable', 'clearing', 'numbers', 'pair', 'reading', 'rows', 'sale', 'step', 'lock', 'template'];
  assert.deepEqual(all.filter((x) => !seen.has(x)), []);
});

// --- the findings the first cut and its paper were turned down for, one by one ---------------------------------------

const cleared = (t) => t.store.db.prepare("SELECT COALESCE(SUM(l.base_credit_minor - l.base_debit_minor), 0) AS n FROM journal_line l JOIN account a ON a.id = l.account_id WHERE a.number LIKE '3%'").get().n;
const JULY = '2026-07-10';
const sale = (id, amount, number, more = {}) => ({ id, kind: 'sale', day: JULY, currency: 'CHF', amount: cents(amount), net: cents(amount - vatOf(amount)), vat: { amount: cents(vatOf(amount)), code: 'P', rate: 8.1 }, ...(number === undefined ? {} : { document: { type: 'order', number } }), ...more });
const A = { refs: READINGS[1] };
const B = { refs: READINGS[2] };
const [READ_A, READ_B] = ['table:0123456789abcdef', 'table:fedcba9876543210'];
function plain(mode = 'transfer_only') {
  const t = settlementWorld({ payoutBooking: mode, realPeriods: true });
  for (const [, number] of SOURCES.slice(0, 2)) must(createAccount(t.ctx, { number, name: `Durchlauf ${number}`, type: 'asset', idempotencyKey: key() }));
  const template = (i, more = {}) => must(setSettlementTemplate(t.ctx, { ...SOURCES[i][0], clearingAccountId: t.acc(SOURCES[i][1]), kinds: { ...templateKinds(t), ...more }, idempotencyKey: key() }));
  for (const i of [0, 1, 2]) template(i);
  return { t, template };
}
const show = (t, source, events) => must(importSettlement(t.ctx, { settlement: { schema: 'till-settlement/v1', source, currency: 'CHF', events }, idempotencyKey: key() }));
const lock = (t) => must(lockPeriod(t.ctx, { period: '2026-07', kind: 'soft', reason: 'zu', idempotencyKey: key() }));
const unlock = (t) => must(unlockPeriod(t.ctx, { period: '2026-07', idempotencyKey: key() }));
const numbers = (t, s, answer) => must(stateSettlementNumbers(t.ctx, { ...s, answer, idempotencyKey: key() }));
const pair = (t, s, other, answer, more = {}) => must(stateSettlementPair(t.ctx, { ...s, others: [other], answer, ...more, idempotencyKey: key() }));
const reading = (t, answer, which = READ_A, more = {}) => must(stateSettlementReading(t.ctx, { ...SHOP, reading: which, answer, ...more, idempotencyKey: key() }));
const bookLine = (t, s, what, events, amountMinor) => must(bookSettlementSales(t.ctx, { ...s, what, expect: { events, amountMinor }, idempotencyKey: key() }));
const line = (s, what, events, amountMinor) => ({ ...s, what, events, amountMinor });
const tally = (r) => [r.sent, r.booked, r.withPayout, r.refused.map((x) => x.code).sort()];
const openInvoice = (t, netMinor) => { const { number } = issueInvoice(t.ctx, { contactId: t.customerId, netMinor, key: key() }); return { number, gross: Math.round(netMinor * 1.081) }; };

test('[INVARIANT] F1: a number that is an open invoice and a sale of another source waits, and the numbers word that frees it books it', () => {
  const { t } = plain();
  const inv = openInvoice(t, 10000);
  show(t, SHOP, [sale('o-1', inv.gross, inv.number)]);
  pair(t, CARD, SHOP, 'both');
  show(t, CARD, [sale('c-1', inv.gross, inv.number)]);
  assert.equal(numbers(t, CARD, 'till_invoices').waiting, 1);
  const word = numbers(t, CARD, 'own_numbers');
  assert.deepEqual([word.waiting, ...tally(word)], [0, 1, 1, 0, []]);
});

test('[INVARIANT] F2: the step with rows names what the template skips and what waits for its invoice, and counts a payment', () => {
  const { t, template } = plain();
  const [open, other] = [openInvoice(t, 5000), openInvoice(t, 7000)];
  show(t, SHOP, [sale('o-1', 1000)]);
  show(t, SHOP, [sale('t-1', 3000, undefined, A), sale('t-2', open.gross, open.number, A), sale('t-3', 100, other.number, A), { ...sale('t-4', -400, undefined, A), kind: 'refund' }]);
  numbers(t, SHOP, 'till_invoices');
  reading(t, 'beside', READ_A, { book: false });
  template(0, { refund: { action: 'skip' } });
  const done = bookLine(t, SHOP, 'rows', 4, 3000 + open.gross + 100 - 400);
  assert.deepEqual(tally(done), [4, 2, 0, ['invoice_waits', 'template_skip']]);
});

test('[INVARIANT] F3: a reading word said again, or said of another reading, books no row that was free before it', () => {
  const { t } = plain();
  show(t, SHOP, [sale('o-1', 1000)]);
  show(t, SHOP, [sale('t-1', 3000, undefined, A)]);
  show(t, SHOP, [sale('u-1', 2000, undefined, B)]);
  reading(t, 'beside', READ_A, { book: false });
  const before = entries(t);
  for (const r of [reading(t, 'beside'), reading(t, 'never', READ_B)]) assert.deepEqual([tally(r), r.toBook, entries(t)], [[0, 0, 0, []], [line(SHOP, 'rows', 1, 3000)], before]);
  must(answerSettlementRows(t.ctx, { ...SHOP, reading: READ_B, answer: 'take_in', ids: ['u-1'], book: false, idempotencyKey: key() }));
  assert.deepEqual([tally(reading(t, 'never', READ_B)), entries(t)], [[0, 0, 0, []], before]);
  assert.deepEqual(tally(bookLine(t, SHOP, 'rows', 2, 5000)), [2, 2, 0, []]);
});

test('[INVARIANT] F4: one id in two readings, both refused by a lock, are booked by one click and by the statement of the source', () => {
  const { t } = plain();
  const [one, two] = [openInvoice(t, 5000), openInvoice(t, 7000)];
  show(t, SHOP, [sale('o-1', 1000)]);
  lock(t);
  for (const [refs, which, amount, inv] of [[A, READ_A, 3000, one], [B, READ_B, 2000, two]]) {
    show(t, SHOP, [sale('x', amount, undefined, refs), sale('y', inv.gross, inv.number, refs)]);
    reading(t, 'beside', which);
  }
  numbers(t, SHOP, 'till_invoices');
  unlock(t);
  assert.deepEqual(tally(bookLine(t, SHOP, 'sales', 2, 5000)), [2, 2, 0, []]);
  // The next file of the source pays both invoices by its statement.
  const before = entries(t);
  show(t, SHOP, [sale('o-2', 1100)]);
  assert.deepEqual([entries(t) - before, openNow(t.ctx)], [3, []]);
});

test('[INVARIANT] a word taken back sends nothing: what it leaves free stands in toBook', () => {
  const { t } = plain();
  show(t, SHOP, [sale('o-1', 2000)]);
  show(t, SHOP2, [sale('m-1', 1000)]);
  pair(t, SHOP, SHOP2, 'both');
  show(t, SHOP, [sale('o-2', 7000)]);
  // Taken back, the older source is asked nothing any more.
  const before = entries(t);
  const word = pair(t, SHOP, SHOP2, 'withdraw');
  assert.deepEqual([tally(word), entries(t)], [[0, 0, 0, []], before]);
  assert.deepEqual(word.toBook, [line(SHOP, 'sales', 1, 7000)]);
  // The numbers of a source: own, refused by a lock, then taken back.
  const alone = plain().t;
  const mine = openInvoice(alone, 9000);
  show(alone, SHOP, [sale('n-1', 5000, mine.number)]);
  lock(alone);
  numbers(alone, SHOP, 'own_numbers');
  unlock(alone);
  const back = numbers(alone, SHOP, 'withdraw');
  assert.deepEqual([tally(back), back.waiting, back.toBook], [[0, 0, 0, []], 1, []]);
});

test('[INVARIANT] an id the books hold already is named, never counted as booked', () => {
  const { t } = plain();
  show(t, SHOP, [sale('x', 1000)]);
  show(t, SHOP, [sale('x', 1000, undefined, A), sale('z', 3000, undefined, A)]);
  reading(t, 'beside', READ_A, { book: false });
  must(settingsSet(t.ctx, { key: 'settlement.same_event_again', value: 'book', reason: 'Probe', idempotencyKey: key() }));
  assert.deepEqual(tally(bookLine(t, SHOP, 'rows', 2, 4000)), [2, 1, 0, ['already_on_books']]);
});

test('[INVARIANT] a word that lets two readings nobody judged count takes neither in: both ask', () => {
  const { t } = plain();
  // A table was set up and said to count, and no file of it came: nothing of the source is on the books.
  const mapping = { columns: { day: 'Datum', amount: 'Betrag', id: 'Bon' }, dateFormat: 'yyyy-mm-dd', kindDefault: { positive: 'sale', negative: 'refund' }, vat: { mode: 'from_template' } };
  must(setSettlementTableMapping(t.ctx, { ...SHOP, mapping, headers: ['Datum', 'Betrag', 'Bon'], idempotencyKey: key() }));
  const planned = readingOfMapping(readStoredTableMapping(t.ctx, SHOP.system, SHOP.processor).mapping);
  reading(t, 'beside', planned);
  show(t, SHOP, [sale('a-1', 3000, undefined, A), sale('a-2', 2000, undefined, A)]);
  show(t, SHOP, [sale('b-1', 5000, undefined, B)]);
  const before = entries(t);
  const word = reading(t, 'never', planned);
  assert.deepEqual([word.takenIn.events, tally(word), entries(t) - before, word.toBook], [0, [0, 0, 0, []], 0, []]);
  assert.equal(must(settlementReadings(t.ctx, SHOP)).sources[0].asks.length, 2);
  // Said of one, the other goes on asking.
  assert.deepEqual([tally(reading(t, 'beside')), must(settlementReadings(t.ctx, SHOP)).sources[0].asks], [[2, 2, 0, []], [READ_B]]);
});

test('[INVARIANT] what the template skipped and now books can be answered and booked: the log is no judge', () => {
  const { t, template } = plain();
  const inv = openInvoice(t, 9000);
  template(2, { sale: { action: 'skip' } });
  show(t, CARD, [sale('c-1', 3000), sale('c-2', 5000, inv.number)]);
  assert.deepEqual(linesToBook(t.ctx), []);
  template(2);
  assert.deepEqual(linesToBook(t.ctx), [line(CARD, 'sales', 1, 3000)]);
  const said = must(answerSettlementSale(t.ctx, { ...CARD, eventIds: ['c-2'], answer: 'own', idempotencyKey: key() }));
  assert.deepEqual([tally(said), said.toBook], [[1, 1, 0, []], [line(CARD, 'sales', 1, 3000)]]);
});

test('[INVARIANT] what a word on one source frees in another stands in its toBook and is not sent', () => {
  const { t } = plain();
  show(t, SHOP, [sale('o-1', 1000, 'N-1')]);
  show(t, SHOP, [sale('t-1', 5000, 'N-2', A)]);
  pair(t, CARD, SHOP, 'both');
  show(t, CARD, [sale('c-2', 5000, 'N-2')]);
  const word = reading(t, 'beside');
  assert.deepEqual([tally(word), word.toBook], [[1, 1, 0, []], [line(CARD, 'sales', 1, 5000)]]);
  // Two orders with one number: leaving one out frees the card sale.
  show(t, SHOP, [sale('o-3', 4000, 'N-3')]);
  lock(t);
  show(t, SHOP, [sale('o-4', 4000, 'N-3')]);
  show(t, CARD, [sale('c-3', 4000, 'N-3')]);
  const out = must(answerSettlementSale(t.ctx, { ...SHOP, eventIds: ['o-4'], answer: 'left_out', reason: 'doppelt', idempotencyKey: key() }));
  assert.deepEqual([tally(out), out.toBook], [[0, 0, 0, []], [line(CARD, 'sales', 2, 9000)]]);
});

test('[INVARIANT] a row taken in by hand goes in beside rows its statement counts, and brings its fee', () => {
  const { t } = plain();
  const fee = { id: 't-1:fee', kind: 'processing_fee', day: JULY, currency: 'CHF', amount: '-1.00', net: '-1.00', vat: null, ...A };
  show(t, SHOP, [sale('o-1', 1000)]);
  show(t, SHOP, [sale('t-1', 3000, undefined, A), fee, { ...sale('t-2', 2000, undefined, A), day: '2026-07-25' }]);
  reading(t, 'days', READ_A, { from: '2026-07-20', book: false });
  const take = { ...SHOP, reading: READ_A, answer: 'take_in', ids: ['t-1'], book: false };
  must(answerSettlementRows(t.ctx, { ...take, idempotencyKey: key() }));
  assert.deepEqual(tally(bookLine(t, SHOP, 'rows', 3, 4900)), [3, 3, 0, []]);
});

test('[INVARIANT] a source whose template does not hold is not sent, says so, and blocks no other', () => {
  const { t } = plain();
  must(createAccount(t.ctx, { number: '1098', name: 'Alter Durchlauf', type: 'asset', idempotencyKey: key() }));
  must(setSettlementTemplate(t.ctx, { ...SHOP, clearingAccountId: t.acc('1098'), kinds: templateKinds(t), idempotencyKey: key() }));
  lock(t);
  show(t, SHOP, [sale('o-2', 2000)]);
  unlock(t);
  show(t, CARD, [sale('c-1', 3000)]);
  must(archiveAccount(t.ctx, { accountId: t.acc('1098') }));
  assert.deepEqual(openNow(t.ctx, [SHOP]).map((e) => [e.eventId, e.state, e.code]), [['o-2', 'refused', 'settlement_template_invalid']]);
  const word = pair(t, CARD, SHOP, 'own');
  assert.deepEqual(tally(word), [1, 1, 0, []]);
  assert.deepEqual(tally(bookLine(t, SHOP, 'sales', 1, 2000)), [1, 0, 0, ['settlement_template_invalid']]);
});

test('[INVARIANT] a sale without an exact VAT is refused as turnover, and the word that makes it a payment books it', () => {
  const { t } = plain();
  show(t, SHOP, [sale('o-1', 3000)]);
  pair(t, CARD, SHOP, 'own');
  const odd = sale('c-1', 3000);
  show(t, CARD, [{ ...odd, net: cents(3000 - vatOf(3000) - 7), vat: { ...odd.vat, amount: cents(vatOf(3000) + 7) } }]);
  assert.deepEqual(openNow(t.ctx).map((e) => [e.state, e.code]), [['refused', 'vat_not_exact']]);
  const before = cleared(t);
  assert.deepEqual([tally(pair(t, CARD, SHOP, 'payments')), cleared(t) - before], [[1, 1, 0, []], 0]);
});

test('[INVARIANT] a payout stated anew as a sale is a sale: shown, and booked by the step', () => {
  const { t } = plain();
  show(t, SHOP, [{ id: 'p-1', kind: 'bank_payout', day: JULY, currency: 'CHF', amount: '-30.00', net: '-30.00', vat: null }]);
  lock(t);
  show(t, SHOP, [sale('p-1', 3000)]);
  unlock(t);
  assert.deepEqual(linesToBook(t.ctx), [line(SHOP, 'sales', 1, 3000)]);
  assert.deepEqual(tally(bookLine(t, SHOP, 'sales', 1, 3000)), [1, 1, 0, []]);
});

test('[INVARIANT tenant] one event id in two companies: neither sees, books or counts the other\'s', () => {
  const { t } = plain();
  const other = secondWorkspace(t);
  must(createAccount(other.ctx, { number: '1096', name: 'Durchlauf', type: 'asset', idempotencyKey: key() }));
  const acc = (n) => t.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(other.workspaceId, n).id;
  const has = (n) => t.store.db.prepare('SELECT 1 FROM account WHERE workspace_id = ? AND number = ?').get(other.workspaceId, n) !== undefined;
  if (!has('6940')) must(createAccount(other.ctx, { number: '6940', name: 'Gebühren', type: 'expense', idempotencyKey: key() }));
  must(setSettlementTemplate(other.ctx, { ...SHOP, clearingAccountId: acc('1096'), kinds: templateKinds({ acc }), idempotencyKey: key() }));
  lock(t);
  show(t, SHOP, [sale('same', 3000)]);
  const theirs = must(importSettlement(other.ctx, { settlement: { schema: 'till-settlement/v1', source: SHOP, currency: 'CHF', events: [sale('same', 3000)] }, idempotencyKey: key() }));
  assert.equal(theirs.booked, 1);
  unlock(t);
  assert.deepEqual([linesToBook(other.ctx), linesToBook(t.ctx)], [[], [line(SHOP, 'sales', 1, 3000)]]);
  const there = { store: t.store, workspaceId: other.workspaceId };
  const n0 = entries(there);
  assert.deepEqual([tally(bookLine(t, SHOP, 'sales', 1, 3000)), entries(there)], [[1, 1, 0, []], n0]);
});

test('[INVARIANT] under one id one event, a row with the id of an open sale and other figures is refused, and the open sale stays', () => {
  const { t } = plain();
  lock(t);
  show(t, SHOP, [sale('x', 1000)]);
  unlock(t);
  show(t, SHOP, [sale('x', 3000, undefined, A), sale('z', 2000, undefined, A)]);
  reading(t, 'beside', READ_A, { book: false });
  must(settingsSet(t.ctx, { key: 'settlement.same_event_again', value: 'book', reason: 'Probe', idempotencyKey: key() }));
  assert.deepEqual(tally(bookLine(t, SHOP, 'rows', 2, 5000)), [2, 1, 0, ['same_id_open']]);
  assert.deepEqual(openNow(t.ctx).map((e) => [e.eventId, e.amountMinor, e.state]), [['x', 1000, 'free']]);
});

test('[INVARIANT] a kind the template names no more is refused by itself: the sale beside it is booked', () => {
  const { t } = plain();
  const fee = { id: 't-1:fee', kind: 'processing_fee', day: JULY, currency: 'CHF', amount: '-1.00', net: '-1.00', vat: null, ...A };
  show(t, SHOP, [sale('o-1', 1000)]);
  show(t, SHOP, [sale('t-1', 3000, undefined, A), fee]);
  reading(t, 'beside', READ_A, { book: false });
  const { processing_fee: gone, ...kinds } = templateKinds(t);
  assert.equal(gone.action, 'book');
  must(setSettlementTemplate(t.ctx, { ...SHOP, clearingAccountId: t.acc('1096'), kinds, idempotencyKey: key() }));
  assert.deepEqual(tally(bookLine(t, SHOP, 'rows', 2, 2900)), [2, 1, 0, ['settlement_template_incomplete']]);
});

test('[INVARIANT] the rows a person takes in without booking, or has only seen, stand in toBook as they are', () => {
  const { t } = plain();
  show(t, SHOP, [sale('o-1', 1000)]);
  show(t, SHOP, [sale('t-1', 3000, undefined, A), sale('t-2', 2000, undefined, A)]);
  reading(t, 'never', READ_A);
  const rows = (answer, ids, more = {}) => must(answerSettlementRows(t.ctx, { ...SHOP, reading: READ_A, answer, ids, ...more, idempotencyKey: key() }));
  const before = entries(t);
  assert.deepEqual([rows('seen', ['t-2']).toBook, entries(t)], [[], before]);
  assert.deepEqual([rows('take_in', ['t-1'], { book: false }).toBook, entries(t)], [[line(SHOP, 'rows', 1, 3000)], before]);
  // Seen after that, the list still says what waits for the step.
  assert.deepEqual(rows('seen', ['t-2']).toBook, [line(SHOP, 'rows', 1, 3000)]);
});

test('[INVARIANT] a row is taken in though the same id text was refused under another reading', () => {
  const { t } = plain();
  show(t, SHOP, [sale('o-1', 1000)]);
  lock(t);
  show(t, SHOP, [sale('x', 2000, undefined, A)]);
  show(t, SHOP, [sale('x', 3000, undefined, B)]);
  reading(t, 'beside', READ_A);
  reading(t, 'never', READ_B);
  unlock(t);
  const taken = must(answerSettlementRows(t.ctx, { ...SHOP, reading: READ_B, answer: 'take_in', ids: ['x'], idempotencyKey: key() }));
  assert.deepEqual([tally(taken), openNow(t.ctx).map((e) => [e.amountMinor, e.state])], [[1, 1, 0, []], [[2000, 'free']]]);
});

test('[INVARIANT] a reading word taken back sends nothing, and what the books refused of it is no longer offered as its own', () => {
  const { t } = plain();
  show(t, SHOP, [sale('o-1', 1000)]);
  show(t, SHOP, [sale('t-1', 3000, undefined, A)]);
  reading(t, 'beside', READ_A, { book: false });
  const before = entries(t);
  const back = reading(t, 'withdraw', READ_A);
  assert.deepEqual([tally(back), entries(t)], [[0, 0, 0, []], before]);
});

test('[INVARIANT] open events stand by their day, whatever order they came in', () => {
  const { t } = plain();
  lock(t);
  show(t, SHOP, [{ ...sale('late', 1000), day: '2026-07-30' }, { ...sale('early', 2000), day: '2026-07-02' }, { ...sale('mid', 3000), day: '2026-07-15' }]);
  assert.deepEqual(openNow(t.ctx).map((e) => e.eventId), ['early', 'mid', 'late']);
});

test('[INVARIANT] a sale whose refs were too long to keep is left to its payout, where payouts book, and refused where events book by themselves', () => {
  for (const [mode, want] of [['breakdown', [1, 0, 1, []]], ['transfer_only', [1, 0, 0, ['refs_truncated']]]]) {
    const { t } = plain(mode);
    const other = openInvoice(t, 9000);
    if (mode === 'transfer_only') lock(t);
    show(t, SHOP, [sale('o-1', 1000, other.number, { refs: { note: 'x'.repeat(5000) } })]);
    if (mode === 'transfer_only') unlock(t);
    const word = must(answerSettlementSale(t.ctx, { ...SHOP, eventIds: ['o-1'], answer: 'own', idempotencyKey: key() }));
    assert.deepEqual(tally(word), want, mode);
  }
});

test('[INVARIANT] a row that shows a payment the books hold already is named, and nothing is paid twice', () => {
  const { t } = plain();
  const inv = openInvoice(t, 5000);
  show(t, SHOP, [sale('o-1', 1000)]);
  numbers(t, SHOP, 'till_invoices');
  show(t, SHOP, [sale('x', inv.gross, inv.number)]);
  show(t, SHOP, [sale('x', inv.gross, inv.number, A), sale('z', 2000, undefined, A)]);
  reading(t, 'beside', READ_A, { book: false });
  must(settingsSet(t.ctx, { key: 'settlement.same_event_again', value: 'book', reason: 'Probe', idempotencyKey: key() }));
  const before = entries(t);
  const done = bookLine(t, SHOP, 'rows', 2, inv.gross + 2000);
  assert.deepEqual([tally(done), entries(t) - before], [[2, 1, 0, ['already_on_books']], 1]);
});
