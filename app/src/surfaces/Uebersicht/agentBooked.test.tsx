/**
 * Pick u3 (owner, 23.12.2026): «Vom Agenten gebucht» on the Übersicht. The figures come from the engine's answer, a
 * booking taken back stays struck through, and nothing booked shows no row.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { PrefsProvider } from '../../lib/prefs';
import { prefsStore } from '../Bank/test-prefs';
import { ALLOW_ALL, CapabilitiesContext } from '../../lib/capabilities';
import { AgentBookedRow, ROWS_SHOWN, netOf, placesWith, sortBookings, type Booking } from './AgentBookedRow';
import { VISIT_GAP_MS, dayStart, noteVisit, sinceInstant } from './agentBookedSince';

const booking = (n: number, over: Partial<Booking> = {}): Booking => ({
  entryIds: [`e${n}`],
  bankTxnId: null,
  date: '2026-12-22',
  party: `Lieferant ${n}`,
  text: `Rechnung ${n}`,
  accounts: [{ number: '6500', name: 'Verwaltungsaufwand' }],
  amountMinor: -(1000 + n),
  moved: (over.amountMinor ?? -1) < 0 ? 'out' : 'in',
  look: [],
  wayBack: 'reverse_entry',
  lines: [
    { number: '6500', name: 'Verwaltungsaufwand', debitMinor: 1000 + n, creditMinor: 0 },
    { number: '1020', name: 'Bank', debitMinor: 0, creditMinor: 1000 + n },
  ],
  ...over,
});

type Call = { action: string; input: Record<string, unknown> };

function show(bookings: Booking[], opts: { seed?: Record<string, string>; can?: (capability: string) => boolean; answer?: (call: Call) => unknown } = {}) {
  const calls: Call[] = [];
  const reversed = new Set<string>();
  const transport: Transport = async (action, input) => {
    const call = { action, input: (input ?? {}) as Record<string, unknown> };
    calls.push(call);
    const own = opts.answer?.(call);
    if (own !== undefined) return { status: 200, body: own } as RestResponse;
    const ids = (call.input.entryIds as string[] | undefined) ?? [];
    if (action === 'agent_booked') {
      const left = bookings.filter((b) => !reversed.has(b.entryIds[0] ?? ''));
      return { status: 200, body: { ok: true, currency: 'CHF', complete: true, count: left.length, bookings: left } };
    }
    if (action === 'undo_bookings') {
      ids.forEach((id) => reversed.add(id));
      return { status: 200, body: { ok: true, items: ids.map((entryId, index) => ({ index, entryId, ok: true, result: { ok: true, reversedEntryIds: [entryId] } })) } };
    }
    if (action === 'files_list_linked') return { status: 200, body: { ok: true, files: call.input.entityKind === 'bank_txn' ? [{ id: 'f1', filename: 'Rechnung.pdf' }] : [] } };
    return { status: 200, body: { ok: true } };
  };
  render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <PrefsProvider store={prefsStore(opts.seed ?? {})}>
            <MemoryRouter>
              <CapabilitiesContext.Provider value={{ ...ALLOW_ALL, can: opts.can ?? ALLOW_ALL.can }}>
                <AgentBookedRow workspaceId="ws_test" />
              </CapabilitiesContext.Provider>
            </MemoryRouter>
          </PrefsProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  return { calls, of: (action: string) => calls.filter((c) => c.action === action) };
}

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
const row = () => screen.queryByTestId('agent-booked');
const opener = () => screen.getByRole('button', { name: /Vom Agenten gebucht/ });
const items = () => within(screen.getByRole('list', { name: 'Buchungen des Agenten' })).getAllByRole('listitem');
const click = async (el: HTMLElement) => {
  fireEvent.click(el);
  await settle();
};

/** «Rückgängig» on the row, and the yes to its question. */
const takeAll = async () => {
  await click(row()?.querySelector('[data-agent-booked-undo]') as HTMLElement);
  await click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Zurücknehmen' }));
};

beforeEach(() => window.localStorage.clear());
afterEach(cleanup);

describe('u3, the row', () => {
  it('says how many, how much and what needs a look, all from the answer', async () => {
    show([booking(1), booking(2, { look: [{ code: 'no_receipt' }] }), booking(3, { look: [{ code: 'flagged', text: 'doppelt so hoch' }] })]);
    await settle();
    expect(opener()).toHaveTextContent('3 Buchungen');
    expect(opener()).toHaveTextContent('30.06');
    expect(opener().textContent).toContain('−');
    expect(opener()).toHaveTextContent('2 ansehen');
  });

  it('adds what its lines show, each with its sign, and shows no sum where money moved in some only', async () => {
    show([booking(1, { amountMinor: 2000 }), booking(2, { amountMinor: -5000 })]);
    await settle();
    expect(opener().textContent).toMatch(/−\s?30\.00/);
    expect(netOf([booking(1, { amountMinor: 700, moved: null }), booking(2, { amountMinor: 300, moved: null })])).toBe(1000);
    cleanup();
    show([booking(1), booking(2, { amountMinor: 700, moved: null })]);
    await settle();
    expect(opener()).toHaveTextContent('2 Buchungen');
    expect(opener()).not.toHaveTextContent('CHF');
  });

  it('is not there when nothing was booked, the read is refused, or the person hid it', async () => {
    show([]);
    await settle();
    expect(row()).toBeNull();
    cleanup();
    show([booking(1)], { answer: (c) => (c.action === 'agent_booked' ? { ok: false, error: 'permission_denied' } : undefined) });
    await settle();
    expect(row()).toBeNull();
    cleanup();
    const hidden = show([booking(1)], { seed: { 'overview.agent_booked_row': 'hidden' } });
    await settle();
    expect(row()).toBeNull();
    expect(hidden.of('agent_booked')).toHaveLength(0);
  });

  it('asks once before several go back, and does nothing on «Abbrechen»', async () => {
    const { of } = show([booking(1), booking(2), booking(3, { wayBack: 'void_payment' })]);
    await settle();
    await click(screen.getByRole('button', { name: 'Rückgängig' }));
    const ask = screen.getByRole('alertdialog', { name: '2 Buchungen zurücknehmen? Wieder buchen geht nur von Hand. Es bleiben 1.' });
    await click(within(ask).getByRole('button', { name: 'Abbrechen' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(of('undo_bookings')).toHaveLength(0);
  });

  it('asks nothing where the person set it so, and leads to the bank lines that wait again', async () => {
    const { of } = show([booking(1, { bankTxnId: 't1' }), booking(2)], { seed: { 'overview.agent_booked_undo': 'at_once' } });
    await settle();
    await click(screen.getByRole('button', { name: 'Rückgängig' }));
    expect(of('undo_bookings')).toHaveLength(1);
    expect(screen.getByRole('link', { name: 'Zu den Bankzeilen' })).toHaveAttribute('href', '/bank');
  });

  it('counts a line taken back before with the rest once nothing stands', async () => {
    show([booking(1), booking(2), booking(3)]);
    await settle();
    await click(opener());
    await click(within(items()[0] as HTMLElement).getByRole('button', { name: 'Rückgängig' }));
    await takeAll();
    expect(row()).toHaveTextContent('3 Buchungen zurückgenommen');
    expect(screen.queryByRole('link', { name: 'Zu den Bankzeilen' })).toBeNull();
  });

  it('takes all back after the yes and says so', async () => {
    const { of } = show([booking(1), booking(2)]);
    await settle();
    await takeAll();
    expect(of('undo_bookings').map((c) => c.input.entryIds)).toEqual([['e1', 'e2']]);
    expect(row()).toHaveTextContent('2 Buchungen zurückgenommen');
    expect(screen.queryByRole('button', { name: /Vom Agenten gebucht/ })).toBeNull();
    expect(row()).toHaveTextContent('20.03');
    expect(screen.queryByRole('button', { name: /Wiederherstellen|Wieder buchen/ })).toBeNull();
  });

  it('leaves out of «Rückgängig» what another page owns, and that line opens instead', async () => {
    const { of } = show([booking(1), booking(2, { wayBack: 'void_payment' })]);
    await settle();
    await click(screen.getByRole('button', { name: 'Rückgängig' }));
    expect(of('undo_bookings')[0]?.input.entryIds).toEqual(['e1']);
    expect(row()).toHaveTextContent('1 Buchung zurückgenommen');
    expect(opener()).toHaveTextContent('1 Buchung');
    await click(opener());
    expect(screen.getByRole('button', { name: 'Buchung öffnen', description: /Wird an ihrem Platz zurückgenommen/ })).toBeInTheDocument();
  });

  it('gives a reversal no «Rückgängig», on the line and on the row', async () => {
    show([booking(1, { wayBack: null })]);
    await settle();
    await click(opener());
    expect(within(items()[0] as HTMLElement).getByRole('button', { name: 'Buchung öffnen' })).toHaveAccessibleDescription(/Ist selbst eine Rücknahme/);
    expect(screen.queryByRole('button', { name: 'Rückgängig' })).toBeNull();
  });

  it('names what stayed and why, and claims nothing for it', async () => {
    show([booking(1), booking(2)], {
      answer: (c) =>
        c.action === 'undo_bookings'
          ? { ok: true, items: [{ index: 0, entryId: 'e1', ok: true, result: { ok: true } }, { index: 1, entryId: 'e2', ok: false, refusal: { ok: false, error: 'period_locked' } }] }
          : undefined,
    });
    await settle();
    await takeAll();
    expect(screen.getByRole('alert')).toHaveTextContent('Nicht zurückgenommen: Lieferant 2.');
    expect(within(screen.getByRole('alert')).getByRole('link', { name: 'Zu den Perioden' })).toHaveAttribute('href', '/periods');
    expect(row()).toHaveTextContent('1 Buchung zurückgenommen');
    expect(opener()).toHaveTextContent('1 Buchung');
  });

  it('offers only what the person may do: no undo without the right to book, no «In Ordnung» without the right to review', async () => {
    show([booking(1, { look: [{ code: 'no_receipt' }] })], { can: (c) => c !== 'post' && c !== 'review' });
    await settle();
    expect(screen.queryByRole('button', { name: 'Rückgängig' })).toBeNull();
    await click(opener());
    expect(within(items()[0] as HTMLElement).getAllByRole('button').map((b) => b.textContent)).toEqual(['Lieferant 1']);
  });

  it('a refused call says why and claims nothing', async () => {
    show([booking(1)], { answer: (c) => (c.action === 'undo_bookings' ? { ok: false, error: 'permission_denied' } : undefined) });
    await settle();
    await click(screen.getByRole('button', { name: 'Rückgängig' }));
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(opener()).toHaveTextContent('1 Buchung');
  });
});

describe('u3, the list', () => {
  it('puts first what needs a look, six lines, then the rest', async () => {
    show(Array.from({ length: 9 }, (_, i) => booking(i + 1, i === 7 ? { look: [{ code: 'no_receipt' }] } : {})));
    await settle();
    await click(opener());
    expect(items()).toHaveLength(ROWS_SHOWN);
    expect(items()[0]).toHaveTextContent('Lieferant 8');
    expect(items()[0]).toHaveTextContent('Beleg fehlt');
    await click(screen.getByRole('button', { name: '3 weitere zeigen' }));
    expect(items()).toHaveLength(9);
  });

  it('«In Ordnung» signs every entry of the booking off and ends the look', async () => {
    const { of } = show([booking(1, { entryIds: ['e1', 'e1b'], look: [{ code: 'flagged', text: 'neuer Empfänger' }] })]);
    await settle();
    await click(opener());
    await click(screen.getByRole('button', { name: 'In Ordnung' }));
    expect(of('approve_entry').map((c) => c.input.entryId)).toEqual(['e1', 'e1b']);
    // The engine refuses the call without a key; each entry has its own.
    expect(new Set(of('approve_entry').map((c) => c.input.idempotencyKey)).size).toBe(2);
    expect(of('approve_entry').every((c) => typeof c.input.idempotencyKey === 'string')).toBe(true);
    expect(opener()).not.toHaveTextContent('ansehen');
  });

  it('a line taken back stays struck through in its place and opens its entry', async () => {
    const { of } = show([booking(1), booking(2)]);
    await settle();
    await click(opener());
    await click(within(items()[0] as HTMLElement).getByRole('button', { name: 'Rückgängig' }));
    expect(items()).toHaveLength(2);
    expect(items()[0]).toHaveTextContent('Lieferant 1');
    expect(screen.getByText('zurückgenommen')).toBeInTheDocument();
    expect(opener()).toHaveTextContent('1 Buchung');
    expect(within(items()[0] as HTMLElement).getByRole('button', { name: 'Buchung öffnen' })).toBeInTheDocument();
    expect(within(items()[0] as HTMLElement).queryByRole('button', { name: 'Rückgängig' })).toBeNull();
    expect(of('undo_bookings')).toHaveLength(1);
  });

  it('a new booking joins where it sorts, and no line on the page moves', () => {
    expect(placesWith([], ['a', 'b', 'c'])).toEqual(['a', 'b', 'c']);
    expect(placesWith(['a', 'b', 'c'], ['new', 'c', 'late'])).toEqual(['new', 'a', 'b', 'c', 'late']);
  });

  it('a line opens to its accounts, its text and the receipt of its bank line', async () => {
    const { of } = show([booking(1, { bankTxnId: 'bt1' })]);
    await settle();
    await click(opener());
    await click(screen.getByRole('button', { name: 'Lieferant 1' }));
    const line = items()[0] as HTMLElement;
    expect(line).toHaveTextContent('6500 Verwaltungsaufwand');
    expect(line).toHaveTextContent('1020 Bank');
    expect(of('files_list_linked').map((c) => c.input.entityKind)).toEqual(['journal_entry', 'bank_txn']);
    expect(within(line).getByRole('button', { name: 'Rechnung.pdf' })).toBeInTheDocument();
  });

  it('an open line adds what its line does not say: no reason twice, no text twice', async () => {
    show([booking(1, { party: null, text: 'Kontoführung Dezember', look: [{ code: 'flagged', text: 'neuer Empfänger' }, { code: 'no_receipt' }] })]);
    await settle();
    await click(opener());
    await click(screen.getByRole('button', { name: 'Kontoführung Dezember' }));
    const detail = document.querySelector('.agent-booked__detail') as HTMLElement;
    expect(detail).toHaveTextContent('Beleg fehlt');
    expect(detail).not.toHaveTextContent('neuer Empfänger');
    expect(detail).not.toHaveTextContent('Kontoführung Dezember');
    expect(within(detail).getByRole('link', { name: 'Buchung öffnen' })).toBeInTheDocument();
  });

  it('sorts by a head, and back to what needs a look', () => {
    const rows = [booking(1, { date: '2026-12-20' }), booking(2, { party: 'Aare AG' }), booking(3, { amountMinor: 90000, look: [{ code: 'no_receipt' }] })];
    const names = (key: Parameters<typeof sortBookings>[1]) => sortBookings(rows, key).map((b) => b.party);
    expect(names(null)[0]).toBe('Lieferant 3');
    expect(names('party')[0]).toBe('Aare AG');
    expect(names('amount')[0]).toBe('Lieferant 3');
    expect(names('date')[2]).toBe('Lieferant 1');
  });
});

describe('u3, since when', () => {
  const at = Date.parse('2026-12-23T09:00:00Z'); // a Wednesday

  it('counts from the end of the visit before this one; a reload changes nothing', () => {
    expect(noteVisit('ws', at - 20 * 3_600_000)).toBeNull();
    const before = noteVisit('ws', at);
    expect(before).toBe('2026-12-22T13:00:00.000Z');
    expect(noteVisit('ws', at + 60_000)).toBe(before);
    expect(noteVisit('ws', at + 60_000 + VISIT_GAP_MS + 1)).toBe('2026-12-23T09:01:00.000Z');
    expect(noteVisit('other', at)).toBeNull();
  });

  it('yesterday, Monday, and no mark yet begin at midnight in the book\'s time zone', () => {
    expect(dayStart('2026-12-22')).toBe('2026-12-21T23:00:00.000Z');
    expect(dayStart('2026-07-01')).toBe('2026-06-30T22:00:00.000Z');
    expect(sinceInstant('yesterday', null, at)).toBe('2026-12-21T23:00:00.000Z');
    expect(sinceInstant('last_visit', null, at)).toBe('2026-12-21T23:00:00.000Z');
    expect(sinceInstant('last_visit', '2026-12-22T17:04:00.000Z', at)).toBe('2026-12-22T17:04:00.000Z');
    expect(sinceInstant('week', null, at)).toBe('2026-12-20T23:00:00.000Z');
  });
});
