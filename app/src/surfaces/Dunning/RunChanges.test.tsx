/**
 * One reminder of a proposed run changed where it stands (US-A15.33, the owner's pick «In der Tabelle», 25.12.2026): what
 * each choice sends, what a refusal says, what the way back sends, and what an issued run or a reader shows.
 *
 * The engine is a stand-in that keeps the run it was told and records every call. Every name and figure is invented.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { axe } from 'jest-axe';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesContext, CAP, type Capabilities } from '../../lib/capabilities';
import Dunning from './index';
// The engine's own list_accounts answer for the shipped chart (pinned by test/accounts/studio-list-accounts-fixture.test.mjs).
import listAccountsFixture from '../Accounts/list-accounts.fixture.json';

type Input = Record<string, unknown>;
const ok = (data: Input = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const no = (error: string, more: Input = {}): RestResponse => ({ status: 409, body: { ok: false, error, ...more } });

const LEVELS = [1, 2, 3].map((level) => ({ level, daysOverdue: level * 10, minIntervalDays: 10, deadlineDays: 10, feeMinor: level * 1000, bookFee: true, feeIncomeAccountId: 'a_fee', taxCode: null, showInterest: false, interestBp: 500, templateKey: 'standard' }));
const item = (n: number, over: Input = {}) => ({
  documentId: `doc_${n}`, debtorId: `c_${n}`, debtorName: n === 1 ? 'Muster Holzbau AG' : 'Beispiel Gastro GmbH', number: `R-${n}`, level: 1, currency: 'CHF', overdueMinor: 108100, feeMinor: 1000, feeBooked: false,
  demandedFeeMinor: 0, interestMinor: null, daysOverdue: 45, dueDate: '2026-06-01', sentAt: null, sendError: null, ...over,
});
const group = (n: number, over: Input = {}) => ({ debtorId: `c_${n}`, debtorName: n === 1 ? 'Muster Holzbau AG' : 'Beispiel Gastro GmbH', itemCount: 1, maxLevel: 1, totalsByCurrency: { CHF: 109100 }, sent: false, sendError: null, letterText: null as string | null, ...over });

function engine(status = 'proposed') {
  const calls: { action: string; input: Input }[] = [];
  const run = { runId: 'run_1', runDate: '2026-07-16', status, feeEntryId: null, feeSkippedReason: null, createdAt: '2026-07-16T00:00:00.000Z', issuedAt: null, sentAt: null, items: [item(1), item(2)], debtors: [group(1), group(2)], takenOut: [] as Input[] };
  const answers: Record<string, (input: Input) => RestResponse> = {
    list_saved_views: () => ok({ entityKind: 'dunning_run', savedViews: [] }),
    list_accounts: () => ok({ accounts: listAccountsFixture.accounts }),
    vat_codes: () => ok({ taxCodes: [] }),
    get_dunning_config: () => ok({ levels: LEVELS, configured: true, interestFloorBp: 500 }),
    list_dunning_runs: () => ok({ runs: [{ runId: 'run_1', runDate: '2026-07-16', status, itemCount: 2, debtorCount: 2, maxLevel: 1, feeEntryId: null, feeSkippedReason: null, issuedAt: null, sentAt: null }], truncated: false }),
    get_dunning_run: () => ok(run),
    dunning_run_edit: (i) => {
      if (typeof i.documentId === 'string') run.items = run.items.map((x) => (x.documentId === i.documentId ? { ...x, feeMinor: i.feeMinor as number } : x));
      if (typeof i.debtorId === 'string') run.debtors = run.debtors.map((g) => (g.debtorId === i.debtorId ? { ...g, letterText: i.letterText === '' ? null : (i.letterText as string) } : g));
      return ok(run);
    },
    dunning_run_exclude: (i) => {
      if (i.putBack === true) {
        run.takenOut = run.takenOut.filter((o) => o.documentId !== i.documentId);
        run.items = [...run.items, item(Number(String(i.documentId).slice(4)))];
      } else {
        const gone = run.items.find((x) => x.documentId === i.documentId);
        run.items = run.items.filter((x) => x.documentId !== i.documentId);
        if (gone !== undefined) run.takenOut = [...run.takenOut, { documentId: gone.documentId, number: gone.number, debtorId: gone.debtorId, debtorName: gone.debtorName, level: 1, currency: gone.currency, overdueMinor: gone.overdueMinor, daysOverdue: gone.daysOverdue, dueDate: gone.dueDate }];
      }
      return ok(run);
    },
  };
  const client = new TillClient(async (action, input) => {
    calls.push({ action, input });
    return answers[action]?.(input) ?? { status: 404, body: { ok: false, error: 'unknown_action' } };
  });
  return { client, calls, answers, run, sent: (action: string) => calls.filter((c) => c.action === action).map((c) => c.input) };
}

async function show(e: ReturnType<typeof engine>, held?: readonly string[]) {
  const inner = (
    <MemoryRouter initialEntries={['/dunning?runId=run_1']}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws">
          <TillClientProvider client={e.client}>
            <Dunning />
          </TillClientProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </MemoryRouter>
  );
  const caps = held === undefined ? null : ({ whoami: null, can: (c: string) => held.includes(c), refresh: () => undefined } as Capabilities);
  const view = render(caps === null ? inner : <CapabilitiesContext.Provider value={caps}>{inner}</CapabilitiesContext.Provider>);
  await screen.findByText('R-1');
  return view;
}
const rowOf = (number: string) => screen.getByText(number).closest('tr') as HTMLTableRowElement;
const undo = () => screen.getByRole('button', { name: 'Rückgängig' });

afterEach(cleanup);

describe('the fees beside the title of a run', () => {
  const total = () => document.querySelector('.dunning-fees')?.textContent;

  it('adds the reminders\' fees, follows a changed fee and a left-out reminder', async () => {
    const e = engine();
    await show(e);
    await waitFor(() => expect(total()).toBe('Gebühren CHF 20.00'));
    await userEvent.click(screen.getByRole('button', { name: 'Gebühr, R-2' }));
    await userEvent.type(screen.getByRole('textbox', { name: 'Andere' }), '5.55{Enter}');
    await waitFor(() => expect(total()).toBe('Gebühren CHF 15.55'));
    e.answers.get_dunning_run = () => ok({ ...e.run, items: e.run.items.slice(1) });
    await userEvent.click(screen.getByRole('button', { name: 'Gebühr, R-1' }));
    await userEvent.click(screen.getByRole('radio', { name: 'Keine Gebühr' }));
    await waitFor(() => expect(total()).toBe('Gebühren CHF 5.55'));
  });

  it('never adds two currencies together', async () => {
    const e = engine();
    e.run.items = [item(1), item(2, { currency: 'EUR', feeMinor: 250 }), item(3, { feeMinor: 2000 })];
    await show(e);
    await waitFor(() => expect(total()).toBe('Gebühren CHF 30.00 · EUR 2.50'));
  });

  it('on an issued run it is what the letters ask for', async () => {
    const e = engine('issued');
    e.run.items = [item(1, { demandedFeeMinor: 1000 }), item(2, { demandedFeeMinor: 0 })];
    await show(e);
    await waitFor(() => expect(total()).toBe('Gebühren CHF 10.00'));
  });
});

describe('the fee of one reminder', () => {
  it('«Keine Gebühr» sends 0 for that invoice once, the table shows the engine\'s figure, and the way back sends the fee it had', async () => {
    const e = engine();
    const { container } = await show(e);
    await userEvent.click(screen.getByRole('button', { name: 'Gebühr, R-1' }));
    expect(screen.getByRole('radio', { name: /Üblich/ })).toBeChecked();
    expect(await axe(container.ownerDocument.body)).toHaveNoViolations();
    await userEvent.click(screen.getByRole('radio', { name: 'Keine Gebühr' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Gebühr, R-1' })).toHaveTextContent('0.00'));
    expect(screen.getByText('Ohne Gebühr')).toBeInTheDocument();
    const sent = e.sent('dunning_run_edit');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ workspaceId: 'ws', runId: 'run_1', documentId: 'doc_1', feeMinor: 0 });
    expect(sent[0]?.level).toBeUndefined();
    expect(typeof sent[0]?.idempotencyKey).toBe('string');
    await userEvent.click(undo());
    await waitFor(() => expect(e.sent('dunning_run_edit')).toHaveLength(2));
    expect(e.sent('dunning_run_edit')[1]).toMatchObject({ documentId: 'doc_1', feeMinor: 1000 });
    expect(e.sent('dunning_run_edit')[1]?.idempotencyKey).not.toBe(sent[0]?.idempotencyKey);
  });

  it('another amount is typed and sent in Rappen; a fee above the level is refused in words and nothing changes', async () => {
    const e = engine();
    await show(e);
    await userEvent.click(screen.getByRole('button', { name: 'Gebühr, R-2' }));
    await userEvent.type(screen.getByRole('textbox', { name: 'Andere' }), '5.50{Enter}');
    await waitFor(() => expect(e.sent('dunning_run_edit')).toHaveLength(1));
    expect(e.sent('dunning_run_edit')[0]).toMatchObject({ documentId: 'doc_2', feeMinor: 550 });

    e.answers.dunning_run_edit = () => no('fee_above_level');
    await userEvent.click(await screen.findByRole('button', { name: 'Gebühr, R-1' }));
    await userEvent.type(screen.getByRole('textbox', { name: 'Andere' }), '99{Enter}');
    expect(await screen.findByText('Höchstens CHF 10.00 (Einstellung)')).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Andere' })).toHaveAttribute('aria-invalid', 'true');
    expect(within(rowOf('R-1')).getByRole('button', { name: 'Gebühr, R-1' })).toHaveTextContent("10.00");
  });
});

describe('the table of the run', () => {
  it('names the picked columns in their order, and a level that books no fee shows 0.00 as plain figures', async () => {
    const e = engine();
    e.answers.get_dunning_config = () => ok({ levels: LEVELS.map((l) => (l.level === 1 ? { ...l, feeMinor: 0, bookFee: false, feeIncomeAccountId: null } : l)), configured: true, interestFloorBp: 500 });
    e.run.items = [item(1, { feeMinor: 0 }), item(2, { level: 2, feeMinor: 2000 })];
    await show(e);
    const table = rowOf('R-1').closest('table') as HTMLTableElement;
    // The empty «Zins» is folded; the «+» after the last head brings it back.
    expect(within(table).getAllByRole('columnheader').map((h) => (h.textContent ?? '').replace(/:.*$/, ''))).toEqual(['KundeKunde', 'RechnungRechnung', 'Fällig amFällig am', 'TageTage', 'StufeStufe', 'GebührCHFGebühr', 'OffenCHFOffen', '', 'HinzufügenSpalte einblenden']);
    expect(within(rowOf('R-1')).getByText('0.00')).toBeInTheDocument();
    expect(within(rowOf('R-1')).queryByRole('button', { name: 'Gebühr, R-1' })).not.toBeInTheDocument();
    expect(within(rowOf('R-1')).getByText('Stufe 1')).toBeInTheDocument();
    expect(within(rowOf('R-2')).getByRole('button', { name: 'Gebühr, R-2' })).toHaveTextContent('20.00');
    await userEvent.click(screen.getByRole('button', { name: 'Mehr zu R-1' }));
    expect(screen.getAllByRole('menuitem').map((m) => m.textContent)).toEqual(['Text im Brief', 'Auslassen', 'Rechnung öffnen']);
  });
});

describe('the funnel on «Stufe»', () => {
  it('narrows the rows, «Ausstellen» says the hidden ones and issues the whole run, and the count goes with the filter', async () => {
    window.localStorage.clear();
    const e = engine();
    e.run.items = [item(1), item(2, { level: 2 })];
    await show(e);
    expect(screen.getByRole('button', { name: 'Ausstellen' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /Filter Stufe/ }));
    await userEvent.click(screen.getByRole('checkbox', { name: /Stufe 2/ }));
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByText('R-1')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Ausstellen, 1 ausgeblendete inklusive' }));
    await waitFor(() => expect(e.sent('issue_dunning_run')).toHaveLength(1));
    expect(e.sent('issue_dunning_run')[0]).toMatchObject({ runId: 'run_1' });
    expect(e.sent('issue_dunning_run')[0]).not.toHaveProperty('documentIds');
    await userEvent.click(screen.getByRole('button', { name: 'Filter Stufe löschen' }));
    expect(screen.getByRole('button', { name: 'Ausstellen' })).toBeInTheDocument();
    expect(screen.getByText('R-1')).toBeInTheDocument();
  });
});

describe('the count of hidden reminders on the later acts', () => {
  const onlyLevel2 = async () => {
    await userEvent.click(screen.getByRole('button', { name: /Filter Stufe/ }));
    await userEvent.click(screen.getByRole('checkbox', { name: /Stufe 2/ }));
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByText('R-1')).not.toBeInTheDocument();
  };

  it('«Versenden» counts the hidden letters that will leave: not sent, not taken back, not held, not on the wire', async () => {
    window.localStorage.clear();
    const e = engine('issued');
    e.run.items = [item(1), item(2, { level: 2 }), item(3, { sentAt: '2026-07-16T08:00:00.000Z' }), item(4), item(5, { changeSinceIssue: 'paid' }), item(6, { sendError: 'dispatching' })];
    e.run.debtors = [group(1), group(2), group(3, { sent: true }), group(4, { takenBackOn: '2026-07-17' }), group(5, { changedSinceIssue: true, changeReason: 'paid' }), group(6)];
    await show(e);
    await onlyLevel2();
    expect(screen.getByRole('button', { name: 'Versenden, 1 ausgeblendete inklusive' })).toBeInTheDocument();
  });

  it('«Versenden» says nothing when every hidden letter has left', async () => {
    window.localStorage.clear();
    const e = engine('issued');
    e.run.items = [item(1, { sentAt: '2026-07-16T08:00:00.000Z' }), item(2, { level: 2 })];
    e.run.debtors = [group(1, { sent: true }), group(2)];
    await show(e);
    await onlyLevel2();
    expect(screen.getByRole('button', { name: 'Versenden' })).toBeInTheDocument();
  });

  it('«Gebühr nachbuchen» counts the hidden rows whose fee it books', async () => {
    window.localStorage.clear();
    const e = engine('sent');
    Object.assign(e.run, { feeSkippedReason: 'period_locked' });
    e.run.items = [item(1), item(2, { level: 2 }), item(3, { feeMinor: 0 }), item(4, { feeBooked: true }), item(5)];
    e.run.debtors = [group(1), group(2), group(3), group(4), group(5, { takenBackOn: '2026-07-17' })];
    await show(e);
    await onlyLevel2();
    expect(screen.getByRole('button', { name: 'Gebühr nachbuchen, 1 ausgeblendete inklusive' })).toBeInTheDocument();
  });
});

describe('the text of its own in a letter', () => {
  it('is typed behind the three dots, stored for the customer on leaving, and the column «Text» shows only then', async () => {
    const e = engine();
    await show(e);
    expect(screen.queryByRole('columnheader', { name: 'Text' })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Mehr zu R-1' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Text im Brief' }));
    await userEvent.type(await screen.findByRole('textbox', { name: 'Text im Brief' }), 'Wie am Telefon besprochen.');
    await userEvent.tab();
    await waitFor(() => expect(e.sent('dunning_run_edit')).toHaveLength(1));
    expect(e.sent('dunning_run_edit')[0]).toMatchObject({ runId: 'run_1', debtorId: 'c_1', letterText: 'Wie am Telefon besprochen.' });
    expect(e.sent('dunning_run_edit')[0]?.documentId).toBeUndefined();
    expect(await screen.findByRole('columnheader', { name: 'Text' })).toBeInTheDocument();
    expect(within(rowOf('R-1')).getByRole('button', { name: 'Text im Brief, Muster Holzbau AG' })).toHaveTextContent('eigener');
    await userEvent.click(undo());
    await waitFor(() => expect(e.sent('dunning_run_edit')).toHaveLength(2));
    expect(e.sent('dunning_run_edit')[1]).toMatchObject({ debtorId: 'c_1', letterText: '' });
  });

  it('Escape stores nothing', async () => {
    const e = engine();
    await show(e);
    await userEvent.click(screen.getByRole('button', { name: 'Mehr zu R-1' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Text im Brief' }));
    await userEvent.type(await screen.findByRole('textbox', { name: 'Text im Brief' }), 'Nicht so gemeint{Escape}');
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Text im Brief' })).not.toBeInTheDocument());
    expect(e.sent('dunning_run_edit')).toHaveLength(0);
  });
});

describe('on the phone', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('each reminder is stacked: the fee to change, the days, the level, what is open and the three dots are all there', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('max-width: 767px'), media: query, addEventListener: () => undefined, removeEventListener: () => undefined }));
    const e = engine();
    e.run.debtors = [group(1, { letterText: 'Wie besprochen.' }), group(2)];
    e.run.takenOut = [{ documentId: 'doc_2', number: 'R-2', debtorId: 'c_2', debtorName: 'Beispiel Gastro GmbH', level: 1 }];
    e.run.items = [item(1)];
    await show(e);
    const row = (number: string) => within(screen.getByText(number).closest('li') as HTMLElement);
    expect(row('R-1').getByText('Muster Holzbau AG')).toBeInTheDocument();
    expect(row('R-1').getByText('Stufe 1')).toBeInTheDocument();
    expect(row('R-1').getByText('Tage:').parentElement).toHaveTextContent('Tage:45');
    expect(row('R-1').getByText('Gebühr CHF:')).toBeInTheDocument();
    expect(row('R-1').getByRole('button', { name: 'Gebühr, R-1' }).textContent).toBe('10.00');
    expect(row('R-1').getByRole('button', { name: 'Text im Brief, Muster Holzbau AG' })).toHaveTextContent('eigener');
    expect(row('R-1').getByText("CHF 1'081.00")).toBeInTheDocument();
    expect(row('R-1').getByRole('button', { name: 'Mehr zu R-1' })).toBeInTheDocument();
    // Taken out before its figures were kept: the name, the number and the word, never a zero.
    expect(row('R-2').getByText('ausgelassen')).toBeInTheDocument();
    expect(row('R-2').queryByText(/0\.00|Tage:|Gebühr/)).not.toBeInTheDocument();
  });
});

describe('leaving a reminder out', () => {
  it('the line keeps its place in the run', async () => {
    const e = engine();
    await show(e);
    const order = () => screen.getAllByText(/^R-\d$/).map((n) => n.textContent);
    expect(order()).toEqual(['R-1', 'R-2']);
    await userEvent.click(screen.getByRole('button', { name: 'Mehr zu R-1' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Auslassen' }));
    await waitFor(() => expect(within(rowOf('R-1')).getByText('ausgelassen')).toBeInTheDocument());
    expect(order()).toEqual(['R-1', 'R-2']);
  });

  it('«Auslassen» takes the invoice out, its line stays as «ausgelassen», and «Wieder mahnen» puts it back', async () => {
    const e = engine();
    await show(e);
    await userEvent.click(screen.getByRole('button', { name: 'Mehr zu R-2' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Auslassen' }));
    await waitFor(() => expect(within(rowOf('R-2')).getByText('ausgelassen')).toBeInTheDocument());
    // Its line keeps what it said: how late and how much, never a fee.
    expect(rowOf('R-2')).toHaveTextContent("1'081.00");
    expect(within(rowOf('R-2')).getByText('45')).toBeInTheDocument();
    expect(screen.getByText('Ausgelassen')).toBeInTheDocument();
    expect(e.sent('dunning_run_exclude')).toHaveLength(1);
    expect(e.sent('dunning_run_exclude')[0]).toMatchObject({ workspaceId: 'ws', runId: 'run_1', documentId: 'doc_2' });
    expect(e.sent('dunning_run_exclude')[0]?.putBack).toBeUndefined();
    expect(within(rowOf('R-2')).queryByRole('button', { name: 'Gebühr, R-2' })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Mehr zu R-2' }));
    expect(screen.queryByRole('menuitem', { name: 'Auslassen' })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('menuitem', { name: 'Wieder mahnen' }));
    await waitFor(() => expect(e.sent('dunning_run_exclude')).toHaveLength(2));
    expect(e.sent('dunning_run_exclude')[1]).toMatchObject({ documentId: 'doc_2', putBack: true });
    await waitFor(() => expect(within(rowOf('R-2')).queryByText('ausgelassen')).not.toBeInTheDocument());
  });

  it('a refusal to put back is said beside the row', async () => {
    const e = engine();
    e.run.items = [item(1)];
    e.run.takenOut = [{ documentId: 'doc_2', number: 'R-2', debtorId: 'c_2', debtorName: 'Beispiel Gastro GmbH', level: 1 }];
    e.answers.dunning_run_exclude = () => no('not_to_be_reminded_any_more', { why: 'paid' });
    await show(e);
    await userEvent.click(screen.getByRole('button', { name: 'Mehr zu R-2' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Wieder mahnen' }));
    expect(await screen.findByText('Die Rechnung ist inzwischen bezahlt, verlängert oder gemahnt.')).toBeInTheDocument();
    expect(within(rowOf('R-2')).getByText('ausgelassen')).toBeInTheDocument();
  });
});

describe('where nothing is changed', () => {
  it('an issued run shows its figures as text and has no row menu', async () => {
    const e = engine('issued');
    e.run.items = [item(1, { demandedFeeMinor: 1000, feeBooked: true })];
    await show(e);
    expect(screen.queryByRole('button', { name: 'Gebühr, R-1' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Mehr zu R-1' })).not.toBeInTheDocument();
  });

  it('a person who may not run reminders sees the values and no act', async () => {
    const e = engine();
    e.run.debtors = [group(1, { letterText: 'Wie besprochen.' }), group(2)];
    await show(e, [CAP.readBooks]);
    expect(screen.queryByRole('button', { name: 'Gebühr, R-1' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Mehr zu R-1' })).not.toBeInTheDocument();
    expect(within(rowOf('R-1')).getByText('eigener')).toBeInTheDocument();
    expect(e.sent('dunning_run_edit')).toHaveLength(0);
  });
});
