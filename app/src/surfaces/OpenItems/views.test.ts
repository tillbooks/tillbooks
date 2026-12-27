import { describe, expect, it } from 'vitest';

import { creditText } from './shared';
import { parseOpenItems } from './model';
import { ageOf, customerInScope, customerRows, invoiceRows, neighbour, queueOf, sumBase, weekNumber, weeksOf, type InvoiceRow } from './views';
import work from './list-open-items.worklist.fixture.json';

const view = parseOpenItems(work as unknown as Record<string, unknown>)!;
const customers = customerRows(view);
const row = (date: string | null): InvoiceRow => ({ ...customers[0]!.invoices[0]!, expected: { date, reason: null, delayDays: 0, source: 'all', samples: 9 } as InvoiceRow['expected'] });

describe('the rows of the views, out of the engine\'s answer', () => {
  it('a customer owes what their invoices ask for; a credit stands beside it and is never netted away', () => {
    for (const c of customers) expect(c.baseMinor).toBe(sumBase(c.invoices));
    const all = sumBase(invoiceRows(customers));
    const waiting = customers.reduce((n, c) => n + c.creditBaseMinor, 0);
    expect(waiting).toBeGreaterThan(0);
    expect(all - waiting).toBe(work.baseTotalOpenMinor);
    expect(customers.find((c) => c.customerName === 'Beispiel Gartenbau')).toMatchObject({ baseMinor: 0, invoices: [], creditBaseMinor: 25000 });
  });

  it('a EUR invoice its credit notes cover asks for nothing, and its rounding stays in the sum', () => {
    const group = view.worklist!.find((g) => g.customers.some((c) => c.claims.some((k) => k.documentId !== null && k.dueMinor > 0)))!;
    const customer = group.customers.find((c) => c.claims.some((k) => k.documentId !== null && k.dueMinor > 0))!;
    const covered = { ...customer.claims[0]!, documentId: 'covered', currency: 'EUR', dueMinor: 0, baseDueMinor: 1 };
    const [row] = customerRows({ ...view, worklist: [{ ...group, customers: [{ ...customer, claims: [covered] }] }] });
    expect(row).toMatchObject({ invoices: [], baseMinor: 0, creditBaseMinor: -1, creditNumbers: [] });
  });

  it('a customer with a credit and an invoice not due yet: the credit in full beside what is asked for, and no day late', () => {
    const [group] = view.worklist!;
    const customer = group!.customers.find((c) => c.claims.some((k) => k.documentId !== null && k.dueMinor > 0))!;
    const claim = customer.claims.find((k) => k.documentId !== null && k.dueMinor > 0)!;
    const claims = [
      { ...claim, currency: 'CHF', dueDate: '2027-01-31', daysOverdue: 0, dueMinor: 54050, baseDueMinor: 54050 },
      { ...claim, documentId: 'g', number: 'G-1', currency: 'CHF', dueDate: '2026-11-10', daysOverdue: 43, dueMinor: -60000, baseDueMinor: -60000 },
    ];
    const [row] = customerRows({ ...view, worklist: [{ ...group!, step: 'credit', customers: [{ ...customer, daysOverdue: 0, claims, credits: [{ currency: 'CHF', amountMinor: 60000 }] }] }] });
    expect(row).toMatchObject({ baseMinor: 54050, creditBaseMinor: 60000, days: 0, creditNumbers: ['G-1'] });
    expect(creditText(((_: string, v: { amount: string }) => v.amount) as never, row!, 'CHF')).toBe('600.00');
  });

  it('the queue begins with the longest overdue and goes around its ends', () => {
    const queue = queueOf(customers);
    expect(queue.map((c) => c.days)).toEqual([...queue.map((c) => c.days)].sort((a, b) => b - a));
    expect(neighbour(queue, queue.at(-1)!.key, 1)).toBe(queue[0]);
    expect(neighbour(queue, queue[0]!.key, -1)).toBe(queue.at(-1));
  });

  it('the search finds a customer by one of their invoice numbers', () => {
    const scope = { search: 'r-2026-0009', customerId: null, currency: null };
    expect(customers.filter((c) => customerInScope(c, scope)).map((c) => c.customerName)).toEqual(['Muster Holzbau AG']);
    expect(customers.filter((c) => customerInScope(c, { ...scope, search: '', currency: 'EUR' }))).toHaveLength(1);
  });
});

describe('the weeks', () => {
  it('at least eight, at most twelve with the short span, all of them with the long one', () => {
    expect(weeksOf([row('2026-12-24')], '2026-12-22', '12').weeks).toHaveLength(8);
    const far = [row('2027-05-06')];
    const short = weeksOf(far, '2026-12-22', '12');
    expect(short.weeks).toHaveLength(12);
    expect(short.keyOf(far[0]!)).toBe('later');
    const long = weeksOf(far, '2026-12-22', 'all');
    expect(long.keyOf(far[0]!)).toBe('2027-05-03');
    expect(long.weeks.at(-1)).toBe('2027-05-03');
  });

  it('a day that is past counts for this week, a day nobody can name for none', () => {
    const weeks = weeksOf([], '2026-12-22', '12');
    expect(weeks.keyOf(row('2026-11-01'))).toBe('2026-12-21');
    expect(weeks.keyOf(row(null))).toBe('none');
  });

  it('numbers weeks as ISO does over the turn of the year', () => {
    expect(['2026-12-21', '2026-12-28', '2027-01-04'].map(weekNumber)).toEqual([52, 53, 1]);
  });
});

it('the age groups follow the book\'s boundaries', () => {
  expect([0, 1, 30, 31, 90, 91].map((d) => ageOf(d, [30, 60, 90]))).toEqual([0, 1, 1, 2, 3, 4]);
});
