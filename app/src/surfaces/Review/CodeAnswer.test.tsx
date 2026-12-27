/**
 * «Ohne MWST-Code», answered in the opened booking (the owner's pick of 24.12.2026), and «Beantwortet» at the end. What must
 * hold: income is only corrected, a word names exactly what it is for, a lost answer repeats the same request, and what
 * was said comes back in one press. Invented data.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { axe } from 'jest-axe';

import { checks, entry, livingEngine, ok, reject, renderReview, transportOf, type Entry } from './review-test-support';

const ALL = ['review', 'manage_periods', 'post', 'read_master_data'];
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const cost = { income: false, payee: 'Verwaltung Birkenhof', costs: [{ accountId: 'acc_6000', number: '6000', name: 'Raumaufwand', always: true }] };
const asks = (codeQuestion: Record<string, unknown>, more: Record<string, unknown> = {}) => ({ reasons: [{ check: 'no_code' }], codeQuestion, ...more });
const said = { statementId: 's1', scope: 'supplier', entryId: 'e1', supplier: 'Verwaltung Birkenhof', account: { id: 'acc_6000', number: '6000', name: 'Raumaufwand' }, entryIds: ['e1', 'e2'], totalMinor: 20000, by: null, at: '2026-11-20T09:00:00Z' };
/** Open an entry and let its lines land. */
const open = async (id = 'e1') => {
  fireEvent.click(await screen.findByText(`Buchung ${id}`));
  await screen.findByText('6500 Büromaterial', { selector: 'td' });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
};


/** Two rents of one payee: a word for both, or for one, and the way back. */
function twoRents(more: Parameters<typeof livingEngine>[1] = {}) {
  let stands: 'all' | 'one' | null = null;
  const at = (e: Entry) => (stands === 'all' || (stands === 'one' && e.entryId === 'e1') ? e : { ...e, ...asks(cost) });
  return transportOf({
    review_checks: () => checks([entry('e1'), entry('e2')].map(at), { answered: stands === 'all' ? [said] : stands === 'one' ? [{ ...said, scope: 'entry', supplier: null, account: null, entryIds: ['e1'], totalMinor: 10000 }] : [] }),
    vat_no_code_state: (i) => {
      stands = i.takeBack !== undefined ? null : i.scope === 'supplier' ? 'all' : 'one';
      return ok({ statement: { statementId: 's1' } });
    },
    ...more,
  });
}
const without = (calls: Record<string, unknown>[]) => calls.map(({ workspaceId: _w, idempotencyKey: _k, ...rest }) => rest);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-20T09:00:00Z'));
});
afterEach(() => {
  vi.useRealTimers();
});

describe('Prüfung: a booking without a MWST code', () => {
  it('says what is missing and answers for everyone paid under that name; «Rückgängig» takes it back', async () => {
    const engine = twoRents();
    renderReview(engine.transport, { held: ALL });
    await open();
    expect(screen.getByText('Bei diesen Kosten fehlt der MWST-Code.')).toBeInTheDocument();
    press('Keine MWST, immer bei Verwaltung Birkenhof auf 6000');
    expect(await screen.findByText('Keine MWST: Verwaltung Birkenhof auf 6000, 2 Buchungen')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Auffällig/ })).toBeNull();
    press('Rückgängig');
    expect(await screen.findByText('Zurückgenommen, TILL fragt wieder')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Auffällig/ })).toHaveTextContent('2');
    expect(without(engine.of('vat_no_code_state'))).toEqual([{ entryId: 'e1', scope: 'supplier', accountId: 'acc_6000' }, { takeBack: 's1' }]);
  });

  it('answers for this booking alone, which stands under «Beantwortet» and is taken back there', async () => {
    const engine = twoRents();
    const { container } = renderReview(engine.transport, { held: ALL });
    await open();
    press('Keine MWST, nur diese Buchung');
    expect(await screen.findByText('Keine MWST: Beleg-Nr. 1')).toBeInTheDocument();
    expect(without(engine.of('vat_no_code_state'))).toEqual([{ entryId: 'e1' }]);
    const fold = screen.getByRole('button', { name: /^Beantwortet/ });
    expect(fold).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(fold);
    const list = screen.getByRole('list', { name: 'Beantwortet' });
    expect(list).toHaveTextContent('Buchung e1');
    expect(list).toHaveTextContent('nur diese Buchung, 15.11.');
    expect(await axe(container)).toHaveNoViolations();
    fireEvent.click(within(list).getByRole('button', { name: 'Buchung e1 zurücknehmen' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: /^Beantwortet/ })).toBeNull());
    expect(without(engine.of('vat_no_code_state'))[1]).toEqual({ takeBack: 's1' });
  });

  it('a payee answered for several bookings says the account, how many and who', async () => {
    renderReview(transportOf({ review_checks: checks([entry('e1'), entry('e2')], { answered: [said] }) }).transport, { held: ALL });
    const fold = await screen.findByRole('button', { name: /^Beantwortet/ });
    expect(fold).toHaveTextContent('2');
    fireEvent.click(fold);
    expect(screen.getByRole('list', { name: 'Beantwortet' })).toHaveTextContent(/Verwaltung Birkenhof.*immer auf 6000 Raumaufwand, 2 Buchungen.*200\.00.*20\.11\.2026/);
  });

  it('the head counts what was answered, not the whole bookings', async () => {
    renderReview(transportOf({ review_checks: checks([entry('e1'), entry('e2')], { answered: [{ ...said, totalMinor: 3000 }] }) }).transport, { held: ALL });
    expect(await screen.findByRole('button', { name: /^Beantwortet/ }).then((b) => b.closest('.rv-group'))).toHaveTextContent('30.00');
  });

  it('income is only corrected, and a cost without a printed name is answered alone', async () => {
    renderReview(transportOf({ review_checks: checks([entry('e1', asks({ income: true, payee: null, costs: [] })), entry('e2', asks({ ...cost, payee: null, costs: [{ ...cost.costs[0], always: false }] }))]) }).transport, { held: ALL });
    await open();
    expect(screen.getByText('Ein Ertrag ohne MWST-Code fehlt in der Abrechnung.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Keine MWST/ })).toBeNull();
    expect(screen.getByRole('link', { name: 'Korrigieren' })).toHaveAttribute('href', '/journal?entry=e1');
    await open('e2');
    expect(screen.getAllByRole('button', { name: /^Keine MWST/ }).map((b) => b.textContent)).toEqual(['Keine MWST, nur diese Buchung']);
  });

  it('offers the answer also where the usual code of the supplier says the reason', async () => {
    renderReview(transportOf({ review_checks: checks([entry('e1', { reasons: [{ check: 'tax', usualTaxCode: 'VB81', usualRateBp: 810, times: 4 }], codeQuestion: cost })]) }).transport, { held: ALL });
    await open();
    expect(screen.getByRole('button', { name: 'Keine MWST, nur diese Buchung' })).toBeInTheDocument();
  });

  it('a lost answer says so, and «Nochmals» repeats the very same request', async () => {
    let lost = true;
    const engine = twoRents({ vat_no_code_state: () => (lost ? { status: 0, body: { ok: false, error: 'transport_error' } } : ok({ statement: { statementId: 's1' } })) });
    renderReview(engine.transport, { held: ALL });
    await open();
    press('Keine MWST, nur diese Buchung');
    expect(await screen.findByText('Nicht gespeichert: keine Verbindung')).toBeInTheDocument();
    lost = false;
    press('Nochmals');
    await waitFor(() => expect(screen.queryByText(/Nicht gespeichert/)).toBeNull());
    const [first, second] = engine.of('vat_no_code_state');
    expect(second).toEqual(first);
  });

  it('a refusal says why, reads the list again and asks anew with a key of its own', async () => {
    const engine = twoRents({ vat_no_code_state: reject('already_stated') });
    renderReview(engine.transport, { held: ALL });
    await open();
    press('Keine MWST, nur diese Buchung');
    expect(await screen.findByText('Nicht gespeichert: Das hat inzwischen schon jemand beantwortet.')).toBeInTheDocument();
    await waitFor(() => expect(engine.of('review_checks')).toHaveLength(2));
    press('Nochmals');
    await waitFor(() => expect(engine.of('vat_no_code_state')).toHaveLength(2));
    expect(new Set(engine.of('vat_no_code_state').map((i) => i.idempotencyKey)).size).toBe(2);
  });

  it('without the right to post every act is a padlock, and nothing is taken back', async () => {
    const engine = transportOf({ review_checks: checks([entry('e1', asks(cost)), entry('e2')], { answered: [said] }) });
    renderReview(engine.transport, { held: ['review'] });
    await open();
    for (const name of ['Keine MWST', 'Korrigieren']) {
      const off = screen.getByRole('button', { name });
      expect(off).toHaveAttribute('aria-disabled', 'true');
      fireEvent.click(off);
    }
    fireEvent.click(screen.getByRole('button', { name: /^Beantwortet/ }));
    expect(screen.queryByRole('button', { name: /zurücknehmen/ })).toBeNull();
    expect(engine.of('vat_no_code_state')).toHaveLength(0);
  });

  it('a locked month only reads', async () => {
    renderReview(transportOf({ list_period_locks: ok({ locks: [{ period: '2026-11', kind: 'hard' }] }), review_checks: checks([entry('e1', asks(cost)), entry('e2')], { answered: [said] }) }).transport, { held: ALL });
    await open();
    expect(screen.getByText('Bei diesen Kosten fehlt der MWST-Code.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Keine MWST/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^Beantwortet/ }));
    expect(screen.queryByRole('button', { name: /zurücknehmen/ })).toBeNull();
  });

  it('one after the other: the answer stands with the entry, and what was answered below', async () => {
    renderReview(transportOf({ review_checks: checks([entry('e1', asks(cost)), entry('e2')], { answered: [said] }) }).transport, { held: ALL, prefs: { 'review.view': 'one_by_one' } });
    expect(await screen.findByRole('button', { name: 'Keine MWST, nur diese Buchung' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Beantwortet/ })).toBeInTheDocument();
  });

  it('presses in one breath are one answer, and an answer that comes after the month was left paints nothing there', async () => {
    let release: () => void = () => undefined;
    const engine = twoRents({ vat_no_code_state: () => new Promise((r) => { release = () => r(ok({ statement: { statementId: 's1' } })); }) });
    renderReview(engine.transport, { held: ALL });
    await open();
    const button = screen.getByRole('button', { name: 'Keine MWST, nur diese Buchung' });
    act(() => {
      button.click();
      button.click();
    });
    await waitFor(() => expect(engine.of('vat_no_code_state')).toHaveLength(1));
    press('Voriger Monat');
    await waitFor(() => expect(engine.of('review_checks').at(-1)?.period).toBe('2026-10'));
    await act(async () => release());
    await waitFor(() => expect(engine.of('review_checks').length).toBeGreaterThan(2));
    expect(engine.of('vat_no_code_state')).toHaveLength(1);
    expect(screen.queryByText(/^Keine MWST: /)).toBeNull();
  });

  it('a name this seat may not read is said to be hidden', async () => {
    renderReview(transportOf({ review_checks: checks([entry('e1'), entry('e2')], { answered: [{ ...said, supplier: null, supplierHidden: true }] }) }).transport, { held: ALL });
    fireEvent.click(await screen.findByRole('button', { name: /^Beantwortet/ }));
    expect(screen.getByRole('list', { name: 'Beantwortet' })).toHaveTextContent('Name nicht sichtbar');
  });
});
