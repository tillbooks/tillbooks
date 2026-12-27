/**
 * Random books for the bank balances of a year (G22 §12.6). The test keeps a bank and a record of its own: what every bank
 * account truly holds on every day, and every booking it made. The judge below takes nothing from the engine but «green».
 *
 * Every company, IBAN and amount is invented. All of it goes through the public verbs, except the three things no verb can
 * make: a number with a space, a link from before the check, and a chart without an account of the list.
 */

import { book } from './year-end-book.mjs';
import { camt } from '../banking/bank-inbox-support.mjs';

export const DAY = '2026-12-31';
const YEAR_START = '2026-01-01';
/** The book is closed in February; some changes were made in the year itself. */
const TODAY = '2027-02-15';
const NEVER = '9999-01-01';
const RATE = { EUR: '0.9600', USD: '0.9000' };
const POINT = 'bank_balance_matches';
const TYPED = 'bank_balance_typed';

/** Named pairs a run has to have met often enough to mean anything. */
export const PAIRS = ['a last page alone', 'a later page alone, on a changed bank account', 'a statement that cannot tell, nothing booked', 'moved, money left behind', 'typed, then moved', 'old statement, nothing booked', 'statement read, then another bank', 'typed, another statement, then a new name', 'taken over, then the new bank speaks, then a save', 'a statement over the year end whose lines are held, then a save'];

/** The reference the bank gives a booking: a line read again in another statement is known by it. */
const withBankRefs = (xml) => xml.replace(/<NtryRef>([^<]*)<\/NtryRef>([\s\S]*?)<BkTxCd>/g, '<NtryRef>$1</NtryRef>$2<AcctSvcrRef>$1</AcctSvcrRef><BkTxCd>');

/** A small seeded generator (mulberry32): the same seed is the same book. */
function random(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (from, to) => from + Math.floor(next() * (to - from + 1));
  return {
    chance: (p) => next() < p,
    int,
    pick: (list) => list[int(0, list.length - 1)],
    shuffle: (list) => {
      const out = [...list];
      for (let i = out.length - 1; i > 0; i -= 1) {
        const j = int(0, i);
        [out[i], out[j]] = [out[j], out[i]];
      }
      return out;
    },
  };
}

/** An invented IBAN of a bank that does not exist, with a correct check pair. */
function ibanOf(n) {
  const bban = `99999${String(300000000000 + n * 7919).padStart(12, '0')}`;
  let rest = 0;
  for (const digit of `${bban}121700`) rest = (rest * 10 + Number(digit)) % 97;
  return `CH${String(98 - rest).padStart(2, '0')}${bban}`;
}

const major = (minor) => (minor / 100).toFixed(2);
const total = (rows, by) => rows.reduce((sum, x) => sum + x[by], 0);
const inList = (number) => /^10[0-5]\d$/.test(number);
const later = (p, q) => (p.to < q.to ? -1 : 1);

/** One company with its bank. Accounts are named by their number without a space. */
class World {
  constructor(b, r) {
    this.b = b;
    this.r = r;
    this.ibans = 0;
    this.banks = [];
    this.accounts = new Map();
    /** What the test booked: `{ number, currency, minor, francs, day }`. */
    this.booked = [];
    this.tills = new Set(['1000']);
    this.typed = new Map();
    this.notes = new Map();
    this.met = new Set();
    /** What came before what: every statement, change and typed figure takes the next number. */
    this.seq = 0;
    for (const a of b.db.prepare('SELECT id, number, type FROM account WHERE workspace_id = ?').all(b.workspaceId)) this.accounts.set(a.number, { id: a.id, type: a.type });
  }

  note(number, text) {
    this.notes.set(number, (this.notes.get(number) ?? new Set()).add(text));
  }

  account(number, type = 'asset') {
    if (!this.accounts.has(number)) {
      this.b.must('create_account', { number, name: `Konto ${number}`, type });
      this.accounts.set(number, { id: this.b.acc(number), type });
    }
    return this.accounts.get(number).id;
  }

  book(number, currency, minor, day, rate = RATE[currency]) {
    if (minor === 0) return;
    const sides = [this.account(number), this.accounts.get('2800').id];
    const [debit, credit] = minor > 0 ? sides : [...sides].reverse();
    const amount = Math.abs(minor);
    this.b.must('post_entry', { date: day, source: 'manual', description: 'Test', lines: [{ account: debit, debit: amount }, { account: credit, credit: amount }], ...(currency === 'CHF' ? {} : { currency, fxRate: rate }) });
    this.record(number, currency, minor, day, rate);
  }

  record(number, currency, minor, day, rate = RATE[currency]) {
    this.booked.push({ number, currency, minor, francs: currency === 'CHF' ? minor : Math.round(minor * Number(rate)), day });
  }

  bank(number, currency, linked = true) {
    const bank = { number, currency, moves: [], statements: [], lines: 0, cameFrom: [], changedOn: null, freeFrom: '2025-01-05', name: `Bank ${this.banks.length}` };
    if (linked) this.link(bank);
    this.banks.push(bank);
    return bank;
  }

  /** Tell the book about a bank account. */
  link(bank) {
    const { name, number, currency } = bank;
    this.ibans += 1;
    bank.iban = ibanOf(this.ibans);
    bank.linked = true;
    bank.id = this.b.must('create_bank_account', { name, iban: bank.iban, currency, ledgerAccountId: this.account(number) }).bankAccountId;
    if (this.typed.has(`${number} ${currency}`)) this.note(number, 'the bank accounts changed after typing');
  }

  /** A day the bank has not yet given a balance for. */
  dayFor(bank) {
    return bank.freeFrom > '2025-01-05' ? bank.freeFrom : this.r.pick(['2025-03-10', '2026-02-10', '2026-06-10']);
  }

  /** What the bank account truly holds at the end of a day, in the currency it has now. */
  truthOf(bank, day = DAY) {
    return total(bank.moves.filter((m) => m.currency === bank.currency && m.day <= day), 'minor');
  }

  /** Money that arrives at the bank and is booked where the bank account stands. */
  money(bank, minor = this.r.int(1, 90) * 10000) {
    if (bank.freeFrom > DAY) return;
    const day = this.dayFor(bank);
    bank.moves.push({ day, minor, currency: bank.currency });
    this.book(bank.number, bank.currency, minor, day);
  }

  /** One of the bank accounts of the book, or null. */
  linked(filter = () => true) {
    const found = this.banks.filter((x) => x.linked && filter(x));
    return found.length === 0 ? null : this.r.pick(found);
  }

  rowsOn(number) {
    return this.booked.filter((x) => x.number === number);
  }

  /** A change of the bank account, in the year or after it. */
  change(bank, patch) {
    const day = this.r.chance(0.4) ? '2026-07-20' : TODAY;
    this.b.goTo(day);
    // B1: an account in use is changed by a person who says why, for the bookings just named; one with a booking of its own never.
    let res = this.b.call('update_bank_account', { bankAccountId: bank.id, ...patch });
    if (res.reason === 'unproven_booking') res = this.b.call('update_bank_account', { bankAccountId: bank.id, ...patch, overrideReason: 'gehört zum anderen Konto', overrideSeen: res.seen });
    this.b.goTo(TODAY);
    if (!res.ok) return false;
    bank.changed = this.seq += 1;
    if (bank.changedOn === null || day > bank.changedOn) bank.changedOn = day;
    if (this.typed.has(`${bank.number} ${bank.currency}`)) this.note(bank.number, 'the bank accounts changed after typing');
    return true;
  }

  move(bank, to) {
    if (bank === null || bank.number === to) return;
    const from = bank.number;
    if (!this.change(bank, { ledgerAccountId: this.account(to) })) return;
    if (this.rowsOn(from).length > 0) this.met.add('moved, money left behind');
    if (this.typed.has(`${from} ${bank.currency}`)) this.met.add('typed, then moved');
    if (this.typed.has(`${to} ${bank.currency}`)) this.note(to, 'the bank accounts changed after typing');
    bank.cameFrom.push(from);
    bank.number = to;
  }

  refOf(bank, day) {
    return `${bank.iban.slice(-6)}${day.replaceAll('-', '')}`;
  }

  read(bank, { from, to, opening, closing, entries }) {
    const statementId = `${bank.name.replace(' ', '')}-${bank.iban.slice(-6)}-${from}-${to}`;
    return this.b.call('import_camt', { bankAccountId: bank.id, xml: withBankRefs(camt({ iban: bank.iban, statementId, openingMinor: opening, closingMinor: closing, from, to, entries, currency: bank.currency })) });
  }

  /**
   * The bank sends January, and then one statement over December and January. January's line is then held already, and so
   * is December's where its statement was read. Now and then somebody saves the bank account in between or after it.
   */
  overTheYearEnd(bank) {
    const [january, minor, end] = ['2027-01-15', this.r.int(1, 90) * 10000, '2027-01-31'];
    const held = this.truthOf(bank);
    const line = { day: january, minor, currency: bank.currency, ref: this.refOf(bank, january) };
    const entry = (m, i) => ({ ref: m.ref ?? `${this.refOf(bank, m.day)}${i}`, amountMinor: m.minor, cd: 'CRDT', date: m.day });
    const save = () => this.change(bank, { name: `${bank.name} neu` });
    if (!this.read(bank, { from: '2027-01-01', to: end, opening: held, closing: held + minor, entries: [entry(line)] }).ok) return;
    bank.lines += 1;
    if (this.r.chance(0.4)) save();
    const before = this.truthOf(bank, '2026-11-30');
    const december = bank.moves.filter((m) => m.currency === bank.currency && m.day > '2026-11-30' && m.day <= DAY);
    bank.moves.push(line);
    bank.freeFrom = NEVER;
    if (!this.read(bank, { from: '2026-12-01', to: end, opening: before, closing: held + minor, entries: [...december, line].map(entry) }).ok) return;
    bank.lines += december.length;
    // §12.5: beside December of the bank before, lines left out here cannot be told: the statement says nothing.
    if (!bank.oldLines) bank.statements.push({ from: '2026-12-01', to: end, minor: held, currency: bank.currency, seq: (this.seq += 1) });
    if (this.r.chance(0.5)) save();
    if (bank.changed !== undefined) this.met.add('a statement over the year end whose lines are held, then a save');
  }

  /** A statement the bank sends: never a lie, with at most one line, which stays open, is set aside or is booked. */
  statement(bank, from, to, kind) {
    const day = `${from.slice(0, 8)}15`;
    const minor = kind === 'none' ? 0 : this.r.int(1, 90) * 10000;
    const opening = this.truthOf(bank, `${from.slice(0, 8)}00`);
    const closing = this.truthOf(bank, to) + minor;
    const ref = this.refOf(bank, day);
    const entries = kind === 'none' ? [] : [{ ref, amountMinor: minor, cd: 'CRDT', date: day }];
    const res = this.read(bank, { from, to, opening, closing, entries });
    if (!res.ok) return;
    bank.statements.push({ from, to, minor: closing, currency: bank.currency, seq: (this.seq += 1) });
    bank.freeFrom = to >= DAY ? NEVER : to < YEAR_START ? '2026-02-10' : '2026-12-05';
    if (kind === 'none') return;
    bank.moves.push({ day, minor, currency: bank.currency, ref });
    bank.lines += 1;
    const bankTxnId = this.b.db.prepare('SELECT id FROM bank_txn WHERE workspace_id = ? AND statement_id = ?').get(this.b.workspaceId, res.statementId).id;
    if (kind === 'booked') {
      const target = { kind: 'accounts', legs: [{ accountId: this.accounts.get('2800').id, amountMinor: minor }] };
      const done = this.b.call('book_bank_line', { bankTxnId, target, ...(bank.currency === 'CHF' ? {} : { fxRate: RATE[bank.currency] }) });
      if (done.ok) return this.record(bank.number, bank.currency, minor, day);
    }
    if (kind === 'ignored') this.b.must('ignore_bank_line', { bankTxnId, reason: 'other', note: 'x' });
    this.note(bank.number, to < YEAR_START ? 'a statement of the year before' : `a statement with an ${kind === 'ignored' ? 'ignored' : 'open'} line`);
    if (this.rowsOn(bank.number).length === 0) this.met.add('old statement, nothing booked');
  }

  // --- What the test itself expects ----------------------------------------------------------------

  /** The lines the book must have by the test's own record: an account and a currency each. */
  places() {
    const out = [];
    for (const [number, account] of this.accounts) {
      const here = this.banks.filter((x) => x.linked && x.number === number);
      if (here.length === 0 && (!inList(number) || this.tills.has(number))) continue;
      const rows = this.rowsOn(number);
      const currencies = new Set((here.length > 0 ? here : rows).map((x) => x.currency));
      if (currencies.size === 0) currencies.add('CHF');
      for (const currency of currencies) out.push({ number, account, currency, rows, books: this.booksOf(rows, currencies, currency), banks: here.filter((x) => x.currency === currency) });
    }
    return out;
  }

  /** Whether nothing at all is left on an account, in francs or in any other currency. */
  bare(rows) {
    return total(rows, 'francs') === 0 && ['EUR', 'USD'].every((x) => total(rows.filter((row) => row.currency === x), 'minor') === 0);
  }

  /** The books' side by the test's own sum, null where the bookings do not say it. */
  booksOf(rows, currencies, currency) {
    if (currencies.size > 1) return this.bare(rows) && !rows.some((x) => x.currency === 'CHF') ? 0 : null;
    if (currency === 'CHF') return total(rows, 'francs');
    return rows.every((x) => x.currency === currency) ? total(rows, 'minor') : null;
  }

  setOf(place) {
    return place.banks.map((x) => x.iban).sort().join(',');
  }

  /** What the bank truly holds on a line: the bank accounts that stand there, and money no bank account was linked for. */
  truthAt(place) {
    return this.banks.filter((x) => x.number === place.number && x.currency === place.currency).reduce((sum, x) => sum + this.truthOf(x), 0);
  }

  /** The bank's balance somebody gave for a line: by statement, or typed for the bank accounts that stand there now. */
  givenBy(place) {
    const covering = (since) => {
      // One that cannot tell gives nothing, but on a changed bank account it is the last word all the same.
      const speaks = (x, s) => (s.minor === null ? !since && x.changed !== undefined : s.currency === x.currency) && s.from <= DAY && s.to >= DAY && (!since || s.seq > (x.changed ?? 0));
      const found = place.banks.map((x) => x.statements.findLast((s) => speaks(x, s)));
      return found.length > 0 && found.every((s) => s !== undefined) ? found : null;
    };
    const now = covering(true);
    if (now !== null) return total(now, 'minor');
    const typed = this.typed.get(`${place.number} ${place.currency}`);
    if (typed === undefined || typed.set !== this.setOf(place)) return null;
    // A statement from before the change is no proof, and it does not bring back a figure it had contradicted.
    const before = covering(false);
    return before !== null && before.some((s) => s.seq > typed.seq) && (before.some((s) => s.minor === null) || total(before, 'minor') !== typed.minor) ? null : typed.minor;
  }

  /** Whether a bank account said nothing that asks for a balance: no line, no money, no statement that cannot tell, and no change since it last said so. */
  silent(bank) {
    const told = bank.statements.filter((s) => s.minor !== null);
    if (told.length < bank.statements.length && !told.some((s) => s.currency === bank.currency && s.from <= DAY && s.to >= DAY && s.seq > (bank.changed ?? 0))) return false;
    const last = told.toSorted(later).at(-1);
    return bank.lines === 0 && (last?.minor ?? 0) === 0 && (bank.changedOn === null || (last !== undefined && last.to > bank.changedOn && last.seq > bank.changed));
  }

  /** A statement of December and January without a line in it: money came in both months, and it cannot tell the 31st. */
  cannotTell(bank) {
    const [from, to, january] = ['2026-12-01', '2027-01-31', this.r.int(1, 90) * 10000];
    const opening = this.truthOf(bank, '2026-11-30');
    if (this.r.chance(0.6)) bank.moves.push({ day: '2026-12-20', minor: this.r.int(1, 90) * 10000, currency: bank.currency });
    if (this.r.chance(0.3)) this.change(bank, { name: `${bank.name} neu` });
    if (!this.read(bank, { from, to, opening, closing: this.truthOf(bank) + january, entries: [] }).ok) return;
    bank.moves.push({ day: '2027-01-15', minor: january, currency: bank.currency });
    bank.freeFrom = NEVER;
    bank.statements.push({ from, to, minor: null, currency: bank.currency, seq: (this.seq += 1) });
    if (this.bare(this.rowsOn(bank.number))) this.met.add('a statement that cannot tell, nothing booked');
    if (this.r.chance(0.4)) this.change(bank, { name: `${bank.name} neu` });
  }

  /**
   * The last page of an MT940 statement whose first page nobody read. One that closes on the 31st tells the balance; one that
   * begins in January tells nothing of it, asks about an account nobody knows, and takes no figure away.
   */
  lastPage(bank, closesOnTheDay) {
    if (!closesOnTheDay && this.r.chance(0.5)) this.change(bank, { name: `${bank.name} neu` });
    const [from, to] = closesOnTheDay ? ['2026-12-15', DAY] : ['2027-01-10', '2027-01-31'];
    const balance = (tag, day, minor) => `:${tag}:${minor < 0 ? 'D' : 'C'}${day.slice(2).replaceAll('-', '')}${bank.currency}${String(Math.trunc(Math.abs(minor) / 100))},${String(Math.abs(minor) % 100).padStart(2, '0')}`;
    const closing = this.truthOf(bank, to);
    const content = [`:20:S${this.seq}`, `:25:${bank.iban}`, ':28C:77/2', balance('60M', from, this.truthOf(bank, from)), balance('62F', to, closing), '-', ''].join('\n');
    const res = this.b.call('import_bank_statement', { bankAccountId: bank.id, content, format: 'mt940', idempotencyKey: `last-${bank.iban}-${to}` });
    if (!res.ok || res.statements?.some((s) => s.outcome !== 'imported')) return;
    bank.statements.push({ from, to, minor: closesOnTheDay ? closing : null, currency: bank.currency, seq: (this.seq += 1) });
    bank.freeFrom = NEVER;
    this.met.add(closesOnTheDay ? 'a last page alone' : 'a later page alone');
    if (!closesOnTheDay && bank.changed !== undefined) this.met.add('a later page alone, on a changed bank account');
  }

  /** Why a green point has no right to be green, by name; empty when it has. */
  unearned() {
    const places = this.places();
    if (places.length === 0) return ['a list without a line'];
    const out = [];
    let certain = true;
    const sums = new Map();
    const add = (currency, minor) => sums.set(currency, (sums.get(currency) ?? 0) + minor);
    for (const place of places) {
      const given = this.givenBy(place);
      const typed = this.typed.get(`${place.number} ${place.currency}`);
      const holds = typed !== undefined && typed.set === this.setOf(place);
      if (place.books === null || (holds && typed.minor !== this.truthAt(place))) certain = false;
      else add(place.currency, place.books);
      const agrees = place.books !== null && given === place.books;
      const confirmed = place.books === null && given !== null && holds && typed.ok && typed.bookings === place.rows.length;
      const neverSpokenOf = given === null && this.bare(place.rows) && (typed?.minor ?? 0) === 0 && place.rows.every((x) => x.day < YEAR_START) && place.banks.every((x) => this.silent(x));
      if (!agrees && !confirmed && !neverSpokenOf) out.push(this.nameOf(place, given));
    }
    if (!certain || out.length > 0) return out;
    // The old and the new account of a moved bank account together: what the banks hold against every booking.
    for (const x of this.banks) {
      // §12.5: an old statement of 0.00 with money arriving after it is money the book never heard of.
      const heard = this.rowsOn(x.number).length > 0 || x.lines > 0 || x.statements.some((s) => s.minor !== 0) || x.changedOn !== null || this.typed.has(`${x.number} ${x.currency}`);
      if (heard) add(x.currency, -this.truthOf(x));
    }
    return [...sums].filter(([, minor]) => minor !== 0).map(([currency, minor]) => `the banks and the bookings differ by ${major(minor)} ${currency}`);
  }

  /** §12.5: money the books still show where a bank account left and no line is kept. The bank was compared, this is counted. */
  leftover() {
    const kept = new Set(this.places().map((x) => x.number));
    const from = new Set(this.banks.flatMap((x) => x.cameFrom));
    return [...from].filter((number) => !kept.has(number) && !this.bare(this.rowsOn(number))).length;
  }

  nameOf({ number, account, currency, banks, books, rows }, given) {
    const notes = this.notes.get(number) ?? new Set();
    const lapsed = banks.filter((x) => x.statements.some((s) => s.to >= DAY && s.from <= DAY && s.seq < (x.changed ?? 0)));
    if (lapsed.some((x) => x.otherBank)) return 'the statement of the old bank proves the new one';
    if (lapsed.length > 0) return 'a statement from before a change';
    if (notes.has('space')) return 'a number with a space';
    if (account.type === 'liability') return 'an account of type liability';
    if (banks.length === 0 && number.startsWith('100')) return `bank money on ${number}`;
    if (notes.has('the bank accounts changed after typing') && this.typed.has(`${number} ${currency}`)) return 'the bank accounts changed after typing';
    for (const name of ['a statement of the year before', 'a statement with an ignored line', 'a statement with an open line']) if (notes.has(name)) return name;
    const left = banks.flatMap((x) => x.cameFrom);
    if (left.includes('1000')) return 'a bank account that left money on 1000';
    if (left.some((x) => this.tills.has(x))) return 'a bank account that left money on a till';
    if (left.some((x) => !inList(x))) return 'a bank account that left money outside the list';
    if (left.some((x) => !this.bare(this.rowsOn(x)))) return 'a bank account that left money on another bank account';
    if (notes.has('currency')) return 'a bank account whose currency changed';
    if (banks.some((x) => x.changedOn !== null)) return 'a changed bank account nobody gave a balance for';
    if (books === 0 && !this.bare(rows)) return 'euros left at no francs';
    return `not compared: ${number} ${currency}, books ${books}, given ${given}`;
  }

  // --- The page ------------------------------------------------------------------------------------

  start() {
    this.runId = this.b.must('checklist_start', { templateId: 'year_close', period: '2026' }).runId;
  }

  point() {
    return this.b.must('checklist_get', { runId: this.runId }).items.find((i) => i.itemId === POINT);
  }

  /** Type `{ number, currency, minor, ok }` for each line: in one text, else line by line. Answers what was refused. */
  type(said) {
    if (said.length === 0) return [];
    const ref = said.map((x) => `${x.number} ${x.currency} ${major(x.minor)}${x.ok ? ' ok' : ''}`).join('; ');
    const res = this.b.call('checklist_item_complete', { runId: this.runId, itemId: TYPED, evidence: { kind: 'signoff', ref } });
    if (!res.ok) return said.length > 1 ? said.flatMap((x) => this.type([x])) : [{ ...said[0], res }];
    for (const { number, currency, minor, ok } of said) {
      const banks = this.banks.filter((x) => x.linked && x.number === number && x.currency === currency);
      this.typed.set(`${number} ${currency}`, { minor, ok, set: this.setOf({ banks }), bookings: this.rowsOn(number).length, seq: (this.seq += 1) });
    }
    return [];
  }

  /** A person answers what the page asks: with the truth and now and then a lie, or without a care with what the books say. */
  answer(careless) {
    const answers = [];
    for (const line of this.point().validationResult.figures.lines ?? []) {
      if (['equal', 'confirmed', 'empty'].includes(line.status)) continue;
      const unclear = line.booksMinor === undefined;
      if (line.from === 'statement' && !unclear) continue;
      const number = line.account.replace(/\s/g, '');
      const truth = this.truthAt({ number, currency: line.currency });
      const said = careless ? (line.booksMinor ?? truth) : truth + (this.r.chance(0.08) ? 100 : 0);
      answers.push({ number, currency: line.currency, minor: line.from === 'statement' ? line.bankMinor : said, ok: unclear });
    }
    this.type(answers);
  }
}

const bankOn = (number) => (w) => {
  const bank = w.bank(number, w.r.pick(['CHF', 'CHF', 'EUR']));
  if (w.r.chance(0.7)) w.money(bank);
  if (number === '1000' && w.r.chance(0.3)) w.move(bank, '1026');
};

/** What can happen to a book. Every book draws each with a chance of at least one in four, in random order. */
const EVENTS = {
  'bank on 1000': bankOn('1000'),
  'bank on 1005': bankOn('1005'),
  'bank on 1010': bankOn('1010'),
  'bank on 1025': bankOn('1025'),
  'bank on 1410': (w) => {
    const bank = w.bank('1410', 'CHF');
    w.money(bank);
    if (w.r.chance(0.6)) w.move(bank, w.r.pick(['1020', '1035']));
  },
  'second bank account': (w) => {
    const other = w.linked();
    if (other === null) return;
    const bank = w.bank(other.number, w.r.chance(0.6) ? other.currency : other.currency === 'CHF' ? 'EUR' : 'CHF');
    if (w.r.chance(0.5)) w.money(bank);
  },
  move: (w) => w.move(w.linked((x) => x.number !== '1020') ?? w.linked(), w.r.pick(['1020', '1025', '1026', '1005'])),
  'another move': (w) => w.move(w.linked(), w.r.pick(['1020', '1026', '1010'])),
  'changed currency': (w) => {
    const bank = w.linked((x) => x.freeFrom <= DAY);
    const currency = bank?.currency === 'CHF' ? 'EUR' : 'CHF';
    // The bank paid the old account out: it holds nothing in the new currency yet.
    if (bank === null || !w.change(bank, { currency })) return;
    if (w.rowsOn(bank.number).length > 0) w.note(bank.number, 'currency');
    bank.currency = currency;
  },
  'changed IBAN': (w) => {
    const bank = w.linked((x) => x.freeFrom <= '2026-12-05') ?? w.linked();
    if (bank === null) return;
    if (bank.freeFrom <= '2026-12-05' && w.r.chance(0.6)) w.statement(bank, '2026-12-01', DAY, w.r.pick(['none', 'booked']));
    w.ibans += 1;
    const iban = ibanOf(w.ibans);
    if (!w.change(bank, { iban })) return;
    bank.iban = iban;
    if (!bank.statements.some((s) => s.to >= DAY)) return;
    // Another bank: what it holds is its own, and it has not given a balance yet.
    w.met.add('statement read, then another bank');
    bank.otherBank = true;
    bank.oldLines = bank.moves.some((m) => m.ref !== undefined && m.day > '2026-11-30');
    bank.moves = [{ day: '2026-11-28', minor: w.r.int(1, 90) * 10000, currency: bank.currency }];
    bank.freeFrom = '2026-12-05';
    if (w.runId === undefined || w.r.chance(0.3)) return;
    // The press takes the old bank's balance over, the new bank says its own, and somebody saves the bank account.
    const old = bank.statements.findLast((s) => s.to >= DAY && s.currency === bank.currency);
    if (old === undefined) return;
    const refused = w.type([{ number: bank.number, currency: bank.currency, minor: old.minor, ok: false }]);
    w.statement(bank, '2026-12-01', w.r.pick([DAY, '2027-01-10']), 'none');
    if (refused.length === 0 && bank.statements.at(-1) !== old) w.met.add('taken over, then the new bank speaks, then a save');
    w.change(bank, { name: `${bank.name} neu` });
  },
  'new name': (w) => {
    const bank = w.linked((x) => x.freeFrom <= '2026-12-05') ?? w.linked();
    if (bank === null) return;
    if (w.runId !== undefined && bank.freeFrom <= '2026-12-05') {
      const books = total(w.rowsOn(bank.number), 'francs');
      const refused = w.type([{ number: bank.number, currency: bank.currency, minor: books, ok: false }]);
      w.statement(bank, '2026-12-01', DAY, 'open');
      if (refused.length === 0 && bank.statements.at(-1)?.to === DAY) w.met.add('typed, another statement, then a new name');
    }
    w.change(bank, { name: `${bank.name} neu` });
  },
  'never linked, francs': (w) => w.money(w.bank(w.r.pick(['1005', '1030']), 'CHF', false)),
  'never linked, dollars': (w) => w.money(w.bank('1050', 'USD', false)),
  'a liability': (w) => {
    w.account('1021', 'liability');
    w.money(w.bank('1021', 'CHF', false), -w.r.int(1, 40) * 10000);
  },
  'a till where a bank account stood': (w) => {
    const bank = w.bank('1006', 'CHF');
    w.money(bank);
    w.move(bank, w.r.pick(['1020', '1036']));
    if (bank.number === '1006') return;
    w.b.must('create_cash_register', { name: 'Marktkasse', ledgerAccountId: w.accounts.get('1006').id });
    w.tills.add('1006');
  },
  'statement of November': (w) => {
    const bank = w.r.chance(0.5) ? w.bank('1027', 'CHF') : w.linked((x) => x.freeFrom <= '2026-11-01');
    if (bank !== null) w.statement(bank, '2026-11-01', '2026-11-30', w.r.pick(['open', 'ignored', 'booked', 'none']));
  },
  'statement of the year before': (w) => {
    const bank = w.r.chance(0.5) ? w.bank('1028', 'CHF') : w.linked((x) => x.freeFrom <= '2025-11-01' && x.moves.length === 0);
    if (bank !== null) w.statement(bank, '2025-11-01', '2025-11-30', w.r.pick(['open', 'ignored', 'booked']));
  },
  'statement to the day': (w) => {
    const bank = w.linked((x) => x.freeFrom <= '2026-12-05');
    if (bank !== null) w.statement(bank, '2026-12-01', DAY, w.r.pick(['none', 'none', 'open', 'booked']));
  },
  'statement over the year end': (w) => {
    const bank = w.linked((x) => x.freeFrom <= '2026-12-05');
    if (bank === null) return;
    if (w.r.chance(0.6)) w.statement(bank, '2026-12-01', DAY, w.r.pick(['none', 'open', 'booked']));
    w.overTheYearEnd(bank);
  },
  'statement that cannot tell': (w) => {
    const bank = w.linked((x) => x.freeFrom <= '2026-12-05');
    if (bank !== null) w.cannotTell(bank);
  },
  'last page of a statement': (w) => {
    const bank = w.linked((x) => x.freeFrom <= '2026-12-05');
    if (bank !== null) w.lastPage(bank, w.r.chance(0.5));
  },
  'francs on a euro account': (w) => {
    const bank = w.linked((x) => x.currency === 'EUR' && x.freeFrom <= DAY) ?? w.bank('1029', 'EUR');
    const day = w.dayFor(bank);
    bank.moves.push({ day, minor: 100000, currency: 'EUR' });
    w.book(bank.number, 'CHF', 96000, day);
  },
  'euros on a franc account': (w) => {
    const bank = w.linked((x) => x.currency === 'CHF' && x.freeFrom <= DAY);
    if (bank === null) return;
    const day = w.dayFor(bank);
    bank.moves.push({ day, minor: 9600, currency: 'CHF' });
    w.book(bank.number, 'EUR', 10000, day);
  },
  'euros left at no francs': (w) => {
    const { number } = w.bank('1031', 'CHF');
    w.book(number, 'EUR', 100000, '2025-01-10', '0.9000');
    w.book(number, 'EUR', -90000, '2025-02-10', '1.0000');
  },
  'money nobody booked': (w) => {
    const bank = w.linked((x) => x.freeFrom <= DAY);
    if (bank !== null) bank.moves.push({ day: w.dayFor(bank), minor: 50000, currency: bank.currency });
  },
  'raw: a number with a space': (w) => {
    w.money(w.bank('1033', 'CHF', false));
    w.b.db.prepare("UPDATE account SET number = '10 33' WHERE id = ?").run(w.accounts.get('1033').id);
    w.note('1033', 'space');
  },
  'raw: a link from before the check': (w) => {
    const bank = w.bank('1034', 'CHF');
    w.b.db.prepare('UPDATE bank_account SET ledger_account_id = ? WHERE id = ?').run(w.account('1420'), bank.id);
    bank.number = '1420';
    w.money(bank);
    if (w.r.chance(0.5)) w.move(bank, w.r.pick(['1020', '1037']));
  },
};

/** The books share a store, and each statement is compiled once in it: that is most of the time a book takes. */
function quick(store) {
  const prepare = store.db.prepare.bind(store.db);
  const compiled = new Map();
  store.db.prepare = (sql) => compiled.get(sql) ?? compiled.set(sql, prepare(sql)).get(sql);
}

function build(seed, beside) {
  const r = random(seed);
  const b = book(beside === undefined ? {} : { beside });
  if (beside === undefined) quick(b.store);
  b.must('settings_set', { key: 'payments.money_accounts', value: 'any_asset' });
  b.must('settings_set', { key: 'cash.registers', value: 'several' });
  const w = new World(b, r);
  if (r.chance(0.05)) {
    // Raw: a chart of its own, without an account the list could name.
    for (const number of [...w.accounts.keys()].filter((x) => inList(x) && x !== '1000')) {
      b.db.prepare('DELETE FROM account WHERE workspace_id = ? AND id = ?').run(b.workspaceId, w.accounts.get(number).id);
      w.accounts.delete(number);
    }
    return { b, w, events: [] };
  }
  if (r.chance(0.85)) w.money(w.bank('1020', 'CHF'));
  return { b, w, events: r.shuffle(Object.keys(EVENTS).filter(() => r.chance(0.27))) };
}

/** «Green is earned»: whatever happens to a book, a green point was compared. Answers what broke, by name. */
function earned({ w, events }) {
  const broken = [];
  let leftover = 0;
  const look = (after) => {
    if (w.point().status !== 'done') return;
    for (const name of w.unearned()) broken.push({ name, after });
    leftover = Math.max(leftover, w.leftover());
  };
  const careless = w.r.chance(0.6);
  const cut = w.r.int(0, events.length);
  for (const name of events.slice(0, cut)) EVENTS[name](w);
  w.start();
  look('start');
  w.answer(careless);
  look('typing');
  for (const name of events.slice(cut)) {
    EVENTS[name](w);
    look(name);
    if (w.r.chance(0.5)) {
      w.answer(careless);
      look(`typing after ${name}`);
    }
  }
  w.answer(careless);
  look('typing at the end');
  return { broken, leftover };
}

/** «Green can be reached»: book what the bank has and the books lack, type every true figure, and the point is green. */
function reached({ w, events }) {
  const cut = w.r.int(0, events.length);
  for (const name of events.slice(0, cut)) EVENTS[name](w);
  w.start();
  w.answer(false);
  for (const name of events.slice(cut)) EVENTS[name](w);
  const broken = [];
  if (w.places().length === 0) return { broken, leftover: 0 };
  // Beside a bank account the book knows, one it does not know is a difference until somebody links it.
  for (const bank of w.banks) if (!bank.linked && w.linked((x) => x.number === bank.number) !== null) w.link(bank);
  for (const place of w.places()) if (place.books !== null) w.book(place.number, place.currency, w.truthAt(place) - place.books, '2026-12-30');
  const places = w.places().map((place) => ({ number: place.number, currency: place.currency, minor: w.truthAt(place), ok: place.books === null, banks: place.banks.length }));
  for (const { number, currency, banks, res } of w.type(places)) {
    broken.push({ name: `a line ${banks === 0 ? 'without' : 'with'} a bank account cannot be answered: ${res.error} ${res.reason ?? ''}`.trim(), after: `${number} ${currency}` });
  }
  const point = w.point();
  if (point.status !== 'done' && broken.length === 0) {
    const open = (point.validationResult.figures.lines ?? []).filter((l) => !['equal', 'confirmed', 'empty'].includes(l.status));
    broken.push({ name: `not green with every true figure typed: ${[...new Set(open.map((l) => l.status))].join(', ')}`, after: open.map((l) => `${l.account} ${l.currency}`).join(', ') });
  }
  return { broken, leftover: 0 };
}

/**
 * Run the books `from` to `to`: what broke, how often each event was drawn and each pair was met, and in how many green
 * books the leftover of §12.5 stood.
 */
export function run(kind, from, to) {
  const broken = [];
  const met = new Map();
  let leftover = 0;
  let beside;
  for (let seed = from; seed <= to; seed += 1) {
    if ((seed - from) % 40 === 0) {
      beside?.db.close();
      beside = undefined;
    }
    const made = build(seed, beside);
    beside ??= made.b;
    const result = (kind === 'earned' ? earned : reached)(made);
    for (const x of result.broken) broken.push({ seed, ...x });
    if (result.leftover > 0) leftover += 1;
    for (const name of [...made.w.met, ...made.events]) met.set(name, (met.get(name) ?? 0) + 1);
  }
  beside?.db.close();
  return { broken, met, leftover };
}

export const EVENT_NAMES = Object.keys(EVENTS);
