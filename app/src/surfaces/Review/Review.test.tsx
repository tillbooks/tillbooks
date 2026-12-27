/**
 * The page Prüfung (A25 §11, option C). What must hold beside the look: the calm group takes two presses, approving
 * many names exactly the entries on the screen and says what stayed out or arrived, a double press is one press, a
 * read of another workspace or month never paints, typed words are never lost, and nothing here changes a posted entry.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { axe } from 'jest-axe';

import { textOf } from './model';
import { neverSettles, watchReads } from '../../test-transport';
import { checks, entry, livingEngine, noReceipt, ok, reject, renderReview, switchTo, transportOf } from './review-test-support';

const ALL = ['review', 'manage_periods', 'manage_settings', 'manage_files', 'post', 'read_master_data', 'read_file_content'];
const row = (id: string) => document.querySelector<HTMLElement>(`[data-rv-entry="${id}"]`) as HTMLElement;
const group = (name: string) => screen.getByRole('button', { name: new RegExp(`^${name}`) });
/** Let what is still being read (an opened entry's lines) land before the case ends. */
const settled = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
const press = (name: string | RegExp, inside?: HTMLElement) => fireEvent.click((inside === undefined ? screen : within(inside)).getByRole('button', { name }));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-20T09:00:00Z'));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('Prüfung: what stands there', () => {
  it('waits with a skeleton while the read is out', async () => {
    const watched = watchReads(neverSettles);
    renderReview(watched);
    await watched.started('review_checks');
    expect(screen.getByRole('status', { busy: true })).toBeInTheDocument();
  });

  it('empty, failed with a retry, and without the right', async () => {
    const empty = renderReview(transportOf({ review_checks: checks([]) }).transport);
    expect(await screen.findByText('Keine Buchungen')).toBeInTheDocument();
    empty.unmount();
    let fail = true;
    const failing = renderReview(transportOf({ review_checks: () => (fail ? reject('internal', {}, 500) : checks([entry('e1')])) }).transport);
    const again = await within(await screen.findByRole('alert')).findByRole('button', { name: /versuch/i });
    fail = false;
    fireEvent.click(again);
    expect(await screen.findByRole('button', { name: /^Unauffällig/ })).toBeInTheDocument();
    failing.unmount();
    const refused = renderReview(transportOf({ review_checks: reject('permission_denied', { capability: 'review' }, 403) }).transport);
    expect(await screen.findByRole('note')).toHaveTextContent('Dafür brauchst du das Recht «Buchungen prüfen und freigeben».');
    refused.unmount();
    const { transport, of } = transportOf({ review_checks: checks([entry('e1')]) });
    renderReview(transport, { held: [] });
    expect(screen.getByRole('note')).toHaveTextContent('Dafür brauchst du das Recht «Buchungen prüfen und freigeben».');
    await settled();
    expect(of('review_checks')).toHaveLength(0);
  });

  it('four groups: what stands out and what is marked are open, the calm and the approved ones closed', async () => {
    renderReview(transportOf({ review_checks: checks([entry('e1', noReceipt), entry('e2', { status: 'flagged', note: { text: 'Privat?', by: null, at: '2026-11-16T09:00:00Z', source: 'person' } }), entry('e3'), entry('e4'), entry('e5', { status: 'approved' })]) }).transport);
    await screen.findByText('Buchung e1');
    expect(group('Auffällig')).toHaveAttribute('aria-expanded', 'true');
    expect(group('Markiert')).toHaveAttribute('aria-expanded', 'true');
    expect(group('Unauffällig')).toHaveAttribute('aria-expanded', 'false');
    expect(group('Unauffällig')).toHaveTextContent('2');
    expect(group('Freigegeben')).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('Buchung e3')).toBeNull();
    expect(row('e2')).toHaveTextContent('Privat?');
    expect(screen.getByRole('button', { name: '3 offen' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '1 ohne Beleg' })).toBeInTheDocument();
  });

  it('a chip narrows the list and opens every group it leaves; a second press clears it', async () => {
    renderReview(transportOf({ review_checks: checks([entry('e1', noReceipt), entry('e2')]) }).transport);
    await screen.findByText('Buchung e1');
    press('2 offen');
    expect(screen.getByText('Buchung e2')).toBeInTheDocument();
    press('1 ohne Beleg');
    expect(screen.queryByText('Buchung e2')).toBeNull();
    press('1 ohne Beleg');
    expect(group('Unauffällig')).toHaveAttribute('aria-expanded', 'false');
  });

  it('search finds by text, number, account and amount', async () => {
    renderReview(transportOf({ review_checks: checks([entry('e1', { description: 'Miete', totalMinor: 324000 }), entry('e2', { description: 'Papier' })]) }).transport);
    await screen.findByRole('button', { name: /^Unauffällig/ });
    press('Suchen');
    for (const [words, found] of [['miete', 'Miete'], ["3'240", 'Miete'], ['papier', 'Papier']] as const) {
      fireEvent.change(screen.getByRole('searchbox'), { target: { value: words } });
      expect(screen.getByText(found)).toBeInTheDocument();
      expect(document.querySelectorAll('[data-rv-entry]')).toHaveLength(1);
    }
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'xyz' } });
    expect(screen.getByText('Nichts gefunden')).toBeInTheDocument();
    press('Filter aufheben');
    expect(group('Unauffällig')).toBeInTheDocument();
  });

  it('the row says compared to what, a missing receipt once, and every act stands once', async () => {
    const codes = [{ code: 'VSM81', kind: 'input_material', rateBp: 810 }];
    const tax = (usualTaxCode: string | null, usualRateBp: number | null) => [{ check: 'tax' as const, usualTaxCode, usualRateBp, times: 4 }];
    renderReview(transportOf({ review_checks: checks([
      entry('e1', { reasons: [{ check: 'account', usualAccount: { id: 'a', number: '6510', name: 'Telefon und Internet' }, times: 11 }] }),
      entry('e2', { taxCodes: codes, reasons: tax(null, null) }),
      entry('e3', { taxCodes: codes, reasons: tax('VSM26', 260) }),
      entry('e4', { taxCodes: codes, reasons: tax('VSB81', 810) }),
      entry('e5', { taxCodes: [{ code: 'VOM0', kind: null, rateBp: 0 }], reasons: tax(null, null) }),
      entry('e6', { reasons: tax('VOM0', 0) }),
      entry('e7', { reasons: [{ check: 'duplicate', twin: { entryId: 'e1', number: '29', date: '2026-11-12' } }] }),
      entry('e8', { reasons: [{ check: 'duplicate', twin: { entryId: 'e1', number: null, date: '2026-11-12' } }] }),
      entry('e9', { ...noReceipt, reasons: [{ check: 'receipt' }, { check: 'duplicate', twin: { entryId: 'e1', number: '29', date: '2026-11-12' } }] }),
    ]) }).transport);
    await screen.findByText('Buchung e1');
    const said = [['e1', 'Sonst 6510'], ['e2', 'Sonst ohne MWST'], ['e3', 'Sonst 2.6 %'], ['e4', 'Sonst VSB81'], ['e5', 'Sonst ohne MWST-Code'], ['e6', 'Sonst VOM0'], ['e7', 'Doppelt zu Nr. 29'], ['e8', 'Doppelt zum 12.11.'], ['e9', 'Doppelt zu Nr. 29']] as const;
    for (const [id, words] of said) expect(within(row(id)).getByText(words)).toBeInTheDocument();
    expect(within(row('e9')).getAllByText('Kein Beleg')).toHaveLength(1);
    // Opening changes nothing in the row, and the entry below adds the evidence only.
    for (const [id, adds] of [['e2', '4 andere Buchungen dieses Lieferanten ohne MWST'], ['e9', 'Gleicher Lieferant und Betrag am 12.11.2026']] as const) {
      const before = row(id).textContent;
      fireEvent.click(within(row(id)).getByRole('button', { name: `Buchung ${id}` }));
      expect(row(id)).toHaveTextContent(before ?? '');
      expect([...document.querySelectorAll('.rv-why > span')].map((n) => n.textContent)).toEqual([adds]);
    }
    await screen.findByText('6500 Büromaterial', { selector: 'td' });
    for (const name of ['Freigeben', 'Markieren']) expect(within(row('e9').parentElement as HTMLElement).getAllByRole('button', { name })).toHaveLength(9);
  });

  it('what an admin set for everybody holds until a person chooses their own', async () => {
    const list = () => screen.getByRole('table', { name: 'Prüfung' });
    const view = { afterApprove: 'next', rowActs: 'always', vatColumn: 'show' };
    const { transport } = transportOf({ review_checks: checks([entry('e1', noReceipt), entry('e2', noReceipt)], { view }), approve_entry: ok() });
    const first = renderReview(transport);
    await screen.findByText('Buchung e1');
    expect(list()).toHaveAttribute('data-acts', 'always');
    expect(within(list()).getByRole('columnheader', { name: /MWST/ })).toBeInTheDocument();
    fireEvent.click(screen.getByText('Buchung e1'));
    press('Freigeben', row('e1'));
    await waitFor(() => expect(within(row('e2')).getByRole('button', { name: 'Buchung e2' })).toHaveAttribute('aria-expanded', 'true'));
    await settled();
    first.unmount();
    renderReview(transport, { prefs: { 'review.vat_column': 'hide' } });
    await screen.findByText('Buchung e1');
    expect(within(list()).queryByRole('columnheader', { name: /MWST/ })).toBeNull();
    expect(list()).toHaveAttribute('data-acts', 'always');
    await settled();
  });

  it('the reason stands in front where an admin says so, in the head and in every row', async () => {
    const at = (first: boolean) => {
      const heads = within(screen.getByRole('table', { name: 'Prüfung' })).getAllByRole('columnheader').map((h) => h.textContent ?? '');
      const cells = within(row('e1')).getAllByRole('cell').map((c) => c.textContent ?? '');
      const [head, cell] = [heads.findIndex((h) => h.includes('Grund')), cells.findIndex((c) => c.includes('Runder Betrag'))];
      expect(head).toBe(cell);
      expect(head).toBe(first ? 1 : 8);
    };
    const round = { reasons: [{ check: 'round', amountMinor: 100000 }] };
    for (const reasonPlace of ['right', 'front']) {
      const { transport } = transportOf({ review_checks: checks([entry('e1', round)], { view: { reasonPlace } }) });
      const page = renderReview(transport);
      await screen.findByText('Buchung e1');
      at(reasonPlace === 'front');
      await settled();
      page.unmount();
    }
  });

  it('names a service from abroad without Bezugsteuer, and the country when it opens', async () => {
    renderReview(transportOf({ review_checks: checks([entry('e1', { reasons: [{ check: 'foreign_supplier', country: 'US' }] })]) }).transport);
    fireEvent.click(await screen.findByText('Buchung e1'));
    expect(row('e1')).toHaveTextContent('Ohne Bezugsteuer');
    expect(await screen.findByText('Lieferant im Ausland (US) ohne Schweizer MWST-Nummer')).toBeInTheDocument();
  });

  it('names a booking without a MWST code in its row', async () => {
    renderReview(transportOf({ review_checks: checks([entry('e1', { reasons: [{ check: 'no_code' }] })]) }).transport);
    await screen.findByText('Buchung e1');
    expect(row('e1')).toHaveTextContent('Ohne MWST-Code');
  });

  it('an open entry says why, with its facts, its lines and its notes; a machine note reads as words', async () => {
    const odd = entry('e1', {
      supplier: { contactId: 'c1', name: 'Netzwerk Alpin AG' },
      taxCodes: [{ code: 'VSB81', kind: 'input_investment', rateBp: 810 }],
      reasons: [
        { check: 'account', usualAccount: { id: 'a', number: '6510', name: 'Telefon und Internet' }, times: 11 },
        { check: 'tax', usualTaxCode: null, usualRateBp: null, times: 4 },
        { check: 'round', amountMinor: 200000 },
        { check: 'duplicate', twin: { entryId: 'e2', number: '2', date: '2026-11-12' } },
      ],
    });
    renderReview(
      transportOf({
        review_checks: checks([odd, entry('e2')]),
        get_entry: ok({
          entry: { id: 'e1' },
          lines: [{ id: 'l1', account: 'acc_6500', baseDebit: 10000, baseCredit: 0, taxCode: null }],
          notes: [
            { id: 'n1', text: 'duplicate_suspect: same date and amount as x', by: 'agent', source: 'prepare', at: '2026-11-16T09:00:00Z' },
            { id: 'n2', text: 'Beim Lieferanten nachgefragt', by: null, source: 'person', at: '2026-11-17T09:00:00Z' },
          ],
        }),
      }).transport,
    );
    fireEvent.click(await screen.findByText('Buchung e1'));
    expect(screen.getByText('11 andere Buchungen dieses Lieferanten auf 6510 Telefon und Internet')).toBeInTheDocument();
    expect(screen.getByText('4 andere Buchungen dieses Lieferanten ohne MWST')).toBeInTheDocument();
    expect(screen.getByText('Runder Betrag')).toBeInTheDocument();
    expect(screen.getByText('Gleicher Lieferant und Betrag am 12.11.2026')).toBeInTheDocument();
    expect(await screen.findByText('6500 Büromaterial', { selector: 'td' })).toBeInTheDocument();
    expect(screen.getByText(/Beim Lieferanten nachgefragt/)).toBeInTheDocument();
    expect(screen.queryByText(/duplicate_suspect/)).toBeNull();
    expect(screen.getByText(/Gleiches Datum und gleicher Betrag/)).toBeInTheDocument();
    press('Nr. 2 zeigen');
    expect(within(row('e2')).getByRole('button', { name: 'Buchung e2' })).toHaveAttribute('aria-expanded', 'true');
    await settled();
  });

  it('the twin of the month before opens in its month', async () => {
    const odd = entry('e1', { reasons: [{ check: 'duplicate', twin: { entryId: 'e9', number: '9', date: '2026-10-29' } }] });
    const { transport } = transportOf({ review_checks: (i) => (i.period === '2026-10' ? checks([entry('e9')], { period: '2026-10' }) : checks([odd])) });
    renderReview(transport);
    fireEvent.click(await screen.findByText('Buchung e1'));
    press('Nr. 9 zeigen');
    await waitFor(() => expect(within(row('e9')).getByRole('button', { name: 'Buchung e9' })).toHaveAttribute('aria-expanded', 'true'));
  });

  it('has no axe violations, with a row open', async () => {
    const { container } = renderReview(transportOf({ review_checks: checks([entry('e1', noReceipt), entry('e2')]) }).transport, { held: ALL });
    fireEvent.click(await screen.findByText('Buchung e1'));
    await screen.findByText('6500 Büromaterial', { selector: 'td' });
    expect(await axe(container)).toHaveNoViolations();
  });
});

describe('Prüfung: one entry', () => {
  it('approve, mark and take the mark back, each with a key of its own', async () => {
    const engine = livingEngine([entry('e1', noReceipt), entry('e2', noReceipt)]);
    renderReview(engine.transport);
    await screen.findByText('Buchung e1');
    press('Markieren', row('e1'));
    await waitFor(() => expect(group('Markiert')).toHaveTextContent('1'));
    press('Markierung aufheben', row('e1'));
    await waitFor(() => expect(screen.queryByRole('button', { name: /^Markiert/ })).toBeNull());
    press('Freigeben', row('e1'));
    await waitFor(() => expect(group('Freigegeben')).toHaveTextContent('1'));
    press('Markieren', row('e2'));
    await waitFor(() => expect(engine.of('flag_entry')).toHaveLength(2));
    const keys = ['flag_entry', 'unflag_entry', 'approve_entry'].flatMap((a) => engine.of(a).map((i) => i.idempotencyKey));
    expect(new Set(keys).size).toBe(4);
  });

  it('two presses in one breath are one approval, and the second click of a double click hits nothing', async () => {
    let release: () => void = () => undefined;
    const engine = livingEngine([entry('e1', noReceipt), entry('e2', noReceipt)], {
      approve_entry: () => new Promise((r) => { release = () => r(ok()); }),
    });
    renderReview(engine.transport);
    await screen.findByText('Buchung e1');
    const button = within(row('e1')).getByRole('button', { name: 'Freigeben' });
    act(() => {
      button.click();
      button.click();
    });
    fireEvent.click(within(row('e2')).getByRole('button', { name: 'Freigeben' }), { detail: 2 });
    await act(async () => release());
    expect(engine.of('approve_entry').map((i) => i.entryId)).toEqual(['e1']);
  });

  const noteField = () => screen.getByRole('textbox', { name: 'Notiz' });
  /** The act in the row of the entry that is open: it stands nowhere else. */
  const inOpen = (name: string) => within(document.querySelector('.rv-entry--open') as HTMLElement).getByRole('button', { name });
  const texts = (engine: { of: (a: string) => Record<string, unknown>[] }) => engine.of('comment_entry').map((c) => [c.entryId, c.text]);
  const openWith = async (id: string, words: string) => {
    const user = userEvent.setup();
    await user.click(await screen.findByText(`Buchung ${id}`));
    await user.type(noteField(), words);
    return user;
  };

  it('a note is stored when its field is left, by Tab, by pointer or with Enter, and «Rückgängig» takes it back', async () => {
    const engine = livingEngine([entry('e31', noReceipt)]);
    renderReview(engine.transport);
    const user = await openWith('e31', 'mit Tab');
    expect(engine.of('comment_entry')).toEqual([]);
    await user.tab();
    await waitFor(() => expect(texts(engine)).toEqual([['e31', 'mit Tab']]));
    await waitFor(() => expect(noteField()).toHaveValue(''));
    await user.click(await screen.findByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(engine.of('withdraw_note')).toEqual([expect.objectContaining({ reviewId: 'n1', withdrawn: true })]));
    await user.type(noteField(), 'mit Enter{Enter}');
    await waitFor(() => expect(texts(engine)).toHaveLength(2));
    await user.type(noteField(), 'verworfen{Escape}');
    await user.tab();
    await settled();
    expect(texts(engine)).toEqual([['e31', 'mit Tab'], ['e31', 'mit Enter']]);
  });

  it('a press that is let go elsewhere still stores the note, once it is let go', async () => {
    const engine = livingEngine([entry('e32', noReceipt)]);
    renderReview(engine.transport);
    const user = await openWith('e32', 'abgerutscht');
    await user.pointer({ keys: '[MouseLeft>]', target: inOpen('Markieren') });
    await settled();
    expect(engine.of('comment_entry')).toEqual([]);
    await user.pointer({ keys: '[/MouseLeft]', target: document.body });
    await waitFor(() => expect(texts(engine)).toEqual([['e32', 'abgerutscht']]));
    expect(engine.of('flag_entry')).toEqual([]);
    await settled();
  });

  it('the first press on any act after typing runs: the note is stored first, then the act', async () => {
    const acts: [string, () => HTMLElement, string][] = [
      ['e41', () => inOpen('Markieren'), 'flag_entry'],
      ['e42', () => inOpen('Freigeben'), 'approve_entry'],
      ['e43', () => within(row('e43') as HTMLElement).getAllByRole('button', { name: 'Markieren' })[0] as HTMLElement, 'flag_entry'],
      ['e44', () => within(row('e44') as HTMLElement).getAllByRole('button', { name: 'Freigeben' })[0] as HTMLElement, 'approve_entry'],
    ];
    const engine = livingEngine(acts.map(([id]) => entry(id, noReceipt)));
    renderReview(engine.transport);
    for (const [id, button, verb] of acts) {
      const user = await openWith(id, `zu ${id}`);
      await user.click(button());
      await waitFor(() => expect(engine.of(verb).some((c) => c.entryId === id)).toBe(true));
      const order = engine.calls.filter((c) => c.input.entryId === id && c.action !== 'get_entry').map((c) => c.action);
      expect(order).toEqual(['comment_entry', verb]);
      await settled();
    }
  });

  it('a note left while an act runs is stored after it, though the row closes or the month changes', async () => {
    let finish: () => void = () => undefined;
    const held = () => new Promise<ReturnType<typeof ok>>((r) => { finish = () => r(ok()); });
    const engine = livingEngine([entry('e45', noReceipt), entry('e46', noReceipt)], { flag_entry: held, approve_entry: held });
    renderReview(engine.transport);
    const user = userEvent.setup();
    await user.click(await screen.findByText('Buchung e45'));
    await user.click(inOpen('Markieren'));
    await user.type(noteField(), 'inzwischen');
    await user.click(screen.getByRole('button', { name: 'Voriger Monat' }));
    await act(async () => finish());
    await waitFor(() => expect(texts(engine)).toEqual([['e45', 'inzwischen']]));
    await user.click(await screen.findByText('Buchung e46'));
    await user.click(inOpen('Freigeben'));
    await user.type(noteField(), 'noch etwas');
    await act(async () => finish());
    await waitFor(() => expect(texts(engine)).toEqual([['e45', 'inzwischen'], ['e46', 'noch etwas']]));
    await settled();
  });

  it('a refused note stays, is said until it is stored, and the retry sends the same key', async () => {
    let refuse = true;
    const engine = livingEngine([entry('e47', noReceipt)], { comment_entry: () => (refuse ? reject('internal', {}, 500) : ok({ reviewId: 'n1' })) });
    renderReview(engine.transport);
    const user = await openWith('e47', 'bleibt da');
    await user.click(inOpen('Markieren'));
    expect(await screen.findByText('Notiz nicht gespeichert.')).toBeInTheDocument();
    await waitFor(() => expect(engine.of('flag_entry')).toHaveLength(1));
    expect(noteField()).toHaveValue('bleibt da');
    await user.click(screen.getByRole('button', { name: 'Voriger Monat' }));
    refuse = false;
    await user.click(await screen.findByRole('button', { name: 'Nochmals versuchen' }));
    await waitFor(() => expect(screen.queryByText('Notiz nicht gespeichert.')).toBeNull());
    const keys = engine.of('comment_entry').map((c) => c.idempotencyKey);
    expect(keys.length).toBeGreaterThan(1);
    expect(new Set(keys).size).toBe(1);
    await settled();
  });

  it('a note dropped with Escape while it is out leaves nothing behind when it is refused', async () => {
    let finish: () => void = () => undefined;
    const engine = livingEngine([entry('e50', noReceipt)], { comment_entry: () => new Promise((r) => { finish = () => r(reject('internal', {}, 500)); }) });
    renderReview(engine.transport);
    const user = await openWith('e50', 'doch nicht{Enter}');
    await waitFor(() => expect(texts(engine)).toHaveLength(1));
    await user.type(noteField(), '{Escape}');
    await act(async () => finish());
    await settled();
    expect(screen.queryByText('Notiz nicht gespeichert.')).toBeNull();
  });

  it('a press whose release never came does not hold the note back from the keyboard', async () => {
    const engine = livingEngine([entry('e51', noReceipt)]);
    renderReview(engine.transport);
    const user = await openWith('e51', 'zuerst das');
    await user.pointer({ keys: '[MouseRight>]', target: document.body });
    act(() => inOpen('Freigeben').focus());
    await user.keyboard('{Enter}');
    await waitFor(() => expect(engine.of('approve_entry')).toHaveLength(1));
    expect(texts(engine)).toEqual([['e51', 'zuerst das']]);
    await settled();
  });

  it('words typed on while the first are being stored are a note of their own, without the first', async () => {
    let finish: () => void = () => undefined;
    const engine = livingEngine([entry('e48', noReceipt)], { comment_entry: () => new Promise((r) => { finish = () => r(ok({ reviewId: 'n1' })); }) });
    renderReview(engine.transport);
    const user = await openWith('e48', 'eins');
    await user.tab();
    await waitFor(() => expect(texts(engine)).toHaveLength(1));
    await user.type(noteField(), ' zwei');
    await user.tab();
    await act(async () => finish());
    await waitFor(() => expect(texts(engine)).toEqual([['e48', 'eins'], ['e48', 'zwei']]));
    await act(async () => finish());
    await waitFor(() => expect(noteField()).toHaveValue(''));
    await settled();
  });

  it('switching the workspace stores what was typed in the one it was typed in', async () => {
    const engine = livingEngine([entry('e49', noReceipt)]);
    renderReview(engine.transport);
    await openWith('e49', 'bleibt in A');
    switchTo('ws_b');
    await waitFor(() => expect(engine.of('comment_entry')).toEqual([expect.objectContaining({ workspaceId: 'ws_a', text: 'bleibt in A' })]));
    await settled();
  });

  it('a note taken back stays on record and can come back; nobody else\'s words can be taken', async () => {
    const note = (id: string, text: string, by: string) => ({ id, text, by, source: 'manual', at: '2026-11-20T08:00:00.000Z' });
    const engine = livingEngine([entry('e34', noReceipt)], { get_entry: ok({ entry: { id: 'x' }, lines: [], notes: [note('n1', 'meine', 'studio'), note('n2', 'fremde', 'usr_x')], withdrawnNotes: [note('n3', 'alte', 'studio')] }) });
    renderReview(engine.transport, { held: ALL });
    fireEvent.click(await screen.findByText('Buchung e34'));
    expect((await screen.findByText('alte')).tagName).toBe('S');
    expect(screen.getAllByRole('button', { name: 'Notiz zurücknehmen' })).toHaveLength(1);
    press('Notiz wiederherstellen');
    await waitFor(() => expect(engine.of('withdraw_note')).toEqual([expect.objectContaining({ reviewId: 'n3', withdrawn: false })]));
    await settled();
  });

  it('an act refused after the month was left is told with its month', async () => {
    let answer: (r: ReturnType<typeof ok>) => void = () => undefined;
    const engine = livingEngine([entry('e35', noReceipt)], { flag_entry: () => new Promise((r) => { answer = r; }) });
    renderReview(engine.transport);
    fireEvent.click(await screen.findByText('Buchung e35'));
    fireEvent.click(inOpen('Markieren'));
    await waitFor(() => expect(engine.of('flag_entry')).toHaveLength(1));
    press('Voriger Monat');
    await act(async () => answer(reject('internal', {}, 500)));
    expect(await screen.findByText(/20\d\d: Das hat nicht geklappt/)).toBeInTheDocument();
    await settled();
  });

  it('after an approval the focus is on the entry that took its place', async () => {
    renderReview(livingEngine([entry('e1', noReceipt), entry('e2', noReceipt)]).transport);
    await screen.findByText('Buchung e1');
    const button = within(row('e1')).getByRole('button', { name: 'Freigeben' });
    act(() => button.focus());
    fireEvent.click(button);
    await waitFor(() => expect(within(row('e2')).getByRole('button', { name: 'Buchung e2' })).toHaveFocus());
    await settled();
  });
});

describe('Prüfung: approving many', () => {
  const press2 = async (first: string, second: string) => {
    press(first);
    const go = await screen.findByRole('button', { name: second });
    const at = performance.now() + 600;
    vi.spyOn(performance, 'now').mockReturnValue(at);
    fireEvent.click(go);
  };

  it('the first press lays the calm ones open, the second approves exactly those, as they were seen', async () => {
    const engine = livingEngine([entry('e1', noReceipt), entry('e2'), entry('e3'), entry('e4', { status: 'approved' })]);
    renderReview(engine.transport);
    await screen.findByText('Buchung e1');
    press('2 freigeben');
    const go = screen.getByRole('button', { name: '2 Buchungen freigeben' });
    expect(screen.getByText('Buchung e2')).toBeInTheDocument();
    expect(engine.of('approve_entries')).toHaveLength(0);
    fireEvent.click(go); // still inside the same double press
    expect(engine.of('approve_entries')).toHaveLength(0);
    vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 600);
    fireEvent.click(go);
    await waitFor(() => expect(engine.of('approve_entries')).toHaveLength(1));
    expect(engine.of('approve_entries')[0]?.entries).toEqual([{ entryId: 'e2', seen: 'seen-e2' }, { entryId: 'e3', seen: 'seen-e3' }]);
    expect(await screen.findByText('2 freigegeben')).toBeInTheDocument();
    expect(screen.getByText('Buchung e1')).toBeInTheDocument();
  });

  it('an entry that changed meanwhile stays open, one that arrived is not swept along, and both are said', async () => {
    const engine = livingEngine([entry('e2'), entry('e3')]);
    renderReview(engine.transport);
    await screen.findByRole('button', { name: /^Unauffällig/ });
    engine.set((now) => [...now.map((e) => (e.entryId === 'e3' ? { ...e, seen: 'other' } : e)), entry('e7')]);
    await press2('2 freigeben', '2 Buchungen freigeben');
    expect(await screen.findByText(/^1 nicht freigegeben, weil inzwischen etwas daran geändert wurde\. 1 neu dazugekommen, noch offen\.$/)).toBeInTheDocument();
    expect(group('Unauffällig')).toHaveTextContent('2');
  });

  it('laid open, then the list is read again: what arrived is not approved, what changed is not, and both are said', async () => {
    const engine = livingEngine([entry('e2'), entry('e3'), entry('e4')]);
    renderReview(engine.transport);
    await screen.findByRole('button', { name: /^Unauffällig/ });
    press('3 freigeben');
    engine.set((now) => [...now.map((e) => (e.entryId === 'e3' ? { ...e, seen: 'someone wrote on it' } : e)), entry('e7')]);
    // Any act of one's own reads the list again, with the new entry and the new token in it.
    press('Markieren', row('e2'));
    await screen.findByText('Buchung e7');
    const go = screen.getByRole('button', { name: '2 Buchungen freigeben' });
    vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 600);
    fireEvent.click(go);
    await waitFor(() => expect(engine.of('approve_entries')).toHaveLength(1));
    expect(engine.of('approve_entries')[0]?.entries).toEqual([{ entryId: 'e3', seen: 'seen-e3' }, { entryId: 'e4', seen: 'seen-e4' }]);
    expect(await screen.findByText(/^1 nicht freigegeben, .* 1 neu dazugekommen, noch offen\.$/)).toBeInTheDocument();
  });

  it('ticked, then changed by somebody else: the tick stands for what was seen when it was set', async () => {
    const engine = livingEngine([entry('e1', noReceipt), entry('e2', noReceipt), entry('e5', noReceipt)]);
    renderReview(engine.transport);
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Buchung e1 auswählen' }));
    engine.set((now) => now.map((e) => (e.entryId === 'e1' ? { ...e, seen: 'other', description: 'Buchung e1 neu' } : e)));
    press('Markieren', row('e5'));
    await screen.findByText('Buchung e1 neu');
    press('1 freigeben');
    const ask = screen.queryAllByRole('button', { name: /freigeben$/i }).filter((b) => b.closest('.rv-pop') !== null);
    if (ask[0] !== undefined) fireEvent.click(ask[0]);
    await waitFor(() => expect(engine.of('approve_entries')[0]?.entries).toEqual([{ entryId: 'e1', seen: 'seen-e1' }]));
    expect(await screen.findByText(/^1 nicht freigegeben/)).toBeInTheDocument();
  });

  it('all of them approved by somebody else meanwhile is said', async () => {
    const engine = livingEngine([entry('e2')], { approve_entries: ok({ approvedCount: 0, approved: [], skipped: [{ entryId: 'e2', reason: 'already_approved' }] }) });
    renderReview(engine.transport);
    await screen.findByRole('button', { name: /^Unauffällig/ });
    await press2('1 freigeben', '1 Buchungen freigeben');
    expect(await screen.findByText('1 waren schon freigegeben.')).toBeInTheDocument();
  });

  it('ticked entries: what a filter hides is not approved, and the count says so', async () => {
    const engine = livingEngine([entry('e1', noReceipt), entry('e2', { ...noReceipt, description: 'Miete' })]);
    renderReview(engine.transport);
    await screen.findByText('Buchung e1');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Alle sichtbaren auswählen' }));
    expect(screen.getByRole('button', { name: '2 freigeben' })).toBeInTheDocument();
    press('Suchen');
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'miete' } });
    press('1 freigeben');
    fireEvent.click(await screen.findByRole('button', { name: 'Freigeben', hidden: false, description: '' }).catch(() => within(document.querySelector('.rv-pop') as HTMLElement).getByRole('button', { name: 'Freigeben' })));
    await waitFor(() => expect(engine.of('approve_entries')[0]?.entries).toEqual([{ entryId: 'e2', seen: 'seen-e2' }]));
  });

  it('several marked at once skip the ones already marked', async () => {
    const engine = livingEngine([entry('e1', noReceipt), entry('e2', { status: 'flagged' })]);
    renderReview(engine.transport);
    await screen.findByText('Buchung e1');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Alle sichtbaren auswählen' }));
    press('Markieren', document.querySelector('.surface-header') as HTMLElement);
    await waitFor(() => expect(engine.of('flag_entry').map((i) => i.entryId)).toEqual(['e1']));
  });
});

describe('Prüfung: locking', () => {
  it('waits, with its reason, until nothing is open or marked; then it asks once and locks', async () => {
    const engine = livingEngine([entry('e1', noReceipt)], { lock_period: ok() });
    renderReview(engine.transport);
    const waiting = await screen.findByRole('button', { name: 'Periode sperren' });
    expect(waiting).toHaveAttribute('aria-disabled', 'true');
    expect(waiting).toHaveAccessibleDescription('1 offen');
    fireEvent.click(waiting);
    press('Freigeben', row('e1'));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Periode sperren' })).not.toHaveAttribute('aria-disabled'));
    press('Periode sperren');
    expect(await screen.findByText('November 2026 lässt danach keine Buchung mehr zu')).toBeInTheDocument();
    press('Sperren');
    await waitFor(() => expect(engine.of('lock_period')).toEqual([expect.objectContaining({ period: '2026-11', kind: 'hard', reason: 'treuhaender_review' })]));
  });

  it('a locked month is read-only and can be unlocked by who may; without the right there is no lock at all', async () => {
    const locks = ok({ locks: [{ period: '2026-11', kind: 'hard', reason: 'treuhaender_review' }] });
    const engine = transportOf({ review_checks: checks([entry('e1', noReceipt)]), list_period_locks: locks, unlock_period: ok() });
    const locked = renderReview(engine.transport, { held: ALL });
    expect(await screen.findByText('Gesperrt')).toBeInTheDocument();
    expect(within(row('e1')).queryByRole('button', { name: 'Freigeben' })).toBeNull();
    expect(within(row('e1')).queryByRole('checkbox')).toBeNull();
    fireEvent.click(screen.getByText('Buchung e1'));
    expect(screen.queryByRole('textbox', { name: 'Notiz' })).toBeNull();
    press('Entsperren');
    await waitFor(() => expect(engine.of('unlock_period')).toEqual([expect.objectContaining({ period: '2026-11' })]));
    locked.unmount();
    renderReview(transportOf({ review_checks: checks([entry('e1', { status: 'approved' })]) }).transport, { held: ['review'] });
    await screen.findByRole('button', { name: /^Freigegeben/ });
    expect(screen.queryByRole('button', { name: 'Periode sperren' })).toBeNull();
  });

  it('a month belongs to the lock of its business year, not of the calendar year', async () => {
    const at = async (year: string) => {
      const page = renderReview(
        transportOf({
          review_checks: checks([entry('e1', noReceipt)]),
          get_company_profile: ok({ profile: { baseCurrency: 'CHF', fiscalYearStart: '04-01' } }),
          list_period_locks: ok({ locks: [{ period: year, kind: 'hard', reason: 'year_end_closed' }] }),
        }).transport,
        { path: '/review?period=2027-02' },
      );
      await screen.findByText('Buchung e1');
      const locked = screen.queryByText('Gesperrt') !== null;
      page.unmount();
      return locked;
    };
    expect([await at('2026'), await at('2027')]).toEqual([true, false]);
  });

  it('a softly closed month stays reviewable', async () => {
    renderReview(transportOf({ review_checks: checks([entry('e1', noReceipt)]), list_period_locks: ok({ locks: [{ period: '2026-11', kind: 'soft', reason: 'x' }] }) }).transport);
    expect(await screen.findByText('Abgeschlossen')).toBeInTheDocument();
    expect(within(row('e1')).getByRole('button', { name: 'Freigeben' })).toBeEnabled();
  });
});

describe('Prüfung: the gear and the month', () => {
  it('switches a check for the company at once and reads the list again; back to defaults brings it back', async () => {
    const on: Record<string, boolean> = { receipt: true, account: true, tax: true, round: true, duplicate: true };
    const engine = transportOf({
      review_checks: () => checks([entry('e1')], { checks: { ...on } }),
      settings_set: (i) => {
        on[String(i.key).replace('review.check_', '')] = i.value as boolean;
        return ok();
      },
    });
    renderReview(engine.transport, { held: ALL });
    await screen.findByRole('button', { name: /^Unauffällig/ });
    press(/Ansicht|anpassen|Einstellungen/);
    const round = await screen.findByRole('switch', { name: "Runder Betrag ab CHF 1'000" });
    fireEvent.click(round);
    await waitFor(() => expect(engine.of('settings_set')).toEqual([expect.objectContaining({ key: 'review.check_round', value: false })]));
    await waitFor(() => expect(round).toHaveAttribute('aria-checked', 'false'));
    press('Zurück auf Standard');
    await waitFor(() => expect(engine.of('settings_set').at(-1)).toMatchObject({ key: 'review.check_round', value: true }));
  });

  it('a bill names its supplier, never that it is a bill, and no id of TILL; a reversal says that it is one', () => {
    const text = (description: string | null, supplier: string | null = null, over: { ref?: string; reversal?: boolean } = {}) =>
      textOf({ description, supplier, ref: over.ref ?? null, reversal: over.reversal ?? false }, 'Storno');
    expect(text('Kreditorenrechnung RE-4104', 'Kaffeehandel Binningen GmbH')).toBe('Kaffeehandel Binningen GmbH, RE-4104');
    expect(text('Kreditorenrechnung Miete November, Immobilien Seegarten AG', 'Immobilien Seegarten AG')).toBe('Miete November, Immobilien Seegarten AG');
    expect(text('Kreditorenrechnung vbill_01abc', 'Tankstelle Moosmatt')).toBe('Tankstelle Moosmatt');
    expect(text('Kreditorenrechnung vbill_01abc', 'Tankstelle Moosmatt', { reversal: true })).toBe('Storno: Tankstelle Moosmatt');
    expect(text('Kreditorenrechnung RE-77', 'Tankstelle Moosmatt', { reversal: true })).toBe('Storno: Tankstelle Moosmatt, RE-77');
    expect(text('Storno Miete', null, { reversal: true })).toBe('Storno Miete');
    expect(text('Stornogebühr SBB', null, { reversal: true })).toBe('Storno: Stornogebühr SBB');
    expect(text('Umbuchung Kreditorenrechnung vbill_3: falsches Konto')).toBe('Umbuchung Kreditorenrechnung: falsches Konto');
    expect(text('Kreditorenrechnung RE-1')).toBe('Kreditorenrechnung RE-1');
    expect(text('Bankspesen', 'Musterbank AG')).toBe('Bankspesen');
    expect([text(' ', null, { ref: 'B-7' }), text(null), text(null, null, { reversal: true })]).toEqual(['B-7', null, 'Storno']);
  });

  it('the checks stand in the gear only for who may change settings', async () => {
    renderReview(transportOf({ review_checks: checks([entry('e1')]) }).transport, { held: ['review'] });
    await screen.findByRole('button', { name: /^Unauffällig/ });
    press(/Ansicht|anpassen|Einstellungen/);
    await screen.findByText('Zurück auf Standard');
    expect(screen.queryByRole('switch')).toBeNull();
  });

  it('steps by month, over the year, and to the whole year', async () => {
    const engine = transportOf({ review_checks: (i) => checks([], { period: i.period }) });
    renderReview(engine.transport);
    await screen.findByText('Keine Buchungen');
    press('Nächster Monat');
    press('Nächster Monat');
    press('Voriger Monat');
    await userEvent.setup({ delay: null }).click(screen.getByRole('button', { name: 'Dezember 2026' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Ganzes Jahr' }));
    await waitFor(() => expect(engine.of('review_checks').map((i) => i.period)).toEqual(['2026-11', '2026-12', '2027-01', '2026-12', '2026']));
    expect(screen.getByRole('button', { name: 'Jahr 2026' })).toBeInTheDocument();
  });
});

describe('Prüfung: another workspace while something is out', () => {
  it('a slow read of the old workspace never paints', async () => {
    let releaseA: () => void = () => undefined;
    const watched = watchReads(
      transportOf({
        review_checks: (i) => (i.workspaceId === 'ws_a' ? new Promise((r) => { releaseA = () => r(checks([entry('a1', noReceipt)])); }) : checks([entry('b1', noReceipt)])),
      }).transport,
    );
    renderReview(watched);
    await watched.started('review_checks');
    await screen.findByRole('status', { busy: true });
    switchTo('ws_b');
    await screen.findByText('Buchung b1');
    await act(async () => releaseA());
    expect(screen.queryByText('Buchung a1')).toBeNull();
    expect(screen.getByText('Buchung b1')).toBeInTheDocument();
  });

  it('an approval that lands after the switch neither paints nor keeps what was open', async () => {
    let release: () => void = () => undefined;
    renderReview(
      transportOf({
        review_checks: (i) => checks([entry(i.workspaceId === 'ws_a' ? 'a1' : 'b1', noReceipt)]),
        approve_entry: () => new Promise((r) => { release = () => r(ok()); }),
      }).transport,
    );
    fireEvent.click(await screen.findByText('Buchung a1'));
    press('Freigeben', row('a1'));
    switchTo('ws_b');
    await screen.findByText('Buchung b1');
    await act(async () => release());
    await waitFor(() => expect(screen.getByText('Buchung b1')).toBeInTheDocument());
    expect(screen.queryByText('Buchung a1')).toBeNull();
    expect(document.querySelector('.rv-open')).toBeNull();
  });
});

describe('Prüfung: a link opens its period', () => {
  it.each([
    ['?period=2026-03', '2026-03'],
    ['?period=2025', '2025'],
    ['?period=2026-13', '2026-11'],
  ])('%s reads %s', async (link, period) => {
    const watched = transportOf({ review_checks: checks([entry('e1', { reasons: [{ check: 'round', amountMinor: 100000 }] })]) });
    renderReview(watched.transport, { path: `/review${link}` });
    await screen.findByText('Buchung e1');
    expect(new Set(watched.of('review_checks').map((i) => i.period))).toEqual(new Set([period]));
  });
});
