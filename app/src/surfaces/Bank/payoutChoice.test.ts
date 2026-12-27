/**
 * A42 section 19, the chooser's pure part: the rows read from `settlement_payout_for_bank_line`, their order, and
 * TILL's order for «Alle Paare». SYNTHETIC DATA ONLY: every id, day and figure here is invented.
 */
import { describe, expect, it } from 'vitest';

import { chooserLayoutOf, nextSort, pairInOrder, payoutCandidatesOf, sortCandidates } from './payoutChoice';

const match = (id: string, day: string, events: [string, number][]) => ({
  system: 'kurswerk',
  processor: 'zahlfix',
  clearingAccountId: 'acc_1',
  payoutEventId: id,
  payoutId: `ZF-${id}`,
  day,
  amountMinor: -10_000,
  dayDistance: 1,
  composition: { events: events.map(([kind, amountMinor], i) => ({ eventId: `${id}_${i}`, kind, amountMinor })) },
});
const BODY = {
  ok: true,
  day: '2026-10-24',
  answer: 'pick',
  matches: [
    match('p1', '2026-10-22', [['sale', 6_000], ['sale', 4_500], ['processing_fee', -350], ['refund', -150], ['bank_payout', -10_000]]),
    match('p2', '2026-10-25', [['sale', 10_200], ['platform_fee', -120], ['processing_fee', -80], ['bank_payout', -10_000]]),
  ],
  offered: [],
};

describe('payoutCandidatesOf', () => {
  it('reads each payout with the count of its sales and the sums of its fees and refunds, from its own events', () => {
    const { answer, candidates } = payoutCandidatesOf(BODY);
    expect(answer).toBe('pick');
    expect(candidates).toEqual([
      { system: 'kurswerk', processor: 'zahlfix', payoutEventId: 'p1', number: 'ZF-p1', day: '2026-10-22', amountMinor: 10_000, apartDays: 2, sales: 2, feesMinor: 350, refundsMinor: 150 },
      { system: 'kurswerk', processor: 'zahlfix', payoutEventId: 'p2', number: 'ZF-p2', day: '2026-10-25', amountMinor: 10_000, apartDays: -1, sales: 1, feesMinor: 200, refundsMinor: 0 },
    ]);
  });

  it('a line a person called no payout shows what it would be offered, never its (empty) matches', () => {
    const said = payoutCandidatesOf({ ...BODY, answer: 'no_payout', matches: [], offered: BODY.matches });
    expect(said.answer).toBe('no_payout');
    expect(said.candidates.map((c) => c.payoutEventId)).toEqual(['p1', 'p2']);
    expect(payoutCandidatesOf({ ...BODY, offered: BODY.matches, matches: [] }).candidates).toEqual([]);
  });

  it('a payout without a number is named by its event, and anything unreadable is left out, never guessed', () => {
    const { candidates } = payoutCandidatesOf({ day: '2026-10-24', answer: 'pick', matches: [{ ...match('p3', '2026-10-24', []), payoutId: null }, { system: 'kurswerk' }, null, 'x'] });
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({ number: 'p3', apartDays: 0, sales: 0, feesMinor: 0, refundsMinor: 0 });
    expect(payoutCandidatesOf(null)).toEqual({ answer: 'none', candidates: [] });
  });
});

describe('the order of the rows', () => {
  const rows = payoutCandidatesOf(BODY).candidates;
  it('stands as the engine gave it until a head is clicked: up, then it turns on every click', () => {
    expect(sortCandidates(rows, null).map((c) => c.payoutEventId)).toEqual(['p1', 'p2']);
    const up = nextSort(null, 'fees');
    expect(up).toEqual({ key: 'fees', dir: 1 });
    expect(sortCandidates(rows, up).map((c) => c.payoutEventId)).toEqual(['p2', 'p1']);
    const down = nextSort(up, 'fees');
    expect(sortCandidates(rows, down).map((c) => c.payoutEventId)).toEqual(['p1', 'p2']);
    expect(nextSort(down, 'fees')).toEqual({ key: 'fees', dir: 1 });
    expect(nextSort(down, 'day')).toEqual({ key: 'day', dir: 1 });
  });
  it('equal rows stand by their day, oldest first, whatever order they came in', () => {
    const three = payoutCandidatesOf({ answer: 'pick', day: '2026-10-15', matches: [match('n', '2026-10-14', [['sale', 100]]), match('o', '2026-10-12', [['sale', 100]]), match('l', '2026-10-16', [['sale', 100]])] }).candidates;
    expect(sortCandidates(three, { key: 'refunds', dir: 1 }).map((c) => c.payoutEventId)).toEqual(['o', 'n', 'l']);
  });
  it('sorts by every column and keeps the given order for equal rows', () => {
    expect(sortCandidates(rows, { key: 'sales', dir: 1 }).map((c) => c.sales)).toEqual([1, 2]);
    expect(sortCandidates(rows, { key: 'apart', dir: 1 }).map((c) => c.apartDays)).toEqual([-1, 2]);
    expect(sortCandidates(rows, { key: 'refunds', dir: -1 }).map((c) => c.refundsMinor)).toEqual([150, 0]);
    expect(sortCandidates(rows, { key: 'number', dir: -1 }).map((c) => c.number)).toEqual(['ZF-p2', 'ZF-p1']);
    const twins = [rows[0], { ...rows[0], payoutEventId: 'twin' }] as typeof rows;
    expect(sortCandidates(twins, { key: 'day', dir: -1 }).map((c) => c.payoutEventId)).toEqual(['p1', 'twin']);
  });
});

describe('pairInOrder («Alle Paare»)', () => {
  const rows = payoutCandidatesOf(BODY).candidates;
  it('gives each line, by day, the latest free payout that is not after it', () => {
    expect(pairInOrder([{ id: 'b', day: '2026-10-27' }, { id: 'a', day: '2026-10-24' }], rows)).toEqual({ a: 'p1', b: 'p2' });
  });
  it('leaves a line without a payout when none came before it, and never gives one payout to two lines', () => {
    expect(pairInOrder([{ id: 'a', day: '2026-10-21' }, { id: 'b', day: '2026-10-23' }, { id: 'c', day: '2026-10-23' }], rows)).toEqual({ a: null, b: 'p1', c: null });
  });
});

it('the layout setting: rows unless it names one of the two others', () => {
  expect(chooserLayoutOf(undefined)).toBe('rows');
  expect(chooserLayoutOf('rows')).toBe('rows');
  expect(chooserLayoutOf('field')).toBe('field');
  expect(chooserLayoutOf('pairs')).toBe('pairs');
  expect(chooserLayoutOf('anything')).toBe('rows');
});
