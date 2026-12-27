/**
 * The other two views of the page Prüfung (A25 §11, `review.view`): the plain list, and one entry at a time. What must
 * hold beside the look: the view is the person's over the company's and acts at once, both say why an entry is odd, the
 * keys act only on an entry whose lines are on the screen, never twice for one press, and the queue goes on by itself.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { axe } from 'jest-axe';

import { namedSides } from './accountNames';
import type { ReviewEntry } from './model';
import { checks, entry, livingEngine, noReceipt, ok, reject, renderReview, transportOf } from './review-test-support';

const row = (id: string) => document.querySelector<HTMLElement>(`[data-rv-entry="${id}"]`) as HTMLElement;
const opener = (id: string) => within(row(id)).getByRole('button', { name: `Buchung ${id}` });
const settled = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
const shown = (id: string) => screen.findByRole('heading', { level: 2, name: `Buchung ${id}` });
/** The entry is shown and its lines are there: the keys are live. */
const live = async (id: string) => {
  await shown(id);
  await screen.findByRole('cell', { name: '6500 Büromaterial' });
  await looked();
};
/** Long enough to have looked: until then a press is the tail of a double on the entry before. */
const looked = () => act(() => new Promise((resolve) => window.setTimeout(resolve, 520)));
const key = (k: string, more: Record<string, unknown> = {}) => fireEvent.keyDown(document.activeElement as Element, { key: k, ...more });
const round = { reasons: [{ check: 'round', amountMinor: 100000 }] };
const LIST = { prefs: { 'review.view': 'list' } };
const ONE = { prefs: { 'review.view': 'one_by_one' } };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-20T09:00:00Z'));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Prüfung: which view', () => {
  it('the company sets it, a person may choose their own, and the gear changes it at once', async () => {
    const { transport } = transportOf({ review_checks: checks([entry('e1')], { view: { layout: 'one_by_one' } }) });
    const first = renderReview(transport);
    await live('e1');
    first.unmount();
    renderReview(transport, LIST);
    await screen.findByRole('columnheader', { name: /Status/ });
    fireEvent.click(document.querySelector('.surface-header-actions > :last-child button') as Element);
    // The checks hold in every view.
    expect(screen.getByText('Prüfen auf')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('radio', { name: 'Auffällige' }));
    expect(await screen.findByRole('button', { name: /^Unauffällig/ })).toBeInTheDocument();
    expect(screen.getByText('Prüfen auf')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('radio', { name: 'Einzeln' }));
    await live('e1');
    // What only a list has is not offered here.
    expect(screen.queryByText('MWST in der Liste')).toBeNull();
  });
});

describe('Prüfung as a plain list', () => {
  it('every entry stands in one list by date; the last column says the reason, the mark or the approval', async () => {
    const note = { text: 'Ist das privat?', by: 'u1', at: '2026-11-16T10:00:00Z', source: 'manual' };
    const { transport } = transportOf({ review_checks: checks([entry('e1', round), entry('e2', { status: 'flagged', note }), entry('e3', { status: 'flagged' }), entry('e4', { status: 'approved' }), entry('e5', noReceipt)]) });
    renderReview(transport, LIST);
    await screen.findByText('Buchung e1');
    expect([...document.querySelectorAll('[data-rv-entry]')].map((r) => r.getAttribute('data-rv-entry'))).toEqual(['e1', 'e2', 'e3', 'e4', 'e5']);
    expect(screen.queryByRole('button', { name: /^Unauffällig/ })).toBeNull();
    expect(row('e1')).toHaveTextContent('Runder Betrag');
    expect(row('e2')).toHaveTextContent('Markiert: Ist das privat?');
    expect(row('e3')).toHaveTextContent('Markiert');
    expect(row('e4')).toHaveTextContent('Freigegeben');
    expect(within(row('e5')).getAllByText('Kein Beleg')).toHaveLength(1);
    // The one without a receipt: the shared preview's own heading (h3) skips a level under a page of rows (asked for in the rulings file).
    fireEvent.click(opener('e5'));
    await screen.findByText('6500 Büromaterial', { selector: 'td' });
    expect(document.querySelectorAll('.rv-why')).toHaveLength(0);
    expect(await axe(document.body)).toHaveNoViolations();
  });

  it('«Alle» ticks what is not approved, and approving names exactly those', async () => {
    const engine = livingEngine([entry('e1'), entry('e2', { status: 'approved' }), entry('e3')]);
    renderReview(engine.transport, LIST);
    await screen.findByText('Buchung e1');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Alle sichtbaren auswählen' }));
    fireEvent.click(screen.getByRole('button', { name: '2 freigeben' }));
    await waitFor(() => expect(document.querySelector('.rv-pop')).not.toBeNull());
    fireEvent.click(within(document.querySelector('.rv-pop') as HTMLElement).getByRole('button', { name: 'Freigeben' }));
    await waitFor(() => expect(engine.of('approve_entries')).toHaveLength(1));
    expect(engine.of('approve_entries')[0]?.entries).toEqual([{ entryId: 'e1', seen: 'seen-e1' }, { entryId: 'e3', seen: 'seen-e3' }]);
    await waitFor(() => expect(row('e3')).toHaveTextContent('Freigegeben'));
  });

  it('a tick does not survive another view', async () => {
    renderReview(transportOf({ review_checks: checks([entry('e1'), entry('e2')]) }).transport, LIST);
    await screen.findByText('Buchung e1');
    fireEvent.click(within(row('e1')).getByRole('checkbox'));
    fireEvent.click(document.querySelector('.surface-header-actions > :last-child button') as Element);
    fireEvent.click(screen.getByRole('radio', { name: 'Einzeln' }));
    await shown('e1');
    fireEvent.click(screen.getByRole('radio', { name: 'Liste' }));
    await waitFor(() => expect(within(row('e1')).getByRole('checkbox')).not.toBeChecked());
  });

  it('after approving ticked entries the focus is on a row again', async () => {
    renderReview(livingEngine([entry('e1'), entry('e2')]).transport, LIST);
    await screen.findByText('Buchung e1');
    fireEvent.click(within(row('e1')).getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: /^1 freigeben/ }));
    await waitFor(() => expect(document.querySelector('.rv-pop')).not.toBeNull());
    fireEvent.click(within(document.querySelector('.rv-pop') as HTMLElement).getByRole('button', { name: 'Freigeben' }));
    await waitFor(() => expect(document.activeElement).toHaveClass('rv-opener'));
  });

  it('«Nächste öffnen» goes on to the next one that is not approved', async () => {
    const engine = livingEngine([entry('e1'), entry('e2', { status: 'approved' }), entry('e3')]);
    renderReview(engine.transport, { prefs: { 'review.view': 'list', 'review.after_approve': 'next' } });
    fireEvent.click(await screen.findByText('Buchung e1'));
    fireEvent.click(within(row('e1')).getByRole('button', { name: 'Freigeben' }));
    await waitFor(() => expect(opener('e3')).toHaveAttribute('aria-expanded', 'true'));
    await settled();
  });
});

describe('Prüfung one after the other', () => {
  it('shows the first one with its place; the approved ones are out of the queue; why it is odd stands with it, a sign in the queue', async () => {
    renderReview(transportOf({ review_checks: checks([entry('e1', { status: 'approved' }), entry('e2', round), entry('e3', { status: 'flagged' })]) }).transport, ONE);
    await live('e2');
    expect(row('e1')).toBeNull();
    expect(screen.getByText('1 von 2')).toBeInTheDocument();
    expect(document.querySelector('.rv-why')).toHaveTextContent('Runder Betrag');
    expect(within(row('e2')).getByTitle('Runder Betrag')).toBeInTheDocument();
    expect(within(row('e3')).queryByTitle('Runder Betrag')).toBeNull();
    for (const name of [/^Freigeben/, /^Markieren/]) expect(screen.getAllByRole('button', { name })).toHaveLength(1);
    expect(await axe(document.body)).toHaveNoViolations();
  });

  it('Enter approves and goes on, the arrows step, M marks and goes on, at the end it starts over', async () => {
    const engine = livingEngine([entry('e1'), entry('e2'), entry('e3')]);
    renderReview(engine.transport, ONE);
    await live('e1');
    expect(opener('e1')).toHaveFocus();
    key('Enter');
    await live('e2');
    await waitFor(() => expect(opener('e2')).toHaveFocus());
    expect(row('e1')).toBeNull();
    key('ArrowDown');
    await live('e3');
    expect(opener('e3')).toHaveFocus();
    key('ArrowUp');
    await live('e2');
    key('m');
    await live('e3');
    expect(engine.of('flag_entry').map((i) => i.entryId)).toEqual(['e2']);
    await waitFor(() => expect(opener('e3')).toHaveFocus());
    key('Enter');
    // The last one is done: what is left is the marked one.
    await live('e2');
    expect(engine.of('approve_entry').map((i) => i.entryId)).toEqual(['e1', 'e3']);
    expect(screen.getByRole('button', { name: 'Markierung aufheben' })).toBeInTheDocument();
  });

  it('no key acts before the lines are there, on a held key, with a modifier, after the chord of the menu, or while typing', async () => {
    let read: ((r: ReturnType<typeof ok>) => void) | null = null;
    const engine = livingEngine([entry('e1'), entry('e2')], { get_entry: () => new Promise((r) => { read = r; }) });
    renderReview(engine.transport, ONE);
    await shown('e1');
    key('Enter');
    key('m');
    await settled();
    await act(async () => read?.(ok({ lines: [{ id: 'l1', account: 'acc_6500', baseDebit: 1, baseCredit: 0, taxCode: null }], notes: [] })));
    await screen.findByRole('cell', { name: '6500 Büromaterial' });
    key('Enter', { repeat: true });
    key('m', { ctrlKey: true });
    key('g');
    key('m');
    const note = screen.getByRole('textbox', { name: 'Notiz' });
    note.focus();
    key('m');
    key('ArrowDown');
    await settled();
    expect([...engine.of('approve_entry'), ...engine.of('flag_entry')]).toHaveLength(0);
    await shown('e1');
  });

  it('the keys still work from the head of the page, and never from a popover', async () => {
    const engine = livingEngine([entry('e1'), entry('e2'), entry('e3')]);
    renderReview(engine.transport, ONE);
    await live('e1');
    act(() => screen.getByRole('button', { name: 'Voriger Monat' }).focus());
    key('ArrowDown');
    await live('e2');
    key('Enter');
    fireEvent.click(document.querySelector('.surface-header-actions > :last-child button') as Element);
    act(() => screen.getByRole('radio', { name: 'Einzeln' }).focus());
    key('m');
    await settled();
    expect([...engine.of('approve_entry'), ...engine.of('flag_entry')]).toHaveLength(0);
    // A click on plain text in the card leaves the focus on the page; the card is still over it.
    act(() => (document.activeElement as HTMLElement).blur());
    key('m');
    key('Enter');
    key('ArrowDown');
    await settled();
    await shown('e2');
    expect([...engine.of('approve_entry'), ...engine.of('flag_entry')]).toHaveLength(0);
    key('Escape');
    act(() => (document.activeElement as HTMLElement).blur());
    await looked();
    key('m');
    await live('e3');
    expect(engine.of('flag_entry')).toHaveLength(1);
  });

  it('two presses in one breath are one approval; Enter on another control is that control\'s own', async () => {
    const engine = livingEngine([entry('e1'), entry('e2'), entry('e3')]);
    renderReview(engine.transport, ONE);
    await live('e1');
    key('Enter');
    key('Enter');
    await live('e2');
    await settled();
    expect(engine.of('approve_entry').map((i) => i.entryId)).toEqual(['e1']);
    screen.getByRole('link', { name: 'Im Journal öffnen' }).focus();
    key('Enter');
    await settled();
    expect(engine.of('approve_entry')).toHaveLength(1);
  });

  it('the second press of a hasty double never means the entry that has just come up, by key or by button', async () => {
    const engine = livingEngine([entry('e1'), entry('e2'), entry('e3')]);
    renderReview(engine.transport, ONE);
    await live('e1');
    key('Enter');
    await shown('e2');
    await screen.findByRole('cell', { name: '6500 Büromaterial' });
    key('Enter');
    key('m');
    fireEvent.click(screen.getByRole('button', { name: /^Freigeben/ }));
    await settled();
    expect(engine.of('approve_entry').map((i) => i.entryId)).toEqual(['e1']);
    expect(engine.of('flag_entry')).toHaveLength(0);
    await looked();
    key('Enter');
    await live('e3');
    expect(engine.of('approve_entry').map((i) => i.entryId)).toEqual(['e1', 'e2']);
  });

  it('a double Enter on a button is that act alone: the focus moves to the row, the second press does not approve', async () => {
    const engine = livingEngine([entry('e1'), entry('e2', { status: 'flagged' })]);
    renderReview(engine.transport, ONE);
    await live('e1');
    key('ArrowDown');
    await live('e2');
    for (const [name, verb] of [[/^Markierung aufheben/, 'unflag_entry'], [/^Markieren/, 'flag_entry']] as const) {
      const button = await screen.findByRole('button', { name });
      act(() => button.focus());
      fireEvent.click(button);
      await waitFor(() => expect(engine.of(verb)).toHaveLength(1));
      await settled();
      act(() => (opener('e2') as HTMLElement).focus());
      key('Enter');
      await settled();
      await looked();
    }
    expect(engine.of('approve_entry')).toHaveLength(0);
  });

  it('nothing acts behind the help, nor after a press on something outside the page', async () => {
    const engine = livingEngine([entry('e1'), entry('e2')]);
    renderReview(engine.transport, ONE);
    await live('e1');
    const help = document.querySelector('.rv .help-trigger') as HTMLElement;
    fireEvent.click(help);
    await waitFor(() => expect(help).toHaveAttribute('aria-expanded', 'true'));
    act(() => (document.activeElement as HTMLElement).blur());
    key('Enter');
    key('m');
    key('Escape');
    await waitFor(() => expect(help).toHaveAttribute('aria-expanded', 'false'));
    const menu = (document.querySelector('body > div') as HTMLElement).appendChild(document.createElement('button'));
    act(() => menu.focus());
    act(() => menu.blur());
    key('Enter');
    key('m');
    menu.remove();
    await settled();
    expect([...engine.of('approve_entry'), ...engine.of('flag_entry')]).toHaveLength(0);
    fireEvent.pointerDown(document.querySelector('.rv-one-head') as Element);
    await looked();
    key('m');
    await live('e2');
    expect(engine.of('flag_entry')).toHaveLength(1);
  });

  it('the keys live on after a choice in a card and from a column head', async () => {
    const engine = livingEngine([entry('e1'), entry('e2'), entry('e3')]);
    renderReview(engine.transport, ONE);
    await live('e1');
    const card = document.body.appendChild(document.createElement('button'));
    fireEvent.pointerDown(card);
    act(() => card.focus());
    card.remove();
    key('ArrowDown');
    await shown('e2');
    act(() => (document.querySelector('.rv-queue .rv-head button') as HTMLElement).focus());
    key('ArrowDown');
    await shown('e3');
  });

  it('the second Enter of a double that closed a card is no act on the entry behind it', async () => {
    const engine = livingEngine([entry('e1'), entry('e2')]);
    renderReview(engine.transport, ONE);
    await live('e1');
    const item = document.body.appendChild(document.createElement('button'));
    act(() => item.focus());
    key('Enter');
    item.remove();
    key('Enter');
    key('m');
    await settled();
    await looked();
    fireEvent.pointerDown(document.querySelector('.rv-one-head') as Element);
    key('Enter');
    await settled();
    expect([...engine.of('approve_entry'), ...engine.of('flag_entry')]).toHaveLength(0);
    await looked();
    key('Enter');
    await live('e2');
    expect(engine.of('approve_entry')).toHaveLength(1);
  });

  it('a button waits for the lines as the keys do', async () => {
    const t = transportOf({ review_checks: checks([entry('e1')]), get_entry: () => new Promise(() => undefined) as never });
    renderReview(t.transport, ONE);
    await shown('e1');
    await looked();
    for (const name of [/^Freigeben/, /^Markieren/]) {
      expect(screen.getByRole('button', { name })).toHaveAttribute('aria-disabled', 'true');
      fireEvent.click(screen.getByRole('button', { name }));
    }
    await settled();
    expect([...t.of('approve_entry'), ...t.of('flag_entry')]).toHaveLength(0);
  });

  it('nothing acts behind a dialog', async () => {
    const engine = livingEngine([entry('e1'), entry('e2')]);
    renderReview(engine.transport, ONE);
    await live('e1');
    const dialog = document.body.appendChild(document.createElement('div'));
    dialog.setAttribute('aria-modal', 'true');
    key('Enter');
    key('m');
    await settled();
    dialog.remove();
    expect([...engine.of('approve_entry'), ...engine.of('flag_entry')]).toHaveLength(0);
  });

  it('another month starts at its first entry', async () => {
    renderReview(transportOf({ review_checks: checks([entry('e1'), entry('e2'), entry('e3')]) }).transport, ONE);
    await live('e1');
    key('ArrowDown');
    key('ArrowDown');
    await live('e3');
    fireEvent.click(screen.getByRole('button', { name: 'Voriger Monat' }));
    await shown('e1');
    expect(screen.getByText('1 von 3')).toBeInTheDocument();
  });

  it('a refused approval stays on the entry and says so', async () => {
    const engine = livingEngine([entry('e1'), entry('e2')], { approve_entry: reject('internal', {}, 500) });
    renderReview(engine.transport, ONE);
    await live('e1');
    fireEvent.click(screen.getByRole('button', { name: /^Freigeben/ }));
    await screen.findByText('Das hat nicht geklappt. Versuch es nochmals.');
    await shown('e1');
  });

  it('typed words are stored before the entry is left, whichever way', async () => {
    const engine = livingEngine([entry('e1'), entry('e2')]);
    renderReview(engine.transport, ONE);
    await live('e1');
    fireEvent.change(screen.getByRole('textbox', { name: 'Notiz' }), { target: { value: 'Frage an dich' } });
    fireEvent.click(screen.getByRole('button', { name: 'Nächste' }));
    await live('e2');
    await waitFor(() => expect(engine.of('comment_entry')).toHaveLength(1));
    expect(engine.of('comment_entry')[0]).toMatchObject({ entryId: 'e1', text: 'Frage an dich' });
    expect(screen.getByRole('textbox', { name: 'Notiz' })).toHaveValue('');
  });

  it('all approved: every entry can be looked at, and nothing is left to press; a locked month too', async () => {
    const all = [entry('e1', { status: 'approved' }), entry('e2', { status: 'approved' })];
    const first = renderReview(transportOf({ review_checks: checks(all) }).transport, ONE);
    await live('e1');
    expect(screen.getByText('1 von 2')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Freigeben/ })).toBeNull();
    first.unmount();
    const locked = transportOf({ review_checks: checks([entry('e1'), entry('e2', { status: 'approved' })]), list_period_locks: ok({ locks: [{ period: '2026-11', kind: 'hard' }] }) });
    renderReview(locked.transport, ONE);
    await live('e1');
    expect(screen.getByText('1 von 2')).toBeInTheDocument();
    for (const name of [/^Freigeben/, /^Markieren/]) expect(screen.queryByRole('button', { name })).toBeNull();
    key('Enter');
    key('m');
    await settled();
    await shown('e1');
    expect([...locked.of('approve_entry'), ...locked.of('flag_entry')]).toHaveLength(0);
  });

  it('nothing found leaves a way back', async () => {
    renderReview(transportOf({ review_checks: checks([entry('e1')]) }).transport, ONE);
    await live('e1');
    fireEvent.click(screen.getByRole('button', { name: 'Suchen' }));
    fireEvent.change(screen.getByRole('searchbox', { name: 'Suchen' }), { target: { value: 'gibt es nicht' } });
    await screen.findByText('Nichts gefunden');
    fireEvent.click(screen.getByRole('button', { name: 'Filter aufheben' }));
    await live('e1');
  });

  it('on a phone the place opens the queue, and the acts stand once, below', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: () => undefined, removeEventListener: () => undefined }));
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ width: 366, height: 40, top: 0, bottom: 40, left: 0, right: 366, x: 0, y: 0, toJSON: () => ({}) } as DOMRect);
    const engine = livingEngine([entry('e1'), entry('e2'), entry('e3')]);
    renderReview(engine.transport, ONE);
    await live('e1');
    expect(document.querySelector('.rv-queue')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '1 von 3' }));
    fireEvent.click(await screen.findByRole('button', { name: /Buchung e3/ }));
    await live('e3');
    expect(screen.getAllByRole('button', { name: /^Freigeben/ })).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: /^Freigeben/ }));
    await live('e1');
    expect(screen.getByRole('button', { name: '1 von 2' })).toBeInTheDocument();
    // The search stays open beside its icon here; it lies over nothing.
    fireEvent.click(screen.getByRole('button', { name: 'Suchen' }));
    act(() => (document.activeElement as HTMLElement).blur());
    expect(document.querySelector('.rv [data-icon="search"][aria-expanded="true"]')).not.toBeNull();
    key('ArrowDown');
    await shown('e2');
  });
});

describe('Prüfung: an account is named once', () => {
  const many = (id: string, name: string) => ({ accountId: `acc_${id}`, number: id, name, more: 0 });
  it('the first row says number and name, the next only the number, with the name on hover and for a screen reader', async () => {
    renderReview(transportOf({ review_checks: checks([entry('e1'), entry('e2', { creditAccount: many('2000', 'Kreditoren') })]) }).transport, LIST);
    await screen.findByText('Buchung e1');
    const seen = (id: string) => [...row(id).querySelectorAll('.rv-side')].map((side) => [...side.childNodes].map((n) => (n.firstChild as ChildNode).textContent).join(''));
    expect(seen('e1')).toEqual(['6500 Büromaterial', '1020 Bankkonto']);
    expect(seen('e2')).toEqual(['6500', '2000 Kreditoren']);
    const side = row('e2').querySelector('.rv-side') as HTMLElement;
    expect(side).toHaveAttribute('title', '6500 Büromaterial');
    expect(side).toHaveTextContent('6500 Büromaterial');
  });

  it('`number` never names it, `always` every time', () => {
    const rows = [entry('e1'), entry('e2')].map((e) => ({ ...e, debit: e.debitAccount, credit: e.creditAccount })) as unknown as ReviewEntry[];
    const sides = (names: string) => [...namedSides(rows, names).values()].flatMap((n) => [n.debit, n.credit]);
    expect(sides('once')).toEqual([true, true, false, false]);
    expect(sides('number')).toEqual([false, false, false, false]);
    expect(sides('always')).toEqual([true, true, true, true]);
  });
});
