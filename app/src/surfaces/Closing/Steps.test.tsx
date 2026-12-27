/**
 * What opens below a step of a month: every act with the right it needs, the lock that stops it, the verb and the key it
 * sends, and what happens when an answer never came. Every company, amount and booking is invented.
 */
import type { ComponentType, ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { axe } from 'jest-axe';

import { WorkspaceProvider } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { CAP, CapabilitiesContext } from '../../lib/capabilities';
import { TillClient, type RestResponse } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { PrefsProvider, PrefsStore } from '../../lib/prefs';
import { installMemoryStorage } from '../../lib/test-support';
import type { ClosingActs, StepProps } from './acts';
import listAccountsFixture from '../Accounts/list-accounts.fixture.json';
import { checklist, item, month, ok, PERSON, refuse, step } from './fixtures';
import { parsePeriodView, type PeriodView, type StepView } from './model';
import { ReceiptsStep } from './ReceiptsStep';
import { AccrualsStep, BankStep, EntriesStep, OpenItemsStep, Reopen, ReviewStep } from './Steps';

installMemoryStorage();

type Input = Record<string, unknown>;
type Handler = RestResponse | ((input: Input) => RestResponse);
const LOST: RestResponse = { status: 0, body: { ok: false, error: 'transport_error' } };

function show(Body: ComponentType<StepProps>, one: Input, handlers: Record<string, Handler> = {}, opts: { without?: string; locked?: string; items?: Input[]; run?: Input; columns?: Record<string, { on: string[]; off: string[] }> } = {}) {
  const view = parsePeriodView(month('2026-11', { steps: [one], checklist: checklist('2026-11', opts.items ?? []), ...(opts.run === undefined ? {} : { run: opts.run }) })) as PeriodView;
  const sent: { action: string; input: Input }[] = [];
  const acted: unknown[][] = [];
  const client = new TillClient(async (action, input) => {
    sent.push({ action, input: input as Input });
    const h = handlers[action] ?? refuse('unknown_action');
    return typeof h === 'function' ? h(input as Input) : h;
  });
  const acts: ClosingActs = {
    working: false,
    refusal: null,
    write: async () => null,
    complete: (...a) => void acted.push(['complete', ...a]),
    skip: (...a) => void acted.push(['skip', ...a]),
    reopen: (...a) => void acted.push(['reopen', ...a]),
    run: (...a) => void acted.push(['run', ...a]),
    changed: (...a) => void acted.push(['changed', ...a]),
  };
  const prefs = new PrefsStore(null, null, { useCache: false });
  if (opts.columns !== undefined) prefs.seed('tables.columns', opts.columns);
  const Stored = ({ children }: { children: ReactNode }) => (opts.columns === undefined ? children : <WorkspaceProvider initialId="ws_a"><PrefsProvider store={prefs}>{children}</PrefsProvider></WorkspaceProvider>);
  const utils = render(
    <MemoryRouter>
      <TillClientProvider client={client}>
        <I18nProvider initialLocale="en">
          <CapabilitiesContext.Provider value={{ whoami: null, can: (c) => c !== opts.without, refresh: () => undefined }}>
            <Stored><Body workspaceId="ws_a" view={view} step={view.steps[0] as StepView} locked={opts.locked ?? null} here="/abschluss?period=2026-11" acts={acts} dock={null} /></Stored>
          </CapabilitiesContext.Provider>
        </I18nProvider>
      </TillClientProvider>
    </MemoryRouter>,
  );
  const writes = () => sent.filter((s) => /^(book_|ignore_|approve_)/.test(s.action));
  return { ...utils, sent, writes, acted, user: userEvent.setup() };
}

describe('the step Belege', () => {
  const RECEIPT_MISSING = /receipt/i;
  const RECEIPTS = step('receipts', 'open', 'missing', { count: 1, total: 4 });
  const file = () => new File(['x'], 'beleg.pdf', { type: 'application/pdf' });
  const lines = (over: Record<string, Handler> = {}): Record<string, Handler> => ({ list_bank_inbox: inbox(line('bt_7', 'Musterladen AG', { state: 'booked', needsReceipt: true })), files_upload: ok({ file: { id: 'f_1' } }), files_link: ok({}), ...over });

  it('lists the booked lines without a receipt, attaches a file right in the row, and says so', async () => {
    const { sent, acted, user } = show(ReceiptsStep, RECEIPTS, lines());
    await user.click(await screen.findByRole('button', { name: RECEIPT_MISSING }));
    await user.upload(screen.getByTestId('receipt-file'), file());
    await waitFor(() => expect(acted).toEqual([['changed', 'Receipt attached: Musterladen AG']]));
    expect(sent[0]).toEqual({ action: 'list_bank_inbox', input: { workspaceId: 'ws_a', facet: 'no_receipt', from: '2026-11-01', to: '2026-11-30', limit: 25 } });
    expect(sent.find((s) => s.action === 'files_link')?.input).toMatchObject({ fileId: 'f_1', entityKind: 'bank_txn', entityId: 'bt_7' });
    expect(screen.getByRole('link', { name: 'Open in Bank' })).toHaveAttribute('href', '/bank?tab=booked&facet=noreceipt&from=2026-11-01&to=2026-11-30');
  });

  it('a file another booking holds is not attached a second time from here', async () => {
    const { acted, user } = show(ReceiptsStep, RECEIPTS, lines({ files_link: refuse('receipt_already_booked', { override: 'bookAgain' }) }));
    await user.click(await screen.findByRole('button', { name: RECEIPT_MISSING }));
    await user.upload(screen.getByTestId('receipt-file'), file());
    expect(await screen.findByRole('alert')).toHaveTextContent('Musterladen AG: this receipt already belongs to another booking.');
    expect(acted).toEqual([]);
  });

  it('PADLOCK: without the right to files nothing is attached', async () => {
    show(ReceiptsStep, RECEIPTS, lines(), { without: CAP.manageFiles });
    await screen.findByRole('img', { name: /right/ });
    expect(screen.queryByRole('button', { name: RECEIPT_MISSING })).toBeNull();
  });
});

// --- Bankzeilen ----------------------------------------------------------------------------------

const line = (id: string, name: string, over: Input = {}) => ({
  attention: 'sure', receiptCount: 0, needsReceipt: false, bankTxnId: id, bankAccountId: 'ba_1', statementId: 'st_1', state: 'open', bookingDate: '2026-11-20', valueDate: '2026-11-20', currency: 'CHF', creditDebit: 'CRDT', reversal: false,
  amountMinor: 42_42, counterparty: { name, iban: null }, remittance: { text: 'Zahlung R-2026-0099', referenceKind: 'NON', referenceValue: null, endToEndId: null }, entryRef: null, creditId: null, decision: null,
  proposal: { target: { kind: 'open_item', documentId: 'doc_99' }, certainty: 'sure', reasonCode: 'qr_reference_exact', reasonParams: { documentId: 'doc_99', number: 'R-2026-0099', openMinor: 42_42 }, vatCode: null }, ...over,
});
const inbox = (...lines: Input[]) => ok({ lines, nextCursor: null, total: lines.length, summary: [] });
const BANK = step('bank', 'open', 'lines_open', { count: 1, detail: { accounts: [] } });
const bank = (over: Record<string, Handler> = {}): Record<string, Handler> => ({
  list_bank_inbox: inbox(line('bt_1', 'Musterladen AG')),
  list_open_items: ok({ items: [{ kind: 'document', documentId: 'doc_99', number: 'R-2026-0099', customerName: 'Musterladen AG', openMinor: 42_42, currency: 'CHF' }] }),
  book_bank_line: ok({ state: 'booked', entryId: 'je_1', remainder: null }),
  ...over,
});

describe('the step Unfertige Buchungen', () => {
  it('names the expense claims nobody approved yet and leads to them; without one it says nothing', async () => {
    const { container } = show(EntriesStep, step('entries', 'done', 'claims_open', { count: 2, detail: { drafts: 0, missingTaxCodes: 0, openClaims: 2 } }), {});
    expect(await screen.findByText(/^Open expense claims up to/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Open expenses/ }).getAttribute('href')).toMatch(/^\/hr\?tab=claims/);
    expect(await axe(container)).toHaveNoViolations();
  });
});

describe('the step Bankzeilen', () => {
  it('books the proposed line once with its verb, says so, and is a list that sorts and filters', async () => {
    const { user, writes, acted, container } = show(BankStep, BANK, bank());
    await user.click(await screen.findByRole('button', { name: /^Book(?!ing)/ }));
    await waitFor(() => expect(acted).toEqual([['changed', 'Booked: Musterladen AG']]));
    expect(writes()).toEqual([{ action: 'book_bank_line', input: { workspaceId: 'ws_a', bankTxnId: 'bt_1', target: expect.objectContaining({ kind: 'open_item', documentId: 'doc_99' }), idempotencyKey: expect.any(String) } }]);
    expect(screen.getByRole('columnheader', { name: /Counterparty/ })).toBeInTheDocument();
    expect(await axe(container)).toHaveNoViolations();
  });

  it.each([
    ['without the right to post', { without: CAP.post }, /./],
    ['in a locked month', { locked: 'November 2026: soft' }, /November 2026: soft/],
  ])('PADLOCK: %s the line cannot be booked, says why, and sends nothing', async (_n, opts, why) => {
    const { user, writes } = show(BankStep, BANK, bank(), opts);
    const book = await screen.findByRole('button', { name: /^Book(?!ing)/ });
    expect(book).toHaveAttribute('aria-disabled', 'true');
    await user.click(book);
    expect(writes()).toEqual([]);
    expect(book).toHaveAccessibleDescription(why);
  });

  it('an answer that never came keeps the key, so the second click cannot book twice', async () => {
    const { user, writes } = show(BankStep, BANK, bank({ book_bank_line: LOST }));
    await user.click(await screen.findByRole('button', { name: /^Book(?!ing)/ }));
    await screen.findByRole('alert');
    await user.click(screen.getByRole('button', { name: /^Book(?!ing)/ }));
    await waitFor(() => expect(writes()).toHaveLength(2));
    expect(writes()[1]?.input.idempotencyKey).toBe(writes()[0]?.input.idempotencyKey);
  });
});

describe('the step Bankzeilen without room for its columns', () => {
  it.each([[1280, false], [390, true]] as const)('at a window of %i px the suggestion stands under the counterparty, and a refusal is said once', async (_window, folded) => {
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: folded && query.includes('1199'), media: query, addEventListener: () => undefined, removeEventListener: () => undefined }));
    const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(folded ? 324 : 568);
    try {
      const { user } = show(BankStep, BANK, bank({ book_bank_line: LOST }));
      await screen.findByText('Musterladen AG');
      const cell = () => screen.getByText('Musterladen AG').closest('td, th') as HTMLElement;
      await waitFor(() => expect(cell().querySelector('[data-under="booking"]')).not.toBeNull());
      // The bank's own text stays away where the page is folded.
      expect(cell().querySelector('[data-under="text"]') === null).toBe(folded);
      await user.click(screen.getByRole('button', { name: /^Book(?!ing)/ }));
      await waitFor(() => expect(screen.getAllByRole('alert')).toHaveLength(1));
    } finally {
      width.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});

describe('the step Bankzeilen with columns taken off', () => {
  it.each([1200, 700])('in %i px what is booked and its refusal stay beside «Book», whatever was stored', async (room) => {
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(room);
    try {
      const { user, container } = show(BankStep, BANK, bank({ book_bank_line: LOST }), { columns: { 'closing-bank': { on: ['date', 'amount'], off: ['party', 'text', 'booking'] } } });
      await screen.findByText('Musterladen AG');
      expect(container.querySelector('tbody')).toHaveTextContent('R-2026-0099 Musterladen AG');
      expect(container.querySelector('tbody')).not.toHaveTextContent('Zahlung R-2026-0099');
      await user.click(screen.getByRole('button', { name: /^Book(?!ing)/ }));
      await waitFor(() => expect(screen.getAllByRole('alert')).toHaveLength(1));
    } finally {
      width.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});

// --- Kunden und Lieferanten ----------------------------------------------------------------------

const DIFFERS = step('debtors', 'open', 'differs', { itemIds: ['open_items_debtors'], detail: { openItemsMinor: 100_00, ledger1100Minor: 125_00, differenceMinor: -25_00 } });
const WARN = [item('open_items_debtors', { evidenceKind: 'validation', severity: 'warn' })];

describe('the step Kundenrechnungen', () => {
  it('shows the two figures and the difference it worked out from them, and acknowledges it under the person', async () => {
    const { user, acted } = show(OpenItemsStep, DIFFERS, {}, { items: WARN });
    expect(screen.getByText('Difference (open items minus account)').closest('.clo-fact')).toHaveTextContent('25.00');
    await user.click(screen.getByRole('button', { name: 'Acknowledge' }));
    expect(acted).toEqual([['complete', 'open_items_debtors', { kind: 'signoff' }]]);
  });

  it('PADLOCK: without the right to answer checklists nothing is acknowledged', async () => {
    const { user, acted } = show(OpenItemsStep, DIFFERS, {}, { items: WARN, without: CAP.manageChecklists });
    const button = screen.getByRole('button', { name: 'Acknowledge' });
    expect(button).toHaveAttribute('aria-disabled', 'true');
    await user.click(button);
    expect(acted).toEqual([]);
  });

  it('not offered in a locked month, nor in December under an open year-end: the year does not close over a difference', () => {
    const locked = show(OpenItemsStep, DIFFERS, {}, { items: WARN, locked: 'November 2026: soft' });
    expect(screen.queryByRole('button', { name: 'Acknowledge' })).toBeNull();
    locked.unmount();
    show(OpenItemsStep, DIFFERS, {}, { items: WARN, run: { runId: 'run_2026', templateId: 'year_close', status: 'open' } });
    expect(screen.queryByRole('button', { name: 'Acknowledge' })).toBeNull();
  });

  it('the supplier bills open on the last day of the month, not on today', () => {
    show(OpenItemsStep, step('creditors', 'open', 'differs', { detail: { openBillsMinor: 7500, ledger2000Minor: 5000, differenceMinor: 2500, onAccountMinor: 0 } }));
    expect(screen.getByRole('link', { name: 'Open the bills' })).toHaveAttribute('href', '/bills?openAsOf=2026-11-30');
  });

  it('drafts and tax codes are two named figures and the way to them', () => {
    show(EntriesStep, step('entries', 'open', 'drafts', { count: 2, detail: { drafts: 2, missingTaxCodes: 1 } }));
    expect(screen.getAllByRole('definition').map((d) => d.textContent)).toEqual(['2', '1']);
    expect(screen.getByRole('link', { name: 'Open in Journal' })).toHaveAttribute('href', '/journal?status=draft&to=2026-11-30');
  });
});

// --- «Nicht nötig» und zurück --------------------------------------------------------------------

describe('a step a person answers', () => {
  const EMPTY = { accrual_list: ok({ accruals: [], totalMinor: 0, baseCurrency: 'CHF' }), provision_list: ok({ provisions: [], openTotalMinor: 0 }), list_accounts: ok(listAccountsFixture) };
  it('«Not needed» answers the question of the step; without the right it is a padlock', async () => {
    const one = step('accruals', 'open', 'unanswered', { detail: { drafts: 0, booked: 0 } });
    const { user, acted, unmount } = show(AccrualsStep, one, EMPTY);
    await user.click(await screen.findByRole('button', { name: 'Not needed' }));
    expect(acted).toEqual([['complete', 'accruals_needed', { kind: 'choice', ref: 'no' }]]);
    unmount();
    const denied = show(AccrualsStep, one, EMPTY, { without: CAP.manageChecklists });
    const button = await screen.findByRole('button', { name: 'Not needed' });
    expect(button).toHaveAttribute('aria-disabled', 'true');
    await denied.user.click(button);
    expect(denied.acted).toEqual([]);
  });

  it('the accruals of a month are asked for from its first day to its last (D334)', async () => {
    const { sent } = show(AccrualsStep, step('accruals', 'open', 'drafts', { count: 1, detail: { drafts: 1, booked: 0 } }), EMPTY);
    await screen.findByRole('button', { name: 'New accrual' });
    for (const verb of ['accrual_list', 'provision_list']) expect(sent.find((c) => c.action === verb)?.input).toEqual({ workspaceId: 'ws_a', periodStart: '2026-11-01', periodEnd: '2026-11-30' });
  });

  it('taking an answer back needs the right too', async () => {
    const one = step('accruals', 'not_needed', 'answered_no', { by: PERSON, itemIds: ['accruals_needed'] });
    const items = [item('accruals_needed', { evidenceKind: 'choice', status: 'done', choice: { optionId: 'no', source: 'human' } })];
    const { user, acted } = show(Reopen as ComponentType<StepProps>, one, {}, { items, without: CAP.manageChecklists });
    await user.click(screen.getByRole('button', { name: 'Reopen' }));
    expect(acted).toEqual([]);
  });
});

// --- Prüfung -------------------------------------------------------------------------------------

const entry = (id: string, over: Input = {}) => ({ entryId: id, date: '2026-11-12', ref: `B-${id}`, description: `Beispiel ${id}`, source: 'manual', status: 'open', reviewer: null, lastEventAt: null, commentCount: 0, flagCount: 0, ...over });
const REVIEW = step('review', 'open', 'approved_of', { count: 0, total: 2 });
const review = (over: Record<string, Handler> = {}): Record<string, Handler> => ({
  review_status: ok({ period: '2026-11', periodStart: '2026-11-01', periodEnd: '2026-11-30', entries: [entry('e1'), entry('e2'), entry('e3', { status: 'flagged' })] }),
  list_journal: ok({ entries: [] }),
  approve_entry: ok({}),
  ...over,
});

describe('the list of accruals in a narrow place', () => {
  const booked = { accrual_list: ok({ accruals: [{ id: 'accr_1', kind: 'accrued_expense', periodEnd: '2026-11-30', amountMinor: 50_000, contraAccountNumber: '6500', contraAccountName: 'Verwaltungsaufwand', balanceAccountNumber: '2300', description: 'Strom', status: 'draft', fingerprint: 'f' }], totalMinor: 50_000, baseCurrency: 'CHF' }), provision_list: ok({ provisions: [], openTotalMinor: 0 }), list_accounts: ok(listAccountsFixture) };
  it.each([[880, false], [392, true]] as const)('at %i px the booking stands below the text: %s', async (room, below) => {
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(room);
    try {
      show(AccrualsStep, step('accruals', 'open', 'drafts', { count: 1, detail: { drafts: 1, booked: 0 } }), booked);
      await screen.findByText('Strom');
      const cell = () => screen.getByText('Strom').closest('td, th') as HTMLElement;
      await waitFor(() => expect(cell().querySelector('.clo-under') !== null).toBe(below));
      const text = cell();
      expect(text.closest('tr')).toHaveTextContent(/6500 Verwaltungsaufwand.*2300.*CHF 500\.00/);
      expect(/6500 Verwaltungsaufwand/.test(text.textContent ?? '')).toBe(below);
      expect(screen.queryByRole('columnheader', { name: /Entry|Booking/ }) === null).toBe(below);
    } finally {
      width.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});

describe('the step Prüfung', () => {
  it('approves one by one, each with its own key; a flagged booking has no act here', async () => {
    const { user, writes, acted } = show(ReviewStep, REVIEW, review());
    const table = await screen.findByRole('table');
    expect(within(table).getAllByRole('row')).toHaveLength(4);
    expect(within(table).getByRole('row', { name: /Beispiel e3/ })).toHaveTextContent('flagged');
    expect(within(within(table).getByRole('row', { name: /Beispiel e3/ })).queryByRole('button')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Approve all 2' }));
    await waitFor(() => expect(acted).toHaveLength(1));
    expect(writes().map((w) => w.input.entryId)).toEqual(['e1', 'e2']);
    expect(new Set(writes().map((w) => w.input.idempotencyKey)).size).toBe(2);
  });

  it('«Approve all» under a filter means the bookings on screen', async () => {
    const { user, writes } = show(ReviewStep, REVIEW, review({ review_status: ok({ period: '2026-11', periodStart: '2026-11-01', periodEnd: '2026-11-30', entries: [entry('e1'), entry('e2'), entry('e4', { description: 'Miete' }), entry('e5', { status: 'flagged' })] }) }));
    await screen.findByRole('button', { name: 'Approve all 3' });
    await user.click(screen.getByRole('button', { name: 'Filter Text' }));
    await user.type(within(await screen.findByRole('group', { name: 'Filter Text' })).getAllByRole('textbox')[0] as HTMLElement, 'Beispiel{Enter}');
    await user.click(await screen.findByRole('button', { name: 'Approve all 2' }));
    await waitFor(() => expect(writes().map((w) => w.input.entryId)).toEqual(['e1', 'e2']));
  });

  it('on a phone no filter is shown, so one set in a wider window hides no booking and «Approve all» means all', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('1199'), media: query, addEventListener: () => undefined, removeEventListener: () => undefined }));
    window.localStorage.setItem('till.head.closing-review', JSON.stringify({ filters: { text: 'e1' }, sort: null }));
    try {
      const { user, writes } = show(ReviewStep, REVIEW, review());
      expect(within(await screen.findByRole('table')).getAllByRole('row')).toHaveLength(4);
      await user.click(screen.getByRole('button', { name: 'Approve all 2' }));
      await waitFor(() => expect(writes().map((w) => w.input.entryId)).toEqual(['e1', 'e2']));
    } finally {
      window.localStorage.removeItem('till.head.closing-review');
      vi.unstubAllGlobals();
    }
  });

  it('a voucher number stands in its own column only where the text does not name it', async () => {
    const two = (b: Input) => review({ review_status: ok({ period: '2026-11', periodStart: '2026-11-01', periodEnd: '2026-11-30', entries: [entry('e1', { ref: 'R-7', description: 'Rechnung R-7' }), entry('e2', b)] }) });
    const first = show(ReviewStep, REVIEW, two({ ref: 'R-8', description: 'Rechnung R-8' }));
    await screen.findAllByText('Rechnung R-8');
    expect(screen.queryByRole('columnheader', { name: /Voucher|Document|Reference|Receipt/ })).toBeNull();
    first.unmount();
    show(ReviewStep, REVIEW, two({ ref: '45', description: 'Miete 2045' }));
    expect((await screen.findAllByText('45')).length).toBeGreaterThan(0);
  });

  it('PADLOCK: without the right to review nothing is approved, neither one nor all', async () => {
    const { user, writes } = show(ReviewStep, REVIEW, review(), { without: CAP.review });
    await user.click(await screen.findByRole('button', { name: 'Approve all 2' }));
    await user.click(within(screen.getByRole('row', { name: /Beispiel e1/ })).getByRole('button'));
    expect(writes()).toEqual([]);
  });

  it('a lost answer stops the row of approvals, and asking again carries the same key', async () => {
    const { user, writes } = show(ReviewStep, REVIEW, review({ approve_entry: LOST }));
    await user.click(await screen.findByRole('button', { name: 'Approve all 2' }));
    await screen.findByRole('alert');
    expect(writes()).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: 'Approve all 2' }));
    await waitFor(() => expect(writes()).toHaveLength(2));
    expect(writes()[1]?.input).toEqual(writes()[0]?.input);
  });
});
