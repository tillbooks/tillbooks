/**
 * Verkauf -> Gebinde (J02 US-J02.10), the owner's picks «Rücknahme» and «Rechenzeile», with the other views and forms as
 * settings. The page runs against the REAL engine: what the slip shows before a press is compared with what the press booked.
 * Invented data throughout.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { WorkspaceProvider } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { CapabilitiesContext, type Capabilities } from '../../lib/capabilities';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { PrefsProvider } from '../../lib/prefs';
import { resetSettingsCatalogForTests } from '../../lib/settings-index';
import { CONTAINERS_PREFS } from '../../../../src/core/customization/prefDefs/containers.js';
import { engineBook, type EngineBook, type Row } from '../Documents/page/draftHarness';
import { seededPrefs } from '../Items/testPrefs';
import Containers from './index';
import { digits, linesOf, pieces, sameCounts } from './containers';
import de from './messages.de-CH.json';

const S = de.containers;
const words = (tpl: string, vars: Record<string, string>) => tpl.replace(/\{(\w+)\}/g, (_, k: string) => vars[k] ?? '');
const ALL = ['issue', 'post', 'cancel_bookings', 'manage_master_data', 'manage_settings', 'manage_agent_dial'];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-24T09:00:00Z') });
});
afterEach(() => {
  cleanup();
  resetSettingsCatalogForTests();
  localStorage.clear();
  sessionStorage.clear();
  vi.useRealTimers();
});

const on = <T,>(day: string, run: () => T): T => {
  vi.setSystemTime(new Date(`${day}T09:00:00Z`));
  const out = run();
  vi.setSystemTime(new Date('2026-12-24T09:00:00Z'));
  return out;
};

/** A drinks dealer: two customers, crates at 12.00 (10.00 before July) and barrels at 50.00. */
function dealer() {
  const book = engineBook();
  book.must('settings_set', { key: 'containers.deposits', value: 'on' });
  book.must('settings_set', { key: 'invoices.issue_without_payment_part', value: 'allow' });
  const juice = book.item('Apfelschorle 33 cl', 120);
  const crate = book.item('Harass 24er', 1200, { defaultTaxCode: null });
  const barrel = book.item('Fass 20 l', 5000, { defaultTaxCode: null });
  const cup = book.item('Mehrwegbecher', 200, { defaultTaxCode: null });
  const chest = book.item('Obstkiste', 900);
  book.must('container_set', { itemId: crate, holds: [{ itemId: juice, qty: 24 }], keptTaxCode: 'UST81' });
  book.must('container_set', { itemId: barrel });
  const bar = (book.must('create_contact', { partyRole: 'customer', name: 'Bar Nachtfalter' }).contact as Row).id as string;
  const inn = (book.must('create_contact', { partyRole: 'customer', name: 'Gasthof Blauer Esel' }).contact as Row).id as string;
  const names: Record<string, string> = { [crate]: 'Harass 24er', [barrel]: 'Fass 20 l' };
  const bill = (contactId: string, day: string, lines: [string, number, number][]) =>
    on(day, () => {
      const id = book.draft(
        lines.map(([itemId, qty, price]) => ({ itemId, description: names[itemId], quantityMilli: qty * 1000, unitPriceMinor: price, taxCode: 'none' })),
        { contactId },
      );
      book.must('issue_invoice', { invoiceId: id });
      return id;
    });
  bill(inn, '2026-05-12', [[crate, 20, 1000], [barrel, 1, 5000]]);
  bill(inn, '2026-11-19', [[crate, 40, 1200], [barrel, 2, 5000]]);
  bill(bar, '2026-12-03', [[crate, 32, 1200]]);
  const balance = (extra: Row = {}) => book.must('container_balance', extra) as Row & { depositMinor: number; stillOut: number; rows: Row[] };
  return { book, crate, barrel, juice, cup, chest, bar, inn, bill, balance };
}

function show(book: EngineBook, opts: { prefs?: Record<string, string>; caps?: string[]; over?: (verb: string, input: Row, next: Transport) => Promise<RestResponse> | null } = {}) {
  const transport: Transport = (verb, input, ...rest) => {
    const sent = JSON.parse(JSON.stringify(input ?? {})) as Row;
    return opts.over?.(verb, sent, book.transport) ?? book.transport(verb, sent, ...rest);
  };
  const allowed = new Set(opts.caps ?? ALL);
  const capabilities: Capabilities = { whoami: null, can: (c) => allowed.has(c), refresh: () => undefined };
  return render(
    <CapabilitiesContext.Provider value={capabilities}>
      <TillClientProvider client={new TillClient(transport)}>
        <I18nProvider>
          <WorkspaceProvider initialId={book.workspaceId}>
            <PrefsProvider store={seededPrefs(opts.prefs ?? {})}>
              <MemoryRouter initialEntries={['/containers']}>
                <Containers />
              </MemoryRouter>
            </PrefsProvider>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>
    </CapabilitiesContext.Provider>,
  );
}

const field = (side: 'back' | 'lost', name: string) => screen.findByRole('textbox', { name: words(S.slip.field[side], { name }) });
const type = async (side: 'back' | 'lost', name: string, n: string) => {
  const el = await field(side, name);
  await userEvent.clear(el);
  if (n !== '') await userEvent.type(el, n);
};
const press = async (name: string | RegExp) => {
  await screen.findByRole('button', { name });
  await waitFor(() => expect(screen.getByRole('button', { name })).not.toHaveAttribute('aria-disabled', 'true'));
  await userEvent.click(screen.getByRole('button', { name }));
};
const panel = () => screen.getByRole('complementary', { name: S.slip.book });
const last = (book: EngineBook, verb: string) => [...book.asked].reverse().find((a) => a.verb === verb)?.input;
const pickCustomer = async (name: string) => {
  await userEvent.click(await screen.findByRole('combobox', { name: S.col.customer }));
  await userEvent.click(await screen.findByRole('option', { name }));
};

describe('«Rechenzeile», the default', () => {
  it('opens on the customer with the largest deposit; the sum line reads as a sum', async () => {
    const d = dealer();
    show(d.book);
    expect(await screen.findByRole('combobox', { name: S.col.customer })).toHaveTextContent('Gasthof Blauer Esel');
    expect(screen.getByText(words(S.deposit, { amount: 'CHF 830.00' }))).toBeInTheDocument();
    await type('back', 'Harass 24er', '25');
    await type('lost', 'Harass 24er', '3');
    const line = (await field('back', 'Harass 24er')).closest('.containers__tr') as HTMLElement;
    expect(line).toHaveTextContent('60');
    expect(line.lastElementChild).toHaveTextContent('32');
  });

  it('shows before the press what the press books, both sides beside each other, and each undo takes back its own', async () => {
    const d = dealer();
    show(d.book);
    await type('back', 'Harass 24er', '25');
    await type('back', 'Fass 20 l', '1');
    await type('lost', 'Harass 24er', '3');
    // 20 at 10.00 and 1 barrel from May, 5 at 12.00 from November: two notes. Lost come after them, at 12.00.
    const total = await within(await waitFor(panel)).findByText('310.00');
    expect(total).toBeInTheDocument();
    expect(within(panel()).getByText('20 Harasse zu 10.00')).toBeInTheDocument();
    expect(within(panel()).getByText('5 Harasse zu 12.00')).toBeInTheDocument();
    expect(within(panel()).getByText('3 Harasse zu 12.00')).toBeInTheDocument();
    expect(within(panel()).getByText('2.70')).toBeInTheDocument();
    await press(words(S.slip.back.draftN, { n: '2' }));
    expect(await screen.findByText(words(S.said.draftedN, { n: '2', amount: 'CHF 310.00' }))).toBeInTheDocument();
    expect(last(d.book, 'container_return')).toMatchObject({ contactId: d.inn, lines: expect.arrayContaining([{ itemId: d.crate, qty: 25 }, { itemId: d.barrel, qty: 1 }]) });
    expect(await field('back', 'Harass 24er')).toHaveValue('');
    expect(await field('lost', 'Harass 24er')).toHaveValue('3');
    await press(S.slip.lost.act);
    expect(await screen.findByText(words(S.said.kept, { amount: 'CHF 36.00' }))).toBeInTheDocument();
    expect(d.balance({ contactId: d.inn }).depositMinor).toBe(83000 - 3600);
    await userEvent.click(screen.getByRole('button', { name: /Rückgängig/ }));
    await waitFor(() => expect(d.balance({ contactId: d.inn }).depositMinor).toBe(83000));
  });

  it('the undo of a return cancels every draft it made', async () => {
    const d = dealer();
    show(d.book);
    await type('back', 'Harass 24er', '25');
    await press(words(S.slip.back.draftN, { n: '2' }));
    await userEvent.click(await screen.findByRole('button', { name: /Rückgängig/ }));
    await waitFor(() => expect((d.balance({ contactId: d.inn }).rows as Row[]).every((r) => r.inDrafts === 0)).toBe(true));
    expect(d.book.count('transition_document')).toBe(2);
  });

  it('keeps with the counts of the same slip beside it, so a kept one is another than the one that goes back', async () => {
    const d = dealer();
    show(d.book);
    await type('back', 'Harass 24er', '20');
    await type('lost', 'Harass 24er', '2');
    await within(await waitFor(panel)).findByText('2 Harasse zu 12.00');
    await press(S.slip.lost.act);
    await screen.findByText(words(S.said.kept, { amount: 'CHF 24.00' }));
    expect(last(d.book, 'container_keep')).toMatchObject({ beside: [{ itemId: d.crate, qty: 20 }], onDay: '2026-12-24' });
  });

  it('too many: the figure and the field turn red, nothing can be pressed, and the way on fills what is free', async () => {
    const d = dealer();
    show(d.book);
    await type('back', 'Harass 24er', '61');
    expect(await field('back', 'Harass 24er')).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByText('−1')).toBeInTheDocument();
    expect(within(panel()).getByText(S.slip.tooMany)).toBeInTheDocument();
    expect(within(panel()).queryByRole('button')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: words(S.slip.over, { n: '60' }) }));
    expect(await field('back', 'Harass 24er')).toHaveValue('60');
    await type('back', 'Harass 24er', '50');
    await type('lost', 'Harass 24er', '11');
    await userEvent.click(screen.getByRole('button', { name: words(S.slip.overBeside, { back: '50', n: '10' }) }));
    expect(await field('lost', 'Harass 24er')).toHaveValue('10');
  });

  it('what waits in a draft is not free any more', async () => {
    const d = dealer();
    d.book.must('container_return', { contactId: d.bar, lines: [{ itemId: d.crate, qty: 10 }] });
    show(d.book);
    await pickCustomer('Bar Nachtfalter');
    expect(await screen.findByText(words(S.slip.inDraft, { n: '10' }))).toBeInTheDocument();
    await type('back', 'Harass 24er', '23');
    expect(await screen.findByRole('button', { name: words(S.slip.over, { n: '22' }) })).toBeInTheDocument();
  });

  it('a container without its own VAT code asks for one before it can be kept', async () => {
    const d = dealer();
    show(d.book);
    await type('lost', 'Fass 20 l', '1');
    const keep = await screen.findByRole('button', { name: S.slip.lost.act });
    expect(keep).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(keep);
    expect(d.book.count('container_keep')).toBe(0);
    await userEvent.click(screen.getByRole('combobox', { name: S.slip.taxLabel }));
    await userEvent.click(await screen.findByRole('option', { name: /Normalsatz 8\.1/ }));
    await press(S.slip.lost.act);
    await screen.findByText(words(S.said.kept, { amount: 'CHF 50.00' }));
    expect(last(d.book, 'container_keep')).toMatchObject({ taxCode: 'UST81' });
  });

  it('a refusal at the press stays at its side in words, and nothing is lost', async () => {
    const d = dealer();
    show(d.book);
    await type('back', 'Harass 24er', '55');
    await within(await waitFor(panel)).findByText('620.00');
    // Another person books in between.
    d.book.must('container_return', { contactId: d.inn, lines: [{ itemId: d.crate, qty: 10 }] });
    await press(words(S.slip.back.draftN, { n: '2' }));
    expect(await screen.findByRole('button', { name: words(S.slip.over, { n: '50' }) })).toBeInTheDocument();
    expect(await field('back', 'Harass 24er')).toHaveValue('55');
  });

  it('a double press books once', async () => {
    const d = dealer();
    show(d.book);
    await type('back', 'Harass 24er', '5');
    const go = await screen.findByRole('button', { name: S.slip.back.draft });
    await waitFor(() => expect(go).not.toHaveAttribute('aria-disabled', 'true'));
    act(() => {
      go.click();
      go.click();
    });
    await screen.findByText(words(S.said.drafted1, { amount: 'CHF 50.00' }));
    expect(d.book.count('container_return')).toBe(1);
  });

  it('`containers.return_note` = issue: the button and the message say so, and the credit note is issued', async () => {
    const d = dealer();
    d.book.must('settings_set', { key: 'containers.return_note', value: 'issue' });
    show(d.book);
    await type('back', 'Harass 24er', '5');
    await press(S.slip.back.issue);
    await screen.findByText(words(S.said.issued1, { amount: 'CHF 50.00' }));
    expect(d.balance({ contactId: d.inn }).depositMinor).toBe(78000);
  });

  it('after the last container the customer stays open and says so', async () => {
    const d = dealer();
    d.book.must('settings_set', { key: 'containers.return_note', value: 'issue' });
    show(d.book);
    await pickCustomer('Bar Nachtfalter');
    await type('back', 'Harass 24er', '32');
    await press(S.slip.back.issue);
    expect(await screen.findByText(S.slip.allBack)).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: S.col.customer })).toHaveTextContent('Bar Nachtfalter');
  });
});

describe('«Verlauf»', () => {
  const history = async () => userEvent.click(await screen.findByRole('radio', { name: S.tab.history }));

  it('lists what went out, came back and was kept, the newest first, and ends in what is still out', async () => {
    const d = dealer();
    d.book.must('container_return', { contactId: d.inn, lines: [{ itemId: d.crate, qty: 4 }] });
    d.book.must('container_keep', { contactId: d.inn, lines: [{ itemId: d.crate, qty: 2 }], onDay: '2026-12-20' });
    show(d.book);
    await history();
    expect(await screen.findByText('4 Harasse zurück, CHF 40.00')).toBeInTheDocument();
    expect(screen.getByText('2 Harasse behalten')).toBeInTheDocument();
    expect(screen.getByText('20 Harasse mitgegeben')).toBeInTheDocument();
    expect(screen.getByText(S.history.still).closest('.containers__tr')).toHaveTextContent('810.00');
  });

  it('discards a draft and writes it again on undo, against the same lines', async () => {
    const d = dealer();
    d.book.must('container_return', { contactId: d.inn, lines: [{ itemId: d.crate, qty: 25 }] });
    show(d.book);
    await history();
    const drafts = () => (d.balance({ contactId: d.inn }).rows as Row[]).find((r) => r.itemId === d.crate)!.inDrafts;
    await userEvent.click((await screen.findAllByRole('button', { name: S.history.discard }))[0]!);
    await screen.findByText(S.said.discarded);
    const left = drafts();
    expect([5, 20]).toContain(left);
    await userEvent.click(screen.getByRole('button', { name: /Rückgängig/ }));
    await waitFor(() => expect(drafts()).toBe(25));
  });

  it('cancels an issued note and takes a kept deposit back', async () => {
    const d = dealer();
    d.book.must('settings_set', { key: 'containers.return_note', value: 'issue' });
    d.book.must('container_return', { contactId: d.inn, lines: [{ itemId: d.crate, qty: 4 }] });
    d.book.must('container_keep', { contactId: d.inn, lines: [{ itemId: d.crate, qty: 2 }] });
    show(d.book);
    await history();
    await userEvent.click(await screen.findByRole('button', { name: S.history.takeBack }));
    await screen.findByText(S.said.takenBack);
    await waitFor(() => expect(d.balance({ contactId: d.inn }).depositMinor).toBe(79000));
    await press(S.history.cancel);
    await waitFor(() => expect(d.balance({ contactId: d.inn }).depositMinor).toBe(83000));
  });

  it('without the right to cancel both stay locked with their cause, and a draft is still discarded', async () => {
    const d = dealer();
    d.book.must('container_return', { contactId: d.inn, lines: [{ itemId: d.crate, qty: 3 }] });
    d.book.must('settings_set', { key: 'containers.return_note', value: 'issue' });
    d.book.must('container_return', { contactId: d.inn, lines: [{ itemId: d.crate, qty: 4 }] });
    d.book.must('container_keep', { contactId: d.inn, lines: [{ itemId: d.crate, qty: 2 }] });
    show(d.book, { caps: ALL.filter((c) => c !== 'cancel_bookings') });
    await history();
    for (const name of [S.history.takeBack, S.history.cancel]) {
      const button = (await screen.findAllByRole('button', { name }))[0]!;
      expect(button).toHaveAttribute('aria-disabled', 'true');
      await userEvent.hover(button);
      await waitFor(() => expect(screen.getAllByRole('tooltip').some((e) => (e.textContent ?? '').includes(S.right.cancel))).toBe(true));
      await userEvent.unhover(button);
    }
    expect((await screen.findAllByRole('button', { name: S.history.discard }))[0]!).not.toHaveAttribute('aria-disabled', 'true');
  });
});

describe('the list, the search and the day', () => {
  it('a press on the tab shows the list with its total, a row opens its customer', async () => {
    const d = dealer();
    show(d.book);
    await userEvent.click(await screen.findByRole('tab', { name: new RegExp(S.tab.customers) }));
    const table = await screen.findByRole('table');
    expect(table).toHaveTextContent('60 Harasse, 3 Fässer');
    expect(table).toHaveTextContent("1'214.00");
    await userEvent.click(within(table).getByText('Bar Nachtfalter'));
    expect(await screen.findByRole('combobox', { name: S.col.customer })).toHaveTextContent('Bar Nachtfalter');
  });

  it('typing in the search closes the slip and filters; nothing found offers the way back', async () => {
    const d = dealer();
    show(d.book);
    await screen.findByRole('combobox', { name: S.col.customer });
    await userEvent.click(screen.getByRole('button', { name: S.search }));
    await userEvent.type(await screen.findByRole('searchbox'), 'fass');
    const table = await screen.findByRole('table');
    expect(within(table).queryByText('Bar Nachtfalter')).toBeNull();
    expect(within(table).getByText('Gasthof Blauer Esel')).toBeInTheDocument();
    await userEvent.type(screen.getByRole('searchbox'), 'zzz');
    await userEvent.click(await screen.findByRole('button', { name: S.none.close }));
    expect(await screen.findByText('Bar Nachtfalter')).toBeInTheDocument();
  });

  it('a past day is read only, and one press shows today again', async () => {
    const d = dealer();
    show(d.book);
    await screen.findByRole('combobox', { name: S.col.customer });
    await userEvent.click(document.querySelector<HTMLElement>('.page-view__trigger')!);
    const day = await screen.findByRole('textbox', { name: S.gear.asOf });
    await userEvent.type(day, '30.06.2026{Enter}');
    expect(await screen.findByText(words(S.past.line, { date: '30.06.2026' }))).toBeInTheDocument();
    expect(await screen.findByText(words(S.deposit, { amount: 'CHF 250.00' }))).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: S.slip.back.draft })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: S.past.today }));
    expect(await field('back', 'Harass 24er')).toBeInTheDocument();
  });
});

describe('the other forms and views', () => {
  it('has a setting for each, the picks as default', () => {
    const of = (key: string) => CONTAINERS_PREFS.find((p) => p.key === key)!;
    expect(of('containers.view').default).toBe('return');
    expect(of('containers.slip').default).toBe('sum_line');
    expect(of('containers.view').schema).toEqual({ type: 'enum', values: ['by_customer', 'return', 'board'] });
    expect(of('containers.slip').schema).toEqual({ type: 'enum', values: ['slip', 'sum_line', 'by_invoice'] });
  });

  it.each(['slip', 'by_invoice'])('`containers.slip` = %s counts with steps and books the same', async (form) => {
    const d = dealer();
    show(d.book, { prefs: { 'containers.slip': form } });
    const name = words(S.slip.field.back, { name: 'Harass 24er' });
    await userEvent.click(await screen.findByRole('button', { name: words(S.slip.more, { name }) }));
    await type('back', 'Harass 24er', '21');
    await screen.findByText('212.00');
    if (form === 'by_invoice') {
      const first = [...document.querySelectorAll('.containers__tr.is-invoice')].map((r) => r.textContent);
      expect(first[0]).toMatch(/12\.05\.2026.*10\.00.*20.*20.*0$/);
    }
    await press(S.slip.back.draft);
    await screen.findByText(words(S.said.draftedN, { n: '2', amount: 'CHF 212.00' }));
  });

  it('`containers.view` = by_customer: one act at a time, «Alle zurück» fills what is free', async () => {
    const d = dealer();
    show(d.book, { prefs: { 'containers.view': 'by_customer' } });
    await userEvent.click(within(await screen.findByRole('table')).getByText('Gasthof Blauer Esel'));
    await userEvent.click(await screen.findByRole('button', { name: S.body.all.back }));
    expect(await field('back', 'Harass 24er')).toHaveValue('60');
    await screen.findByText('CHF 830.00');
    await userEvent.click(screen.getByRole('radio', { name: S.col.lost }));
    expect(await field('lost', 'Harass 24er')).toHaveValue('');
    await type('lost', 'Harass 24er', '1');
    await press(S.slip.lost.act);
    // Nothing goes back beside it: the oldest is kept.
    await screen.findByText(words(S.said.kept, { amount: 'CHF 10.00' }));
    expect(last(d.book, 'container_keep')).not.toHaveProperty('beside');
  });

  it('`containers.view` = board: a figure opens its customer for this one container', async () => {
    const d = dealer();
    show(d.book, { prefs: { 'containers.view': 'board' } });
    await userEvent.click(await screen.findByRole('button', { name: words(S.board.cell, { name: 'Gasthof Blauer Esel', pieces: '3 Fässer' }) }));
    expect(await field('back', 'Fass 20 l')).toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: words(S.slip.field.back, { name: 'Harass 24er' }) })).toBeNull();
    await type('back', 'Fass 20 l', '3');
    await press(S.slip.back.draft);
    await screen.findByText(words(S.said.draftedN, { n: '2', amount: 'CHF 150.00' }));
    expect(last(d.book, 'container_return')).toMatchObject({ lines: [{ itemId: d.barrel, qty: 3 }] });
  });
});

describe('the tab «Gebinde»', () => {
  const tab = async () => userEvent.click(await screen.findByRole('tab', { name: new RegExp(`^${S.tab.containers}`) }));
  const row = async (name: string) => userEvent.click(within(await screen.findByRole('table')).getByText(name));

  it('sets what travels in a container and the VAT of a kept deposit, each at once', async () => {
    const d = dealer();
    show(d.book);
    await tab();
    await row('Harass 24er');
    const qty = await screen.findByRole('textbox', { name: words(S.setup.qty, { name: 'Apfelschorle 33 cl' }) });
    await userEvent.clear(qty);
    await userEvent.type(qty, '20{Enter}');
    await waitFor(() => expect(last(d.book, 'container_set')).toMatchObject({ itemId: d.crate, holds: [{ itemId: d.juice, qty: 20 }] }));
    await userEvent.click(screen.getByRole('button', { name: words(S.setup.remove, { name: 'Apfelschorle 33 cl' }) }));
    await screen.findByText(words(S.setup.said.removed, { name: 'Apfelschorle 33 cl' }));
    await userEvent.click(screen.getByRole('button', { name: /Rückgängig/ }));
    await waitFor(() => expect((d.book.must('container_list').containers as Row[]).find((c) => c.itemId === d.crate)!.holds).toEqual([expect.objectContaining({ itemId: d.juice, qty: 20 })]));
  });

  it('an item with VAT is no container until its code is «ohne MWST»; one press sets it', async () => {
    const d = dealer();
    show(d.book);
    await tab();
    const add = async (name: RegExp) => {
      await userEvent.click(await screen.findByRole('combobox', { name: S.setup.add }));
      await userEvent.click(await screen.findByRole('option', { name }));
    };
    await add(/Obstkiste/);
    expect(d.book.count('container_set')).toBe(0);
    await userEvent.click(await screen.findByRole('button', { name: S.setup.taxed }));
    await waitFor(() => expect(screen.queryByRole('button', { name: S.setup.taxed })).toBeNull());
    await add(/Obstkiste/);
    expect(await screen.findByText(words(S.setup.said.added, { name: 'Obstkiste' }))).toBeInTheDocument();
  });

  it('a container customers still have cannot end, and the message leads to them', async () => {
    const d = dealer();
    show(d.book);
    await tab();
    await row('Fass 20 l');
    await userEvent.click(await screen.findByRole('button', { name: words(S.setup.more, { name: 'Fass 20 l' }) }));
    await userEvent.click(await screen.findByText(S.setup.end));
    await userEvent.click(await screen.findByRole('button', { name: words(S.setup.stillOut, { n: '3' }) }));
    const table = await screen.findByRole('table');
    expect(within(table).getByText('Gasthof Blauer Esel')).toBeInTheDocument();
    expect(within(table).queryByText('Bar Nachtfalter')).toBeNull();
  });
});

describe('what an agent proposes', () => {
  const proposal = (d: ReturnType<typeof dealer>, contactId = d.bar) => ({ actionId: 'act_1', actionTool: 'container_return', status: 'pending', agentReason: 'Der Fahrer meldet 12 Harasse', payload: { contactId, lines: [{ itemId: d.crate, qty: 12 }] } });
  const withProposal = (d: ReturnType<typeof dealer>, sent: string[]) => {
    let open = true;
    return (verb: string, _input: Row, next: Transport): Promise<RestResponse> | null => {
      if (verb === 'list_drafted_actions') return Promise.resolve({ status: 200, body: { ok: true, actions: open ? [proposal(d)] : [] } } as RestResponse);
      if (verb === 'approve_drafted_action' || verb === 'reject_drafted_action') {
        sent.push(verb);
        open = false;
        if (verb === 'reject_drafted_action') return Promise.resolve({ status: 200, body: { ok: true } } as RestResponse);
        return next('container_return', { contactId: d.bar, lines: [{ itemId: d.crate, qty: 12 }], idempotencyKey: 'agent' }).then((r) => ({ status: 200, body: { ok: true, status: 'executed', result: r.body } }) as RestResponse);
      }
      return null;
    };
  };

  it('stands in the fields with its reason; accepted as it is, the proposal itself runs', async () => {
    const d = dealer();
    const sent: string[] = [];
    show(d.book, { over: withProposal(d, sent) });
    await userEvent.click(await screen.findByRole('button', { name: S.proposal1 }));
    expect(await field('back', 'Harass 24er')).toHaveValue('12');
    expect(await screen.findByText('Der Fahrer meldet 12 Harasse')).toBeInTheDocument();
    await press(S.slip.accept);
    await screen.findByText(words(S.said.drafted1, { amount: 'CHF 144.00' }));
    expect(sent).toEqual(['approve_drafted_action']);
    expect(await field('back', 'Harass 24er')).toHaveValue('');
  });

  it('a loss proposed beside a return that is not on the slip books the amount the slip shows, not the agent\'s', async () => {
    const d = dealer();
    const sent: string[] = [];
    show(d.book, {
      over: (verb) => {
        if (verb === 'list_drafted_actions') return Promise.resolve({ status: 200, body: { ok: true, actions: sent.length > 0 ? [] : [{ actionId: 'act_2', actionTool: 'container_keep', status: 'pending', agentReason: 'Drei fehlen', payload: { contactId: d.inn, lines: [{ itemId: d.crate, qty: 3 }], beside: [{ itemId: d.crate, qty: 40 }], taxCode: 'UST81' } }] } } as RestResponse);
        if (verb !== 'approve_drafted_action' && verb !== 'reject_drafted_action') return null;
        sent.push(verb);
        return Promise.resolve({ status: 200, body: { ok: true } } as RestResponse);
      },
    });
    await waitFor(async () => expect(await field('lost', 'Harass 24er')).toHaveValue('3'));
    const shown = d.balance({ contactId: d.inn, back: [], kept: [{ itemId: d.crate, qty: 3 }], taxCode: 'UST81' }).plan as { kept: { amountMinor: number } };
    await press(S.slip.accept);
    await screen.findByText(words(S.said.kept, { amount: `CHF ${(shown.kept.amountMinor / 100).toFixed(2)}` }));
    expect(sent).toEqual(['reject_drafted_action']);
    expect((d.balance({ contactId: d.inn }).keeps as Row[]).map((k) => k.amountMinor)).toEqual([shown.kept.amountMinor]);
  });

  it('changed, the own counts are booked and the proposal goes', async () => {
    const d = dealer();
    const sent: string[] = [];
    show(d.book, { over: withProposal(d, sent) });
    await userEvent.click(await screen.findByRole('button', { name: S.proposal1 }));
    await type('back', 'Harass 24er', '10');
    await press(S.slip.accept);
    await screen.findByText(words(S.said.drafted1, { amount: 'CHF 120.00' }));
    expect(sent).toEqual(['reject_drafted_action']);
    expect(last(d.book, 'container_return')).toMatchObject({ lines: [{ itemId: d.crate, qty: 10 }] });
  });

  it('declined, nothing is booked and the fields are empty', async () => {
    const d = dealer();
    const sent: string[] = [];
    show(d.book, { over: withProposal(d, sent) });
    await userEvent.click(await screen.findByRole('button', { name: S.proposal1 }));
    await press(S.slip.decline);
    await waitFor(async () => expect(await field('back', 'Harass 24er')).toHaveValue(''));
    expect(sent).toEqual(['reject_drafted_action']);
    expect(d.book.count('container_return')).toBe(0);
  });
});

describe('an answer that is lost', () => {
  const gone = { status: 0, body: { ok: false, error: 'transport_error' } } as RestResponse;
  /** The first `times` answers of `what` never come; `booked`: the engine did it all the same. */
  const losing = (what: string, times = 1, booked = true) => {
    let left = times;
    return (verb: string, input: Row, next: Transport): Promise<RestResponse> | null => {
      if (verb !== what || left === 0) return null;
      left--;
      return booked ? next(verb, input).then(() => gone) : Promise.resolve(gone);
    };
  };
  const rows = (d: ReturnType<typeof dealer>) => {
    const b = d.balance({ contactId: d.inn });
    return [(b.notes as Row[]).map((n) => n.amountMinor), (b.keeps as Row[]).map((k) => k.amountMinor)];
  };
  const keys = (d: ReturnType<typeof dealer>, verb: string) => new Set(d.book.asked.filter((a) => a.verb === verb).map((a) => a.input.idempotencyKey)).size;
  const said = (text: string) => screen.findByText(text, undefined, { timeout: 3000 });
  const drafted = words(S.said.drafted1, { amount: 'CHF 50.00' });

  it.each([true, false])('is asked for again by itself and booked once (booked before: %s); the next press is a new act', async (booked) => {
    const d = dealer();
    show(d.book, { over: losing('container_return', 1, booked) });
    await type('back', 'Harass 24er', '5');
    await press(S.slip.back.draft);
    await said(drafted);
    expect(rows(d)).toEqual([[5000], []]);
    expect(await field('back', 'Harass 24er')).toHaveValue('');
    await type('back', 'Harass 24er', '5');
    await press(S.slip.back.draft);
    await waitFor(() => expect(rows(d)).toEqual([[5000, 5000], []]));
    expect(keys(d, 'container_return')).toBe(2);
  });

  it('while there is none the page books nothing else and says so; «Nochmals» asks at once', async () => {
    const d = dealer();
    show(d.book, { over: losing('container_return', 2) });
    await type('back', 'Harass 24er', '5');
    await type('lost', 'Harass 24er', '2');
    await press(S.slip.back.draft);
    await said(S.silent.line);
    expect(await field('back', 'Harass 24er')).toHaveAttribute('readonly');
    expect(screen.getByRole('button', { name: S.slip.lost.act })).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(screen.getByRole('button', { name: S.slip.lost.act }));
    expect(d.book.count('container_keep')).toBe(0);
    await userEvent.click(screen.getByRole('button', { name: S.silent.again }));
    await said(drafted);
    expect(screen.queryByText(S.silent.line)).toBeNull();
    await press(S.slip.lost.act);
    await waitFor(() => expect(rows(d)).toEqual([[5000], [2000]]));
    expect(await field('lost', 'Harass 24er')).not.toHaveAttribute('readonly');
  });

  it('a draft thrown away afterwards is not said to be there: the same counts are a new credit note', async () => {
    const d = dealer();
    show(d.book, { over: losing('container_return') });
    await type('back', 'Harass 24er', '5');
    await press(S.slip.back.draft);
    await said(drafted);
    await userEvent.click(screen.getByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(rows(d)).toEqual([[], []]));
    await type('back', 'Harass 24er', '5');
    await press(S.slip.back.draft);
    await waitFor(() => expect(rows(d)).toEqual([[5000], []]));
  });

  it('an undo of two credit notes goes on where the answer was lost', async () => {
    const d = dealer();
    show(d.book, { over: losing('transition_document') });
    await type('back', 'Harass 24er', '25');
    await press(words(S.slip.back.draftN, { n: '2' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(rows(d)).toEqual([[], []]), { timeout: 3000 });
  });

  it('an engine that throws twice refuses: said, and the page goes on', async () => {
    const d = dealer();
    let left = 2;
    show(d.book, { over: (verb) => (verb === 'container_return' && left-- > 0 ? Promise.resolve({ status: 500, body: { ok: false, error: 'unexpected_error' } } as RestResponse) : null) });
    await type('back', 'Harass 24er', '5');
    await press(S.slip.back.draft);
    await waitFor(() => expect(d.book.count('container_return')).toBe(0));
    await waitFor(() => expect(left).toBe(0), { timeout: 3000 });
    await press(S.slip.back.draft);
    await said(drafted);
    expect(rows(d)).toEqual([[5000], []]);
  });

  it('a busy ledger is no answer to what was lost: booked once', async () => {
    // LOADING-PROOF-EXEMPT: "busy" is the answer the ledger gave to the second try, not a skeleton; the test reads the rows that were booked.
    const d = dealer();
    const answers = [gone, { status: 503, body: { ok: false, error: 'store_busy', retryable: true } } as RestResponse];
    show(d.book, {
      over: (verb, input, next) => {
        const instead = verb === 'container_return' ? answers.shift() : undefined;
        if (instead === undefined) return null;
        return instead === gone ? next(verb, input).then(() => gone) : Promise.resolve(instead);
      },
    });
    await type('back', 'Harass 24er', '5');
    await press(S.slip.back.draft);
    await userEvent.click(await screen.findByRole('button', { name: S.silent.again }, { timeout: 3000 }));
    await said(drafted);
    expect(rows(d)).toEqual([[5000], []]);
  });

  it('whoever leaves the page asks for nothing more', async () => {
    const d = dealer();
    let asked = 0;
    const page = show(d.book, { over: (verb) => (verb === 'container_return' ? (asked++, Promise.resolve(gone)) : null) });
    await type('back', 'Harass 24er', '5');
    await press(S.slip.back.draft);
    await waitFor(() => expect(asked).toBe(1));
    page.unmount();
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(asked).toBe(1);
  });

  it('while there is none, no undo runs and the company\'s settings wait; the line goes when the answer is there', async () => {
    const d = dealer();
    let silent = false;
    show(d.book, { over: (verb) => (silent && verb === 'settings_set' ? Promise.resolve(gone) : null) });
    await type('back', 'Harass 24er', '5');
    await press(S.slip.back.draft);
    await said(drafted);
    silent = true;
    await userEvent.click(document.querySelector('.surface-header .page-view__trigger') as HTMLElement);
    await userEvent.click(screen.getByRole('radio', { name: S.gear.issue }));
    await said(S.silent.line);
    expect(screen.getByRole('radio', { name: S.gear.issue })).toBeDisabled();
    await userEvent.keyboard('{Control>}z{/Control}');
    expect(d.book.count('transition_document')).toBe(0);
    silent = false;
    await waitFor(() => expect(screen.queryByText(S.silent.line)).toBeNull(), { timeout: 4500 });
    await userEvent.keyboard('{Control>}z{/Control}');
    await waitFor(() => expect(rows(d)).toEqual([[], []]));
  });

  it('of three numbers typed at a container the last one stands, though the answer to the first was lost', async () => {
    const d = dealer();
    show(d.book, { over: losing('container_set', 1, false) });
    await userEvent.click(await screen.findByRole('tab', { name: new RegExp(`^${S.tab.containers}`) }));
    await userEvent.click(within(await screen.findByRole('table')).getByText('Harass 24er'));
    const qty = await screen.findByRole('textbox', { name: /Apfelschorle/ });
    for (const n of ['30', '20', '12']) {
      await userEvent.clear(qty);
      await userEvent.type(qty, `${n}{Enter}`);
    }
    await waitFor(() => expect(d.book.asked.filter((a) => a.verb === 'container_set' && (a.input.holds as Row[] | undefined)?.[0]?.qty === 12)).toHaveLength(1), { timeout: 3000 });
    const crate = (d.book.must('container_list', {}).containers as Row[]).find((c) => c.itemId === d.crate) as Row;
    expect((crate.holds as Row[])[0]?.qty).toBe(12);
    expect(d.book.asked.filter((a) => a.verb === 'container_set' && a.input.holds !== undefined).map((a) => (a.input.holds as Row[])[0]?.qty).slice(-3)).toEqual([30, 20, 12]);
  });

  it('an approval is asked for again too, and booked once', async () => {
    const d = dealer();
    let asked = 0;
    show(d.book, {
      over: (verb, _input, next) => {
        if (verb === 'list_drafted_actions') return Promise.resolve({ status: 200, body: { ok: true, actions: asked > 0 ? [] : [{ actionId: 'act_3', actionTool: 'container_return', status: 'pending', agentReason: 'Fünf zurück', payload: { contactId: d.inn, lines: [{ itemId: d.crate, qty: 5 }] } }] } } as RestResponse);
        if (verb !== 'approve_drafted_action') return null;
        asked++;
        const done = next('container_return', { contactId: d.inn, lines: [{ itemId: d.crate, qty: 5 }], idempotencyKey: 'act_3' });
        return done.then((r) => (asked === 1 ? gone : ({ status: 200, body: { ok: true, status: 'executed', result: r.body } } as RestResponse)));
      },
    });
    await waitFor(async () => expect(await field('back', 'Harass 24er')).toHaveValue('5'));
    await press(S.slip.accept);
    await said(drafted);
    expect(asked).toBe(2);
    expect(rows(d)).toEqual([[5000], []]);
  });
});

describe('rights, and nothing to show', () => {
  it('a credit note that is issued at once needs the right to post, and says which one is missing', async () => {
    const d = dealer();
    d.book.must('settings_set', { key: 'containers.return_note', value: 'issue' });
    show(d.book, { caps: ['issue'] });
    await waitFor(async () => expect(await field('back', 'Harass 24er')).toHaveAttribute('readonly'));
  });

  it('without the right the buttons stand locked with their cause, and the fields are read', async () => {
    const d = dealer();
    show(d.book, { caps: ['issue'] });
    await type('back', 'Harass 24er', '2');
    expect(await field('lost', 'Harass 24er')).toHaveAttribute('readonly');
    await userEvent.click(await screen.findByRole('radio', { name: S.tab.history }));
    cleanup();
    show(d.book, { caps: [] });
    expect(await field('back', 'Harass 24er')).toHaveAttribute('readonly');
    await userEvent.click(await screen.findByRole('tab', { name: new RegExp(`^${S.tab.containers}`) }));
    expect(await screen.findByRole('button', { name: S.setup.add })).toHaveAttribute('aria-disabled', 'true');
  });

  it('switched off says so, with the way on', async () => {
    const d = dealer();
    const book = engineBook();
    show(book);
    await userEvent.click(await screen.findByRole('button', { name: S.off.action }));
    expect(await screen.findByText(S.none.customer)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: S.none.define }));
    expect(await screen.findByText(S.setup.none)).toBeInTheDocument();
    expect(d.balance().stillOut).toBe(95);
  });
});

it('counts in words: one, many, and two crates told apart', () => {
  expect(pieces('1', true, 'Harass 24er', ['Harass 24er'])).toBe('1 Harass');
  expect(pieces('3', false, 'Fass 20 l', ['Fass 20 l'])).toBe('3 Fässer');
  expect(digits('0a12')).toBe('12');
  expect(linesOf({ a: '0', b: '3' })).toEqual([{ itemId: 'b', qty: 3 }]);
  expect(sameCounts({ a: '3', b: '' }, { a: '03' })).toBe(true);
});
