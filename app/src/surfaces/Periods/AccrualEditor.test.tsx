/**
 * A38, the accrual and provision editor: the five states, the live lines, the reason picker, the
 * posting list and the permission padlock, against a recorded transport.
 *
 * The engine is never imported here (the browser bundle cannot load it); the transport answers the
 * verbs with the shapes `accrual_list` / `provision_list` / `accrual_create` really send (the field
 * names are the ones `src/core/accruals/accrual.ts` declares), and every write is asserted by the
 * input the component actually sent: integer Rappen, the account ID the picker chose, the period end.
 */
import { describe, it, expect } from 'vitest';
import { act, fireEvent, render, screen, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { axe } from 'jest-axe';

import { AccrualEditor } from './AccrualEditor';
import { dayMonth } from '../Closing/parts';
import { ACCRUAL_KINDS, ACCRUAL_KIND_RULES, bookingLineOf, parseAmountToMinor, previewAccrualLines, previewProvisionLines, type AccrualKind, type PreviewLine } from './accrual-model';
import { formatDate, formatMoney } from '../../i18n';
import { TillClient, type Transport, type RestResponse } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { I18nProvider } from '../../i18n';
import { watchReads } from '../../test-transport';
import listAccountsFixture from '../Accounts/list-accounts.fixture.json';

type Handler = RestResponse | ((input: Record<string, unknown>) => RestResponse | Promise<RestResponse>);
type Handlers = Record<string, Handler>;

/** The chart is the PINNED recording of `list_accounts` (never a literal), and ids resolve by number. */
const ACCOUNTS: RestResponse = { status: 200, body: { ...listAccountsFixture, ok: true as const } };
function idOf(number: string): string {
  const row = listAccountsFixture.accounts.find((a) => a.number === number);
  if (row === undefined) throw new Error(`the recorded chart has no account ${number}`);
  return row.id;
}

/**
 * Open a migrated shared <Select> combobox and click the option carrying `value`. The listbox is
 * portaled to <body>, so the option is read from `screen` by its data-value, not from the trigger.
 */
async function chooseOption(
  user: ReturnType<typeof userEvent.setup>,
  combo: HTMLElement,
  value: string,
): Promise<void> {
  await user.click(combo);
  const option = screen.getAllByRole('option').find((o) => o.getAttribute('data-value') === value);
  if (option === undefined) throw new Error(`no option with data-value ${value}`);
  await user.click(option);
}

/** The one list of the step: accruals and provisions together, each row with its acts behind one overflow. */
const LIST = { name: /Accruals and provisions as of/ };
/** A row's one act out of its overflow. */
async function rowAct(user: ReturnType<typeof userEvent.setup>, label: string, act: string): Promise<void> {
  await user.click(screen.getByRole('button', { name: `Actions for ${label}` }));
  await user.click(await screen.findByRole('menuitem', { name: act }));
}

const NO_ACCRUALS: RestResponse = { status: 200, body: { ok: true, accruals: [], totalMinor: 0, baseCurrency: 'CHF' } };
const NO_PROVISIONS: RestResponse = { status: 200, body: { ok: true, provisions: [], openTotalMinor: 0 } };

function accrualRow(over: Record<string, unknown> = {}) {
  return {
    id: 'accrual_1',
    kind: 'accrued_expense',
    periodEnd: '2026-06-30',
    reversalDate: '2026-07-01',
    amountMinor: 180000,
    contraAccountNumber: '6500',
    contraAccountName: 'Verwaltungs- und Bürokosten',
    balanceAccountNumber: '2300',
    description: 'Strom Juni',
    status: 'draft',
    entryId: null,
    reversalEntryId: null,
    stornoEntryId: null,
    ...over,
  };
}

function renderEditor(handlers: Handlers, opts: { canPost?: boolean; locked?: string; periodStart?: string } = {}) {
  const calls: { action: string; input: Record<string, unknown> }[] = [];
  const merged: Handlers = {
    list_accounts: ACCOUNTS,
    accrual_list: NO_ACCRUALS,
    provision_list: NO_PROVISIONS,
    ...handlers,
  };
  const base: Transport = async (action, input) => {
    calls.push({ action, input });
    const h = merged[action];
    if (h === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof h === 'function' ? h(input) : h;
  };
  const transport = watchReads(base);
  const client = new TillClient(transport);
  const utils = render(
    <TillClientProvider client={client}>
      <I18nProvider initialLocale="en">
        <MemoryRouter>
          <AccrualEditor workspaceId="ws_test" periodEnd="2026-06-30" {...opts} />
        </MemoryRouter>
      </I18nProvider>
    </TillClientProvider>,
  );
  return { ...utils, calls, transport };
}

describe('AccrualEditor, the model', () => {
  it('parses francs to integer Rappen exactly and refuses what is not money', () => {
    expect(parseAmountToMinor('1800')).toBe(180000);
    expect(parseAmountToMinor("1'800.50")).toBe(180050);
    expect(parseAmountToMinor('1 800,05')).toBe(180005);
    expect(parseAmountToMinor('0.1')).toBe(10);
    expect(parseAmountToMinor('0')).toBeNull();
    expect(parseAmountToMinor('-5')).toBeNull();
    expect(parseAmountToMinor('1.234')).toBeNull();
    expect(parseAmountToMinor('abc')).toBeNull();
  });

  it('previews the four kinds on their statutory accounts and mirrors them the day after', () => {
    const recorded = (number: string) => {
      const row = listAccountsFixture.accounts.find((a) => a.number === number);
      if (row === undefined) throw new Error(`the recorded chart has no account ${number}`);
      return row;
    };
    const contra = recorded('6500');
    const balance = recorded('2300');
    const { lines, reversalLines } = previewAccrualLines('accrued_expense', 180000, contra, balance, '2026-06-30');
    expect(lines.map((l) => [l.accountNumber, l.debitMinor, l.creditMinor, l.date])).toEqual([
      ['6500', 180000, 0, '2026-06-30'],
      ['2300', 0, 180000, '2026-06-30'],
    ]);
    expect(reversalLines.map((l) => [l.accountNumber, l.debitMinor, l.creditMinor, l.date])).toEqual([
      ['6500', 0, 180000, '2026-07-01'],
      ['2300', 180000, 0, '2026-07-01'],
    ]);
    const active = previewAccrualLines('prepaid_expense', 500, contra, recorded('1300'), '2026-12-31');
    expect(active.lines[0]?.accountNumber).toBe('1300');
    expect(active.lines[0]?.debitMinor).toBe(500);
    expect(active.reversalLines[0]?.date).toBe('2027-01-01');
  });
});

describe('AccrualEditor, five states', () => {
  it('LOADING: renders the skeleton while the accrual list is in flight', async () => {
    const { transport } = renderEditor({ accrual_list: () => new Promise<RestResponse>(() => {}) });
    await transport.started('accrual_list');
    const panel = screen.getByRole('region', { name: /Accruals and provisions as of/ });
    expect(within(panel).getByRole('status')).toHaveAttribute('aria-busy', 'true');
  });

  it('EMPTY: no line and no explainer, the two creates are the only way in (D152 rules 3 and 4)', async () => {
    const { container } = renderEditor({});
    expect(await screen.findAllByRole('button', { name: 'New accrual' })).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: 'New provision' })).toHaveLength(1);
    expect(screen.queryByRole('table')).toBeNull();
    expect(container.querySelectorAll('p')).toHaveLength(0);
    expect(screen.queryByRole('button', { name: /^Book/ })).toBeNull();
  });

  it('ERROR: shows the banner with a retry that asks the engine again', async () => {
    let failures = 0;
    const { calls } = renderEditor({
      accrual_list: () => {
        failures += 1;
        return failures === 1
          ? { status: 500, body: { ok: false, error: 'unexpected_error' } }
          : NO_ACCRUALS;
      },
    });
    const retry = await screen.findByRole('button', { name: 'Try again' });
    fireEvent.click(retry);
    expect(await screen.findByRole('button', { name: 'New accrual' })).toBeInTheDocument();
    expect(calls.filter((c) => c.action === 'accrual_list').length).toBe(2);
  });

  it('PERMISSION-DENIED: without `post` every act is off with its padlock and the reason names the right; nothing is sent', async () => {
    const { calls } = renderEditor({ accrual_list: { status: 200, body: { ok: true, accruals: [accrualRow()], totalMinor: 180000 } } }, { canPost: false });
    for (const name of ['New accrual', 'New provision', 'Book 1 draft']) {
      const act = await screen.findByRole('button', { name });
      expect(act).toHaveAttribute('aria-disabled', 'true');
      expect(act).toHaveAccessibleDescription(/needs the “Post entries” right/);
      expect(act.querySelector('svg')).not.toBeNull();
      fireEvent.click(act);
    }
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Actions for Strom Juni' }));
    expect(await screen.findByRole('menuitem', { name: 'Post' })).toHaveAttribute('aria-disabled', 'true');
    expect(calls.some((c) => /_(post|create)$/.test(c.action))).toBe(false);
  });

  it('LOCKED PERIOD: every act says which period is locked, and nothing is sent', async () => {
    const { calls } = renderEditor({ accrual_list: { status: 200, body: { ok: true, accruals: [accrualRow()], totalMinor: 180000 } } }, { canPost: true, locked: 'June 2026: soft' });
    for (const name of ['New accrual', 'New provision', 'Book 1 draft']) {
      const act = await screen.findByRole('button', { name });
      expect(act).toHaveAttribute('aria-disabled', 'true');
      expect(act).toHaveAccessibleDescription('June 2026: soft');
      fireEvent.click(act);
    }
    expect(calls.some((c) => /_(post|create)$/.test(c.action))).toBe(false);
  });

  it('LOCKED PERIOD: the acts behind a row and the two new drafts are off as well', async () => {
    const user = userEvent.setup();
    const { calls } = renderEditor(
      { accrual_list: { status: 200, body: { ok: true, accruals: [accrualRow(), accrualRow({ id: 'accrual_2', description: 'Miete Juni', status: 'posted', entryId: 'e1', reversalEntryId: 'e2' })], totalMinor: 360000 } } },
      { canPost: true, locked: 'June 2026: soft' },
    );
    await screen.findByRole('table', LIST);
    for (const [row, act] of [['Strom Juni', 'Post'], ['Miete Juni', 'Reverse']] as const) {
      await user.click(screen.getByRole('button', { name: `Actions for ${row}` }));
      const entry = await screen.findByRole('menuitem', { name: act });
      expect(entry).toHaveAttribute('aria-disabled', 'true');
      await user.click(entry);
      await user.keyboard('{Escape}');
    }
    await user.click(screen.getByRole('button', { name: 'New accrual' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(calls.filter((c) => /^(accrual|provision)_(create|post|reverse)/.test(c.action))).toEqual([]);
  });

  it('LOCKED PERIOD: a provision formed in it is released in the new year, and that release undone; its reversal stays off', async () => {
    const user = userEvent.setup();
    const formed = { id: 'prov_1', reason: 'garantie', periodEnd: '2026-06-30', amountMinor: 500000, provisionAccountNumber: '2330', expenseAccountNumber: '6500', expenseAccountName: 'Verwaltung', description: 'Garantiefälle', status: 'posted', entryId: 'entry_p', reversalEntryId: null, openBalanceMinor: 300000 };
    const { calls } = renderEditor(
      {
        provision_list: { status: 200, body: { ok: true, provisions: [formed], openTotalMinor: 300000, baseCurrency: 'CHF' } },
        provision_get: { status: 200, body: { ok: true, provision: formed, releases: [{ id: 'rel_1', date: '2026-07-01', amountMinor: 200000, targetAccountNumber: '6500', entryId: 'e9', reversedByEntryId: null }] } },
        provision_release: { status: 200, body: { ok: true, entryId: 'e10' } },
      },
      { canPost: true, locked: 'June 2026: soft' },
    );
    await screen.findByRole('table', LIST);
    await user.click(screen.getByRole('button', { name: 'Actions for Garantiefälle' }));
    expect(await screen.findByRole('menuitem', { name: 'Reverse' })).toHaveAttribute('aria-disabled', 'true');
    await user.keyboard('{Escape}');
    await rowAct(user, 'Garantiefälle', 'Releases');
    expect(await screen.findByRole('button', { name: 'Reverse release' })).toBeEnabled();
    await user.keyboard('{Escape}');
    await rowAct(user, 'Garantiefälle', 'Release');
    const dialog = await screen.findByRole('alertdialog');
    await user.type(within(dialog).getByLabelText(/Amount/), '1000');
    await user.click(within(dialog).getByRole('button', { name: 'Release' }));
    await waitFor(() => expect(calls.find((c) => c.action === 'provision_release')?.input).toMatchObject({ provisionId: 'prov_1', date: '2026-07-01', amountMinor: 100000 }));
  });

  it('without the right to post neither the release nor its undo is offered, whatever the lock says', async () => {
    const user = userEvent.setup();
    const formed = { id: 'prov_1', reason: 'garantie', periodEnd: '2026-06-30', amountMinor: 500000, provisionAccountNumber: '2330', expenseAccountNumber: '6500', expenseAccountName: 'Verwaltung', description: 'Garantiefälle', status: 'posted', entryId: 'entry_p', reversalEntryId: null, openBalanceMinor: 300000 };
    renderEditor(
      {
        provision_list: { status: 200, body: { ok: true, provisions: [formed], openTotalMinor: 300000, baseCurrency: 'CHF' } },
        provision_get: { status: 200, body: { ok: true, provision: formed, releases: [{ id: 'rel_1', date: '2026-07-01', amountMinor: 200000, targetAccountNumber: '6500', entryId: 'e9', reversedByEntryId: null }] } },
      },
      { canPost: false, locked: 'June 2026: soft' },
    );
    await screen.findByRole('table', LIST);
    await user.click(screen.getByRole('button', { name: 'Actions for Garantiefälle' }));
    expect(await screen.findByRole('menuitem', { name: 'Release' })).toHaveAttribute('aria-disabled', 'true');
    await user.keyboard('{Escape}');
    await rowAct(user, 'Garantiefälle', 'Releases');
    expect(await screen.findByRole('button', { name: 'Reverse release' })).toBeDisabled();
  });

  it('LOCKED PERIOD: a draft can still be discarded, accrual and provision alike; booking and changing it stay off (D334)', async () => {
    const user = userEvent.setup();
    const provision = { id: 'provision_1', reason: 'garantie', periodEnd: '2026-06-30', amountMinor: 30000, provisionAccountNumber: '2600', expenseAccountNumber: '6500', expenseAccountName: 'Verwaltungs- und Bürokosten', description: 'Garantiefälle', status: 'draft', entryId: null, openBalanceMinor: 0, fingerprint: 'p1' };
    const { calls } = renderEditor(
      {
        accrual_list: { status: 200, body: { ok: true, accruals: [accrualRow({ fingerprint: 'a1' })], totalMinor: 180000 } },
        provision_list: { status: 200, body: { ok: true, provisions: [provision], openTotalMinor: 0 } },
        accrual_discard: { status: 200, body: { ok: true, accrual: accrualRow({ status: 'discarded' }) } },
        provision_discard: { status: 200, body: { ok: true, provision: { ...provision, status: 'discarded' } } },
      },
      { canPost: true, locked: 'December 2025: sealed' },
    );
    await screen.findByRole('table', LIST);
    for (const row of ['Strom Juni', 'Garantiefälle']) {
      await user.click(screen.getByRole('button', { name: `Actions for ${row}` }));
      for (const name of ['Post', 'Edit']) expect(await screen.findByRole('menuitem', { name })).toHaveAttribute('aria-disabled', 'true');
      await user.click(screen.getByRole('menuitem', { name: 'Delete draft' }));
      await screen.findByText(new RegExp(row), { selector: '[data-testid="accrual-discarded"]' });
    }
    expect(calls.filter((c) => /^(accrual|provision)_(discard|create|post|update)$/.test(c.action)).map((c) => [c.action, c.input.accrualId ?? c.input.provisionId, c.input.seen])).toEqual([
      ['accrual_discard', 'accrual_1', 'a1'],
      ['provision_discard', 'provision_1', 'p1'],
    ]);
  });

  it('NO RIGHT TO POST: discarding is off with the other acts, locked or not', async () => {
    const user = userEvent.setup();
    renderEditor({ accrual_list: { status: 200, body: { ok: true, accruals: [accrualRow()], totalMinor: 180000 } } }, { canPost: false, locked: 'June 2026: soft' });
    await screen.findByRole('table', LIST);
    await user.click(screen.getByRole('button', { name: 'Actions for Strom Juni' }));
    expect(await screen.findByRole('menuitem', { name: 'Delete draft' })).toHaveAttribute('aria-disabled', 'true');
  });

  it('THE MONTH: the list asks for the whole month and says the day of each line once one is dated inside it (D334)', async () => {
    const user = userEvent.setup();
    const inside = accrualRow({ id: 'accrual_2', description: 'Miete Juni', periodEnd: '2026-06-15', reversalDate: '2026-06-16', fingerprint: 'a2' });
    const { calls } = renderEditor(
      {
        accrual_list: { status: 200, body: { ok: true, accruals: [accrualRow(), inside], totalMinor: 360000 } },
        accrual_discard: { status: 200, body: { ok: true, accrual: { ...inside, status: 'discarded' } } },
        accrual_create: { status: 200, body: { ok: true, accrual: inside } },
      },
      { canPost: true, periodStart: '2026-06-01' },
    );
    const table = await screen.findByRole('table', LIST);
    for (const verb of ['accrual_list', 'provision_list']) expect(calls.find((c) => c.action === verb)?.input).toEqual({ workspaceId: 'ws_test', periodStart: '2026-06-01', periodEnd: '2026-06-30' });
    expect(within(table).getByRole('columnheader', { name: /Date/ })).toBeTruthy();
    expect(within(table).getAllByRole('row').slice(1).map((r) => r.textContent)).toEqual([expect.stringContaining(dayMonth('2026-06-30')), expect.stringContaining(dayMonth('2026-06-15'))]);
    // Taken back, the draft is dated where it was, not at the month's end.
    await rowAct(user, 'Miete Juni', 'Delete draft');
    await user.click(await screen.findByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(calls.find((c) => c.action === 'accrual_create')?.input).toMatchObject({ periodEnd: '2026-06-15', description: 'Miete Juni' }));
  });

  it('ONE DAY: with every line dated at the period end no date column stands beside them', async () => {
    renderEditor({ accrual_list: { status: 200, body: { ok: true, accruals: [accrualRow()], totalMinor: 180000 } } }, { canPost: true, periodStart: '2026-06-01' });
    expect(within(await screen.findByRole('table', LIST)).queryByRole('columnheader', { name: /Date/ })).toBeNull();
  });

  it('AT-SCALE: twenty drafts render as twenty rows with one «Book 20»', async () => {
    const accruals = Array.from({ length: 20 }, (_, i) => accrualRow({ id: `accrual_${i}`, description: `Entwurf ${i}`, amountMinor: 1000 }));
    renderEditor({ accrual_list: { status: 200, body: { ok: true, accruals, totalMinor: 20000 } } });
    expect(within(await screen.findByRole('table', LIST)).getAllByRole('row')).toHaveLength(21); // twenty and the head
    expect(screen.getAllByRole('button', { name: 'Book 20 drafts' })).toHaveLength(1);
  });

  it('has no axe violations in the listed state', async () => {
    const { container } = renderEditor({
      accrual_list: { status: 200, body: { ok: true, accruals: [accrualRow()], totalMinor: 180000 } },
    });
    await screen.findByRole('table', LIST);
    expect(await axe(container)).toHaveNoViolations();
  });
});

describe('AccrualEditor, the drawer', () => {
  it('renders the lines as you type, then stores a DRAFT by itself with integer Rappen and the picked account', async () => {
    const user = userEvent.setup();
    let listed: RestResponse = NO_ACCRUALS;
    const { calls } = renderEditor({
      accrual_list: () => listed,
      accrual_create: (input) => {
        listed = { status: 200, body: { ok: true, accruals: [accrualRow({ amountMinor: input.amountMinor as number })], totalMinor: input.amountMinor as number } };
        return { status: 200, body: { ok: true, accrual: accrualRow(), lines: [], reversalLines: [] } };
      },
    });
    await screen.findByRole('button', { name: 'New accrual' });
    await user.click(screen.getByRole('button', { name: 'New accrual' }));
    const dialog = await screen.findByRole('dialog', { name: 'New accrual' });

    // The kind picker carries the four kinds, each explainer behind its (i) (D152 rule 4): the
    // sentence is the (i)'s real tooltip and the radio's description, never a visible line.
    const radios = within(dialog).getAllByRole('radio');
    expect(radios).toHaveLength(4);
    // Two of the four kinds are passive and say so (accrued expense, deferred income).
    const descriptionOf = (el: HTMLElement) => document.getElementById(el.getAttribute('aria-describedby') ?? '')?.textContent ?? '';
    expect(radios.filter((r) => descriptionOf(r).includes('credit 2300'))).toHaveLength(2);
    expect(within(dialog).getByRole('radio', { name: 'Accrued expense' })).toHaveAccessibleDescription(/You consumed, but the bill arrives in the next period \(credit 2300\)\./);
    const info = within(dialog).getByRole('button', { name: 'What does “Prepaid expense” mean?' });
    expect(info).toHaveAccessibleDescription('You paid, but the service belongs to the next period (debit 1300).');
    // At rest no explainer is on screen: the tooltip is closed and the radio's copy is hidden.
    for (const tip of within(dialog).getAllByRole('tooltip', { hidden: true })) expect(tip).not.toHaveClass('is-open');
    await user.hover(info);
    expect(within(dialog).getAllByRole('tooltip', { hidden: true }).filter((tip) => tip.classList.contains('is-open'))).toHaveLength(1);
    await user.unhover(info);
    // The (i) buttons, the hidden copies and the radios they describe pass axe inside the open drawer.
    expect(await axe(dialog)).toHaveNoViolations();

    await user.type(within(dialog).getByLabelText(/Amount/), "1'800.50");
    await waitFor(() => expect(within(dialog).getByLabelText(/^Account/)).not.toBeDisabled());
    await chooseOption(user, within(dialog).getByLabelText(/^Account/), idOf('6500'));
    await user.type(within(dialog).getByLabelText('Description'), 'Strom Juni');

    // The live booking, in ONE line (D152 rule 4): no table, the period-end booking and its reversal date.
    const preview = within(dialog).getByTestId('accrual-preview');
    expect(within(dialog).queryByRole('table')).toBeNull();
    expect(preview.textContent).toBe("Posts on 30.06.2026: 6500 Verwaltungs- und Bürokosten to 2300 Passive Rechnungsabgrenzung · CHF 1'800.50 · Reversal on 01.07.2026");

    // Nothing is stored before the booking is complete, and nobody is asked to save it.
    expect(calls.some((c) => c.action === 'accrual_create')).toBe(false);
    expect(within(dialog).queryByRole('button', { name: /save/i })).toBeNull();
    await user.tab();
    const create = await waitFor(() => {
      const c = calls.find((x) => x.action === 'accrual_create');
      expect(c).toBeDefined();
      return c as { action: string; input: Record<string, unknown> };
    });
    expect(create.input).toMatchObject({
      workspaceId: 'ws_test',
      kind: 'accrued_expense',
      periodEnd: '2026-06-30',
      amountMinor: 180050,
      contraAccount: idOf('6500'),
      description: 'Strom Juni',
    });
    expect(typeof create.input.idempotencyKey).toBe('string');
    // The draft lands in the list and waits to be booked; closing the drawer writes nothing more.
    expect(await within(dialog).findByText('Stored as a draft')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Close' }));
    expect(calls.filter((c) => /_(create|update)$/.test(c.action))).toHaveLength(1);
    expect(within(await screen.findByRole('table', LIST)).getByText('Strom Juni')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Book 1 draft' })).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: 'New accrual' })).toBeNull();
  });

  it('shows an invalid_account refusal next to the account field and keeps the values', async () => {
    const user = userEvent.setup();
    renderEditor({
      accrual_create: { status: 200, body: { ok: false, error: 'invalid_account', reason: 'kind_account_type_mismatch' } },
    });
    await screen.findByRole('button', { name: 'New accrual' });
    await user.click(screen.getAllByRole('button', { name: 'New accrual' })[0] as HTMLElement);
    const dialog = await screen.findByRole('dialog', { name: 'New accrual' });
    await user.type(within(dialog).getByLabelText(/Amount/), '100');
    await waitFor(() => expect(within(dialog).getByLabelText(/^Account/)).not.toBeDisabled());
    await chooseOption(user, within(dialog).getByLabelText(/^Account/), idOf('6500'));
    await user.type(within(dialog).getByLabelText('Description'), 'Test');
    await user.tab();
    const alert = await within(dialog).findByRole('alert');
    expect(alert).toHaveTextContent(/does not fit the chosen kind/);
    expect(within(dialog).getByLabelText(/^Account/)).toHaveAttribute('aria-invalid', 'true');
    expect(within(dialog).getByLabelText(/Amount/)).toHaveValue('100');
  });

  it('the provision drawer offers the eight Art. 960e reasons and stores a provision draft', async () => {
    const user = userEvent.setup();
    const { calls } = renderEditor({
      provision_create: { status: 200, body: { ok: true, provision: { id: 'prov_1' }, lines: [] } },
    });
    await screen.findByRole('button', { name: 'New accrual' });
    await user.click(screen.getByRole('button', { name: /New provision/ }));
    const dialog = await screen.findByRole('dialog', { name: 'New provision' });
    const reason = within(dialog).getByRole('combobox', { name: /Reason/ });
    await user.click(reason);
    expect(within(screen.getByRole('listbox', { name: /Reason/ })).getAllByRole('option')).toHaveLength(8);
    await user.click(screen.getByRole('option', { name: 'Litigation' }));
    // The reason's explainer sits behind its (i) and describes the picker; it is not a visible line.
    expect(within(dialog).getByRole('combobox', { name: /Reason/ })).toHaveAccessibleDescription('Pending proceedings expected to cost money.');
    expect(within(dialog).getByRole('button', { name: 'What does “Litigation” mean?' })).toHaveAccessibleDescription('Pending proceedings expected to cost money.');
    await user.type(within(dialog).getByLabelText(/Amount/), '5000');
    await waitFor(() => expect(within(dialog).getByLabelText(/Expense account/)).not.toBeDisabled());
    await chooseOption(user, within(dialog).getByLabelText(/Expense account/), idOf('6800'));
    await user.type(within(dialog).getByLabelText('Description'), 'Streitfall Lieferant');
    // A provision has no reversal, so its one line carries none.
    expect(within(dialog).getByTestId('accrual-preview')).toHaveTextContent(/^Posts on 30\.06\.2026: 6800 .+ to 2330 .+ · CHF 5'000\.00$/);
    await user.tab();
    await waitFor(() => expect(calls.some((c) => c.action === 'provision_create')).toBe(true));
    const create = calls.find((c) => c.action === 'provision_create') as { input: Record<string, unknown> };
    expect(create.input).toMatchObject({
      reason: 'prozess',
      periodEnd: '2026-06-30',
      amountMinor: 500000,
      provisionAccount: idOf('2330'),
      expenseAccount: idOf('6800'),
      description: 'Streitfall Lieferant',
    });
  });
});

/**
 * D152 rule 4 (cognitive-load pass B3): the drawer's "Entry at period end" table became ONE line. The
 * line must state EXACTLY what the table stated, so each case below rebuilds the old table's cells
 * from the very source the table rendered (`previewAccrualLines` over the recorded chart, the account
 * cell as "number name" or "Pick an account", money only where the side carries a figure, the date
 * through formatDate, the reversal table captioned "Reversal on {day after}") and derives the sentence
 * from those CELLS, independently of `bookingLineOf`. Then the rendered line has to match it.
 */
describe('AccrualEditor, the one-line booking (D152)', () => {
  const PERIOD_END = '2026-06-30';
  const recorded = (number: string) => {
    const row = listAccountsFixture.accounts.find((a) => a.number === number);
    if (row === undefined) throw new Error(`the recorded chart has no account ${number}`);
    return row;
  };
  /** The first contra the drawer's picker offers for a kind: the chart's first live account of the rule's type. */
  const firstContra = (kind: AccrualKind) =>
    [...listAccountsFixture.accounts]
      .filter((a) => a.type === ACCRUAL_KIND_RULES[kind].contraType && a.archived !== true)
      .sort((a, b) => (a.number < b.number ? -1 : 1))[0] as (typeof listAccountsFixture.accounts)[number];

  /** The old table's cells, exactly as `renderLines` printed them. */
  const cells = (lines: PreviewLine[]) =>
    lines.map((l) => ({
      account: l.accountNumber === '' ? 'Pick an account' : `${l.accountNumber} ${l.accountName}`,
      debit: l.debitMinor > 0 ? formatMoney(l.debitMinor, 'CHF') : '',
      credit: l.creditMinor > 0 ? formatMoney(l.creditMinor, 'CHF') : '',
      date: formatDate(l.date),
    }));

  /** The sentence the old table's cells say: the Soll row, the Haben row, the one figure, the reversal date. */
  function sentenceOfTable(kind: AccrualKind, amountMinor: number, contra: { number: string; name: string } | null): string {
    const balanceNumber = ACCRUAL_KIND_RULES[kind].balanceNumber;
    const { lines, reversalLines } = previewAccrualLines(kind, amountMinor, contra === null ? null : { ...recorded(contra.number), archived: false }, { ...recorded(balanceNumber), archived: false }, PERIOD_END);
    const table = cells(lines);
    const reversal = cells(reversalLines);
    // What the table showed: one date, two rows, the same figure once as Soll and once as Haben.
    expect(new Set(table.map((r) => r.date)).size).toBe(1);
    const sollRow = amountMinor > 0 ? table.find((r) => r.debit !== '') : table[0];
    const habenRow = amountMinor > 0 ? table.find((r) => r.credit !== '') : table[1];
    if (sollRow === undefined || habenRow === undefined) throw new Error('the table had no Soll or Haben row');
    expect(sollRow.debit).toBe(habenRow.credit);
    // The reversal table was the mirror, dated the day after: the line says it as "Reversal on {date}".
    expect(reversal.map((r) => [r.account, r.debit, r.credit])).toEqual(table.map((r) => [r.account, r.credit, r.debit]));
    const reversalDate = reversal[0]?.date as string;
    expect(reversal.every((r) => r.date === reversalDate)).toBe(true);
    const figure = sollRow.debit === '' ? '' : ` · ${sollRow.debit}`;
    return `Posts on ${table[0]?.date}: ${sollRow.account} to ${habenRow.account}${figure} · Reversal on ${reversalDate}`;
  }

  for (const kind of ACCRUAL_KINDS) {
    it(`${kind}: the line states exactly what the table stated, before and after the amount and the account`, async () => {
      const user = userEvent.setup();
      renderEditor({});
      await screen.findByRole('button', { name: 'New accrual' });
      await user.click(screen.getByRole('button', { name: 'New accrual' }));
      const dialog = await screen.findByRole('dialog', { name: 'New accrual' });
      await user.click(within(dialog).getAllByRole('radio')[ACCRUAL_KINDS.indexOf(kind)] as HTMLElement);
      // At rest: no amount, no contra, so there is no booking to state yet.
      expect(within(dialog).queryByTestId('accrual-preview')).toBeNull();
      // Filled: an amount with Rappen and the picker's first contra of the kind's type.
      await user.type(within(dialog).getByLabelText(/Amount/), "1'234.55");
      await waitFor(() => expect(within(dialog).getByLabelText(/^Account/)).not.toBeDisabled());
      const contra = firstContra(kind);
      await chooseOption(user, within(dialog).getByLabelText(/^Account/), contra.id);
      const expected = sentenceOfTable(kind, 123455, contra);
      const line = within(dialog).getByTestId('accrual-preview');
      expect(line.textContent).toBe(expected);
      // And the pure helper reads the same lines the same way (Soll, Haben, figure, reversal date).
      const { lines, reversalLines } = previewAccrualLines(kind, 123455, { ...contra, archived: false }, { ...recorded(ACCRUAL_KIND_RULES[kind].balanceNumber), archived: false }, PERIOD_END);
      const b = bookingLineOf(lines, reversalLines);
      expect(b?.amountMinor).toBe(123455);
      expect(b?.date).toBe(PERIOD_END);
      expect(b?.reversalDate).toBe('2026-07-01');
      expect(ACCRUAL_KIND_RULES[kind].balanceSide === 'debit' ? b?.debit.accountNumber : b?.credit.accountNumber).toBe(ACCRUAL_KIND_RULES[kind].balanceNumber);
    });
  }

  it('a provision states its formation booking (Soll expense, Haben provision) with no reversal', () => {
    const expense = { ...recorded('6800'), archived: false };
    const provision = { ...recorded('2330'), archived: false };
    const lines = previewProvisionLines(500000, provision, expense, PERIOD_END);
    const table = cells(lines);
    const b = bookingLineOf(lines, []);
    expect(b).not.toBeNull();
    expect(`${b?.debit.accountNumber} ${b?.debit.accountName}`).toBe(table.find((r) => r.debit !== '')?.account);
    expect(`${b?.credit.accountNumber} ${b?.credit.accountName}`).toBe(table.find((r) => r.credit !== '')?.account);
    expect(formatMoney(b?.amountMinor ?? 0, 'CHF')).toBe(table[0]?.debit);
    expect(b?.reversalDate).toBeNull();
  });
});

describe('AccrualEditor, the list posts', () => {
  it('one click books the draft once, says when it reverses, and the row then offers the reversal, not a second booking', async () => {
    const user = userEvent.setup();
    let listed: RestResponse = { status: 200, body: { ok: true, accruals: [accrualRow()], totalMinor: 180000 } };
    const { calls } = renderEditor({
      accrual_list: () => listed,
      accrual_post: () => {
        listed = { status: 200, body: { ok: true, accruals: [accrualRow({ status: 'posted', entryId: 'entry_a', reversalEntryId: 'entry_b' })], totalMinor: 180000 } };
        return { status: 200, body: { ok: true, accrualId: 'accrual_1', entryId: 'entry_a', reversalEntryId: 'entry_b', reversalDate: '2026-07-01', accrual: accrualRow({ status: 'posted' }) } };
      },
    });
    await user.click(await screen.findByRole('button', { name: 'Book 1 draft' }));

    const post = await waitFor(() => {
      const c = calls.find((x) => x.action === 'accrual_post');
      expect(c).toBeDefined();
      return c as { input: Record<string, unknown> };
    });
    expect(post.input).toMatchObject({ workspaceId: 'ws_test', accrualId: 'accrual_1' });
    const success = await screen.findByTestId('accrual-posted');
    expect(success).toHaveTextContent('Booked. Reverses on 01.07.2026.');
    expect(typeof post.input.idempotencyKey).toBe('string');
    expect(calls.filter((c) => c.action === 'accrual_post')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: /^Book \d/ })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Actions for Strom Juni' }));
    expect((await screen.findAllByRole('menuitem')).map((m) => m.textContent)).toEqual(['Reverse']);
  });

  it('a reversal asks first, then sends the owner verb once with a key', async () => {
    const user = userEvent.setup();
    const { calls } = renderEditor({
      accrual_list: { status: 200, body: { ok: true, accruals: [accrualRow({ status: 'posted', entryId: 'entry_a', reversalEntryId: 'entry_b' })], totalMinor: 180000 } },
      accrual_reverse: { status: 200, body: { ok: true, stornoEntryId: 's1', stornoReversalEntryId: 's2' } },
    });
    await screen.findByRole('table', LIST);
    await rowAct(user, 'Strom Juni', 'Reverse');
    const confirm = await screen.findByRole('alertdialog');
    expect(calls.some((c) => c.action === 'accrual_reverse')).toBe(false);
    await user.click(within(confirm).getByRole('button', { name: 'Reverse' }));
    expect(await screen.findByTestId('accrual-posted')).toHaveTextContent('Reversed.');
    const sent = calls.filter((c) => c.action === 'accrual_reverse');
    expect(sent).toHaveLength(1);
    expect(sent[0]?.input).toMatchObject({ workspaceId: 'ws_test', accrualId: 'accrual_1' });
    expect(typeof sent[0]?.input.idempotencyKey).toBe('string');
  });

  it('an already_posted refusal is a quiet badge on the row, and a locked period is a banner naming the date', async () => {
    const user = userEvent.setup();
    const drafts = [accrualRow({ id: 'a1', description: 'Eins' }), accrualRow({ id: 'a2', description: 'Zwei' })];
    renderEditor({
      accrual_list: { status: 200, body: { ok: true, accruals: drafts, totalMinor: 360000 } },
      accrual_post: (input) =>
        input.accrualId === 'a1'
          ? { status: 200, body: { ok: false, error: 'already_posted', entryId: 'entry_x' } }
          : { status: 200, body: { ok: false, error: 'period_locked', date: '2026-07-01', leg: 'reversal' } },
    });
    await screen.findByRole('table', LIST);
    await rowAct(user, 'Eins', 'Post');
    expect(await screen.findByText('already posted')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();

    await rowAct(user, 'Zwei', 'Post');
    const banner = await screen.findByRole('alert');
    expect(banner).toHaveTextContent(/is locked, so nothing was posted/);
    expect(banner).toHaveTextContent(/2026/);
  });

  it('«Book 3» posts one by one and reports the half-done state when one is refused', async () => {
    const user = userEvent.setup();
    const drafts = ['a1', 'a2', 'a3'].map((id) => accrualRow({ id, description: id, amountMinor: 1000 }));
    const { calls } = renderEditor({
      accrual_list: { status: 200, body: { ok: true, accruals: drafts, totalMinor: 3000 } },
      accrual_post: (input) =>
        input.accrualId === 'a2'
          ? { status: 200, body: { ok: false, error: 'period_locked', date: '2026-06-30' } }
          : { status: 200, body: { ok: true, accrualId: input.accrualId, entryId: 'e', reversalEntryId: 'r', reversalDate: '2026-07-01', accrual: accrualRow() } },
    });
    await screen.findByRole('table', LIST);
    await user.click(screen.getByRole('button', { name: 'Book 3 drafts' }));
    const summary = await screen.findByTestId('accrual-batch');
    expect(summary).toHaveTextContent('1 posted, 1 refused, 1 still waiting.');
    expect(summary).toHaveTextContent('period_locked');
    expect(calls.filter((c) => c.action === 'accrual_post')).toHaveLength(2);
  });

  it('«Book 3» counts an already_posted draft as done and goes on to the rest; the summary reads the truth', async () => {
    const user = userEvent.setup();
    const drafts = ['a1', 'a2', 'a3'].map((id) => accrualRow({ id, description: id, amountMinor: 1000 }));
    const { calls } = renderEditor({
      accrual_list: { status: 200, body: { ok: true, accruals: drafts, totalMinor: 3000 } },
      accrual_post: (input) =>
        input.accrualId === 'a2'
          ? { status: 200, body: { ok: false, error: 'already_posted', accrualId: 'a2', entryId: 'entry_x' } }
          : { status: 200, body: { ok: true, accrualId: input.accrualId, entryId: 'e', reversalEntryId: 'r', reversalDate: '2026-07-01', accrual: accrualRow() } },
    });
    await screen.findByRole('table', LIST);
    await user.click(screen.getByRole('button', { name: 'Book 3 drafts' }));
    const summary = await screen.findByTestId('accrual-batch');
    expect(summary).toHaveTextContent('2 posted, 0 refused, 0 still waiting.');
    expect(summary).toHaveTextContent('1 already posted.');
    expect(summary).not.toHaveTextContent('Refusal');
    expect(calls.filter((c) => c.action === 'accrual_post')).toHaveLength(3);
  });
});

describe('AccrualEditor, the release undo (D129 leg 2)', () => {
  it('lists a provision\'s releases and reverses one through provision_release_reverse behind the confirm', async () => {
    const user = userEvent.setup();
    const released = { id: 'prov_1', reason: 'garantie', periodEnd: '2026-06-30', amountMinor: 500000, provisionAccountNumber: '2330', expenseAccountNumber: '6800', expenseAccountName: 'Garantie', description: 'Garantiefälle', status: 'posted', entryId: 'entry_p', reversalEntryId: null, openBalanceMinor: 300000 };
    const { calls } = renderEditor({
      provision_list: { status: 200, body: { ok: true, provisions: [released], openTotalMinor: 300000, baseCurrency: 'CHF' } },
      provision_get: { status: 200, body: { ok: true, provision: released, lines: [], openBalanceMinor: 300000, releases: [{ id: 'rel_1', provisionId: 'prov_1', date: '2026-07-01', amountMinor: 200000, targetAccountNumber: '6800', entryId: 'entry_r', reversedByEntryId: null, createdBy: 'studio', createdAt: '2026-07-01T00:00:00.000Z' }] } },
      provision_release_reverse: { status: 200, body: { ok: true, releaseId: 'rel_1', reversalEntryId: 'entry_rr' } },
    });
    const table = await screen.findByRole('table', LIST);
    // K-21: a provision's verbs sit behind its one overflow.
    await user.click(within(table).getByRole('button', { name: 'Actions for Garantiefälle' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Releases' }));
    const dialog = await screen.findByRole('dialog', { name: 'Releases of "Garantiefälle"' });
    expect(within(dialog).getByText(/CHF 2'000\.00/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Reverse release' }));
    const confirm = await screen.findByRole('alertdialog', { name: 'Reverse the release?' });
    await user.click(within(confirm).getByRole('button', { name: 'Reverse' }));
    const call = await waitFor(() => {
      const c = calls.find((x) => x.action === 'provision_release_reverse');
      expect(c).toBeDefined();
      return c as { input: Record<string, unknown> };
    });
    expect(call.input).toMatchObject({ workspaceId: 'ws_test', releaseId: 'rel_1' });
    expect(typeof call.input.idempotencyKey).toBe('string');
  });
});

describe('AccrualEditor, a draft that stands (D315)', () => {
  const LISTED: Handlers = { accrual_list: { status: 200, body: { ok: true, accruals: [accrualRow()], totalMinor: 180000 } } };
  const OK: RestResponse = { status: 200, body: { ok: true } };
  const writesOf = (calls: { action: string; input: Record<string, unknown> }[]) => calls.filter((c) => /_(create|update|discard|post)$/.test(c.action));

  it('«Edit» opens it in its fields; each change is stored when its field is left, and «Undo» goes back one', async () => {
    const user = userEvent.setup();
    const { calls } = renderEditor({ ...LISTED, accrual_update: OK });
    await screen.findByRole('table', LIST);
    await rowAct(user, 'Strom Juni', 'Edit');
    const dialog = await screen.findByRole('dialog');
    const amount = within(dialog).getByLabelText(/Amount/);
    expect(amount).toHaveValue("1'800.00");
    expect(within(dialog).queryByRole('button', { name: 'Undo' })).toBeNull();
    await user.click(amount);
    await user.tab();
    expect(writesOf(calls)).toEqual([]);
    await user.clear(amount);
    await user.type(amount, '1900');
    await user.tab();
    await waitFor(() => expect(writesOf(calls)).toHaveLength(1));
    expect(writesOf(calls)[0]).toEqual({ action: 'accrual_update', input: { workspaceId: 'ws_test', accrualId: 'accrual_1', amountMinor: 190000, idempotencyKey: expect.any(String) } });
    await user.click(await within(dialog).findByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(writesOf(calls)).toHaveLength(2));
    expect(writesOf(calls)[1]?.input).toMatchObject({ amountMinor: 180000 });
    expect(amount).toHaveValue("1'800.00");
    await waitFor(() => expect(within(dialog).queryByRole('button', { name: 'Undo' })).toBeNull());
  });

  it('«Undo» over a typed amount takes back that amount only, and the way back of an earlier change stays', async () => {
    const user = userEvent.setup();
    const { calls } = renderEditor({ ...LISTED, accrual_update: OK });
    await screen.findByRole('table', LIST);
    await rowAct(user, 'Strom Juni', 'Edit');
    const dialog = await screen.findByRole('dialog');
    const amount = within(dialog).getByLabelText(/Amount/);
    await user.clear(amount);
    await user.type(amount, '1900');
    await user.tab();
    await waitFor(() => expect(amount).toHaveValue("1'900.00"));
    await user.clear(amount);
    await user.type(amount, '2000');
    await user.click(within(dialog).getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(writesOf(calls)).toHaveLength(3));
    expect(writesOf(calls).map((c) => c.input.amountMinor)).toEqual([190000, 200000, 190000]);
    await waitFor(() => expect(amount).toHaveValue("1'900.00"));
    // What is no amount was never stored: it goes, and nothing is written.
    await user.clear(amount);
    await user.type(amount, 'abc');
    await user.click(within(dialog).getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(amount).toHaveValue("1'900.00"));
    expect(writesOf(calls)).toHaveLength(3);
    expect(new Set(writesOf(calls).map((c) => c.input.idempotencyKey)).size).toBe(3);
  });

  /** An engine that keeps the caller waiting until the test answers. */
  const held = () => {
    let answer: (r: RestResponse) => void = () => undefined;
    const handler = (() => new Promise<RestResponse>((r) => { answer = r; })) as unknown as Handlers[string];
    return { handler, answer: (r: RestResponse) => act(async () => answer(r)) };
  };

  it('«Book» right after closing waits for the last amount; refused, it books nothing and says why', async () => {
    for (const through of [true, false]) {
      const user = userEvent.setup();
      const update = held();
      const { calls, unmount } = renderEditor({ ...LISTED, accrual_update: update.handler, accrual_post: { status: 200, body: { ok: true, entryId: 'e1', reversalEntryId: 'e2', reversalDate: '2026-07-01' } } });
      await screen.findByRole('table', LIST);
      await rowAct(user, 'Strom Juni', 'Edit');
      const amount = within(await screen.findByRole('dialog')).getByLabelText(/Amount/);
      await user.clear(amount);
      await user.type(amount, '1900{Escape}');
      await user.click(await screen.findByRole('button', { name: 'Book 1 draft' }));
      expect(writesOf(calls).map((c) => c.action)).toEqual(['accrual_update']);
      await update.answer(through ? OK : { status: 409, body: { ok: false, error: 'period_locked', date: '2026-06-30' } });
      if (through) await waitFor(() => expect(writesOf(calls).map((c) => c.action)).toEqual(['accrual_update', 'accrual_post']));
      else {
        expect(await screen.findByRole('alert')).toHaveTextContent(/locked/i);
        expect(writesOf(calls).map((c) => c.action)).toEqual(['accrual_update']);
      }
      unmount();
    }
  });

  it('«Delete draft» waits for the change before it, and the way back makes the draft with that change', async () => {
    const user = userEvent.setup();
    const update = held();
    const { calls } = renderEditor({ ...LISTED, accrual_update: update.handler, accrual_discard: OK, accrual_create: { status: 200, body: { ok: true, accrual: { id: 'accrual_2' } } } });
    await screen.findByRole('table', LIST);
    await rowAct(user, 'Strom Juni', 'Edit');
    const dialog = await screen.findByRole('dialog');
    const amount = within(dialog).getByLabelText(/Amount/);
    await user.clear(amount);
    await user.type(amount, '1900');
    await user.click(within(dialog).getByRole('button', { name: 'Delete draft' }));
    expect(writesOf(calls).map((c) => c.action)).toEqual(['accrual_update']);
    await update.answer(OK);
    await user.click(within(await screen.findByTestId('accrual-discarded')).getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(writesOf(calls).map((c) => c.action)).toEqual(['accrual_update', 'accrual_discard', 'accrual_create']));
    expect(writesOf(calls)[2]?.input.amountMinor).toBe(190000);
    await waitFor(() => expect(screen.queryByTestId('accrual-discarded')).toBeNull());
  });

  it('a draft with its own balance account and cost centre keeps both: in the booking line, and when a deleted draft comes back', async () => {
    const user = userEvent.setup();
    const { calls } = renderEditor({ accrual_list: { status: 200, body: { ok: true, accruals: [accrualRow({ balanceAccountId: 'acc_2010', balanceAccountNumber: '2010', costCenterId: 'cc_1' })], totalMinor: 180000 } }, accrual_update: OK, accrual_discard: OK, accrual_create: { status: 200, body: { ok: true, accrual: { id: 'accrual_2' } } } });
    await screen.findByRole('table', LIST);
    await rowAct(user, 'Strom Juni', 'Edit');
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByTestId('accrual-preview')).toHaveTextContent('2010');
    await user.click(within(dialog).getByRole('button', { name: 'Delete draft' }));
    await user.click(within(await screen.findByTestId('accrual-discarded')).getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(writesOf(calls)).toHaveLength(2));
    expect(writesOf(calls)[1]?.input).toMatchObject({ balanceAccount: 'acc_2010', costCenterId: 'cc_1' });
    await waitFor(() => expect(screen.queryByTestId('accrual-discarded')).toBeNull());
  });

  it('a deleted draft whose account is not in the list cannot come back: the line stays and says why', async () => {
    const user = userEvent.setup();
    const { calls } = renderEditor({ ...LISTED, list_accounts: { status: 500, body: { ok: false, error: 'unexpected_error' } }, accrual_discard: OK });
    await screen.findByRole('table', LIST);
    await rowAct(user, 'Strom Juni', 'Delete draft');
    await user.click(within(await screen.findByTestId('accrual-discarded')).getByRole('button', { name: 'Undo' }));
    expect(await screen.findByText('The draft is still deleted: its account is not in the list. Create it again.')).toBeInTheDocument();
    expect(screen.getByTestId('accrual-discarded')).toBeInTheDocument();
    expect(writesOf(calls).map((c) => c.action)).toEqual(['accrual_discard']);
  });

  it('a way back without an answer stays, says so, and asks again with the same key', async () => {
    const user = userEvent.setup();
    let asked = 0;
    const { calls } = renderEditor({ ...LISTED, accrual_discard: OK, accrual_create: () => ((asked += 1) === 1 ? { status: 0, body: { ok: false, error: 'transport_error' } } : { status: 200, body: { ok: true, accrual: { id: 'accrual_2' } } }) });
    await screen.findByRole('table', LIST);
    await rowAct(user, 'Strom Juni', 'Delete draft');
    await user.click(within(await screen.findByTestId('accrual-discarded')).getByRole('button', { name: 'Undo' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    await user.click(within(screen.getByTestId('accrual-discarded')).getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(screen.queryByTestId('accrual-discarded')).toBeNull());
    const keys = writesOf(calls).filter((c) => c.action === 'accrual_create').map((c) => c.input.idempotencyKey);
    expect([keys.length, new Set(keys).size]).toEqual([2, 1]);
  });

  it('after a change without an answer the next one says every field, also when it goes back to what was shown', async () => {
    const user = userEvent.setup();
    let asked = 0;
    const { calls } = renderEditor({ ...LISTED, accrual_update: () => ((asked += 1) === 1 ? { status: 0, body: { ok: false, error: 'transport_error' } } : OK) });
    await screen.findByRole('table', LIST);
    await rowAct(user, 'Strom Juni', 'Edit');
    const dialog = await screen.findByRole('dialog');
    const amount = within(dialog).getByLabelText(/Amount/);
    await user.clear(amount);
    await user.type(amount, '1900');
    await user.tab();
    await within(dialog).findByRole('alert');
    await user.clear(amount);
    await user.type(amount, '1800');
    await user.tab();
    await waitFor(() => expect(writesOf(calls)).toHaveLength(2));
    expect(writesOf(calls)[1]?.input).toMatchObject({ kind: 'accrued_expense', amountMinor: 180000, contraAccount: idOf('6500'), description: 'Strom Juni' });
    await waitFor(() => expect(within(dialog).queryByRole('alert')).toBeNull());
  });

  it('Escape over what is no amount says so once and only then closes, with nothing stored', async () => {
    const user = userEvent.setup();
    const { calls } = renderEditor({ ...LISTED, accrual_update: OK });
    await screen.findByRole('table', LIST);
    await rowAct(user, 'Strom Juni', 'Edit');
    const dialog = await screen.findByRole('dialog');
    const amount = within(dialog).getByLabelText(/Amount/);
    await user.clear(amount);
    await user.type(amount, 'abc{Escape}');
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/amount above zero/i);
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(writesOf(calls)).toEqual([]);
  });

  it('an amount that is none is said beside its field and never sent; a kind with other accounts asks for the account first', async () => {
    const user = userEvent.setup();
    const { calls } = renderEditor({ ...LISTED, accrual_update: OK });
    await screen.findByRole('table', LIST);
    await rowAct(user, 'Strom Juni', 'Edit');
    const dialog = await screen.findByRole('dialog');
    await user.clear(within(dialog).getByLabelText(/Amount/));
    await user.tab();
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/amount above zero/i);
    await user.type(within(dialog).getByLabelText(/Amount/), '1800');
    await user.click(within(dialog).getByRole('radio', { name: 'Accrued income' }));
    expect(within(dialog).getByLabelText(/^Account/)).toHaveAttribute('aria-invalid', 'true');
    expect(within(dialog).queryByText('Stored as a draft')).toBeNull();
    expect(calls.filter((c) => c.action === 'accrual_update').every((c) => c.input.kind === 'accrued_expense')).toBe(true);
  });

  it('Escape stores what the last field says', async () => {
    const user = userEvent.setup();
    const { calls } = renderEditor({ ...LISTED, accrual_update: OK });
    await screen.findByRole('table', LIST);
    await rowAct(user, 'Strom Juni', 'Edit');
    await user.type(within(await screen.findByRole('dialog')).getByLabelText('Description'), ' neu{Escape}');
    await waitFor(() => expect(writesOf(calls)).toHaveLength(1));
    expect(writesOf(calls)[0]?.input).toMatchObject({ description: 'Strom Juni neu' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('«Discard» takes the draft away without a posting, and «Undo» makes it again', async () => {
    const user = userEvent.setup();
    const { calls } = renderEditor({ ...LISTED, accrual_discard: OK, accrual_create: { status: 200, body: { ok: true, accrual: { id: 'accrual_2' } } } });
    await screen.findByRole('table', LIST);
    await rowAct(user, 'Strom Juni', 'Delete draft');
    const said = await screen.findByTestId('accrual-discarded');
    expect(said).toHaveTextContent('Draft deleted: Strom Juni');
    expect(writesOf(calls)).toEqual([{ action: 'accrual_discard', input: { workspaceId: 'ws_test', accrualId: 'accrual_1', seen: '', idempotencyKey: expect.any(String) } }]);
    await user.click(within(said).getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(writesOf(calls)).toHaveLength(2));
    expect(writesOf(calls)[1]).toMatchObject({ action: 'accrual_create', input: { kind: 'accrued_expense', periodEnd: '2026-06-30', amountMinor: 180000, contraAccount: idOf('6500'), description: 'Strom Juni' } });
    await waitFor(() => expect(screen.queryByTestId('accrual-discarded')).toBeNull());
  });

  it('what was begun and is not complete waits in its fields, and nothing is stored', async () => {
    const user = userEvent.setup();
    const { calls } = renderEditor({});
    await user.click(await screen.findByRole('button', { name: 'New accrual' }));
    await user.type(within(await screen.findByRole('dialog')).getByLabelText(/Amount/), '250{Escape}');
    await user.click(await screen.findByRole('button', { name: 'New accrual' }));
    expect(within(await screen.findByRole('dialog')).getByLabelText(/Amount/)).toHaveValue('250');
    expect(writesOf(calls)).toEqual([]);
  });
});

describe('AccrualEditor, an answer that never came', () => {
  const lost: RestResponse = { status: 0, body: { ok: false, error: 'transport_error' } };

  it.each([
    ['New accrual', 'accrual_create'],
    ['New provision', 'provision_create'],
  ])('%s: stored again after a lost answer is the same draft, never a second one, and it takes what the fields say by then', async (button, verb) => {
    const user = userEvent.setup();
    let answer: RestResponse = lost;
    const { calls } = renderEditor({ [verb]: () => answer, [verb.replace('create', 'update')]: () => ({ status: 200, body: { ok: true, [verb.replace('_create', '')]: { id: 'made_1', fingerprint: 'fp_2' }, changedFrom: 'fp_1' } }) });
    await user.click(await screen.findByRole('button', { name: button }));
    const dialog = await screen.findByRole('dialog', { name: button });
    await user.type(within(dialog).getByLabelText(/Amount/), '1800');
    for (const combo of within(dialog).getAllByRole('combobox')) {
      await waitFor(() => expect(combo).not.toBeDisabled());
      const wanted = /Provision account/.test(combo.getAttribute('aria-label') ?? '') ? '2330' : verb === 'accrual_create' ? '6500' : '6800';
      await user.click(combo);
      const option = screen.getAllByRole('option').find((o) => o.getAttribute('data-value') === idOf(wanted));
      if (option !== undefined) await user.click(option);
      else await user.keyboard('{Escape}');
    }
    await user.type(within(dialog).getByLabelText('Description'), 'Beispiel');
    for (let n = 1; n <= 2; n += 1) {
      await user.click(within(dialog).getByLabelText('Description'));
      await user.tab();
      await waitFor(() => expect(calls.filter((c) => c.action === verb).length).toBeGreaterThanOrEqual(n));
      await within(dialog).findByRole('alert');
    }
    const [first, ...again] = calls.filter((c) => c.action === verb);
    for (const c of again) expect(c.input).toEqual(first?.input);
    // The third answer arrives, for a text changed since: the first call may have made the draft with the old one.
    answer = { status: 200, body: { ok: true, [verb === 'accrual_create' ? 'accrual' : 'provision']: { id: 'made_1', fingerprint: 'fp_1' } } };
    await user.type(within(dialog).getByLabelText('Description'), ' neu');
    await user.tab();
    const update = verb.replace('create', 'update');
    await waitFor(() => expect(calls.filter((c) => c.action === update).pop()?.input.description).toBe('Beispiel neu'));
    for (const c of calls.filter((x) => x.action === verb)) expect(c.input.idempotencyKey).toBe(first?.input.idempotencyKey);
    expect(calls.filter((c) => c.action === update).every((c) => c.input[verb === 'accrual_create' ? 'accrualId' : 'provisionId'] === 'made_1')).toBe(true);
    // The answer of a creation asked again is the draft as it stands by then, perhaps changed by somebody: this drawer does not vouch for it.
    await user.click(within(dialog).getByRole('button', { name: 'Delete draft' }));
    const discard = verb.replace('create', 'discard');
    await waitFor(() => expect(calls.find((c) => c.action === discard)?.input.seen).toBe(''));
  });

  it('a reversal asked again after a lost answer carries the same key', async () => {
    const user = userEvent.setup();
    const { calls } = renderEditor({ accrual_list: { status: 200, body: { ok: true, accruals: [accrualRow({ status: 'posted', entryId: 'e1', reversalEntryId: 'e2' })], totalMinor: 180000 } }, accrual_reverse: lost });
    await screen.findByRole('table', LIST);
    for (let n = 1; n <= 2; n += 1) {
      await rowAct(user, 'Strom Juni', 'Reverse');
      await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Reverse' }));
      await waitFor(() => expect(calls.filter((c) => c.action === 'accrual_reverse')).toHaveLength(n));
      await screen.findByRole('table', LIST);
    }
    const [first, second] = calls.filter((c) => c.action === 'accrual_reverse');
    expect(second?.input).toEqual(first?.input);
  });

  it('the same release asked again is one release: it carries the same key', async () => {
    const user = userEvent.setup();
    const open = { id: 'prov_1', reason: 'garantie', periodEnd: '2026-06-30', amountMinor: 500000, provisionAccountNumber: '2330', expenseAccountNumber: '6800', expenseAccountName: 'Garantie', description: 'Garantiefälle', status: 'posted', entryId: 'entry_p', reversalEntryId: null, openBalanceMinor: 500000 };
    const { calls } = renderEditor({ provision_list: { status: 200, body: { ok: true, provisions: [open], openTotalMinor: 500000, baseCurrency: 'CHF' } }, provision_release: lost });
    await screen.findByRole('table', LIST);
    await rowAct(user, 'Garantiefälle', 'Release');
    const dialog = await screen.findByRole('alertdialog');
    const amount = within(dialog).getByLabelText(/Amount/);
    await user.clear(amount);
    await user.type(amount, '200');
    const send = within(dialog).getByRole('button', { name: 'Release' });
    await user.click(send);
    await within(dialog).findByRole('alert');
    await user.click(send);
    await waitFor(() => expect(calls.filter((c) => c.action === 'provision_release')).toHaveLength(2));
    const [first, second] = calls.filter((c) => c.action === 'provision_release');
    expect(second?.input).toEqual(first?.input);
    // Another amount is another release.
    await user.clear(amount);
    await user.type(amount, '300');
    await user.click(send);
    await waitFor(() => expect(calls.filter((c) => c.action === 'provision_release')).toHaveLength(3));
    expect(calls.filter((c) => c.action === 'provision_release')[2]?.input.idempotencyKey).not.toBe(first?.input.idempotencyKey);
  });
});

describe('AccrualEditor, an Abgrenzung a disposal posted (D192)', () => {
  it('a reversed row says from when it was reversed, and a disposal\'s own posted Abgrenzung offers no Stornieren (the disposal\'s reverse takes it back)', async () => {
    renderEditor({
      accrual_list: {
        status: 200,
        body: {
          ok: true,
          accruals: [
            accrualRow({ id: 'accrual_d', kind: 'accrued_income', description: 'Abgrenzung Abgang Anlage FA-0001', status: 'posted', entryId: 'e1', reversalEntryId: 'e2', sourceRef: 'asset_transaction:atxn_1' }),
            accrualRow({ id: 'accrual_r', description: 'Strom Juni', status: 'reversed', entryId: 'e3', reversalEntryId: 'e4', stornoEntryId: 'e5', stornoDate: '2027-02-20' }),
          ],
          totalMinor: 360000,
        },
      },
    });
    const disposalRow = (await screen.findByText('Abgrenzung Abgang Anlage FA-0001')).closest('tr') as HTMLElement;
    expect(within(disposalRow).queryByRole('button')).toBeNull();
    const reversedRow = screen.getByText('Strom Juni').closest('tr') as HTMLElement;
    expect(within(reversedRow).getByText(new RegExp(formatDate('2027-02-20').replace(/\./g, '\\.')))).toBeInTheDocument();
  });
});

const TWO = { status: 200, body: { ok: true, accruals: [accrualRow({ id: 'accrual_A', description: 'Draft A', amountMinor: 100000, fingerprint: 'fp_A' }), accrualRow({ id: 'accrual_B', description: 'Draft B', amountMinor: 200000, fingerprint: 'fp_B' })], totalMinor: 300000, baseCurrency: 'CHF' } } as RestResponse;
function slow() { const free: (() => void)[] = []; const h = (i: Record<string, unknown>) => new Promise<RestResponse>((r) => free.push(() => r({ status: 200, body: { ok: true, accrual: { id: i.accrualId } } }))); return { free, h }; }
const ups = (calls: { action: string; input: Record<string, unknown> }[]) => calls.filter((c) => /_(create|update|discard|post)$/.test(c.action)).map((c) => { const { workspaceId: _w, idempotencyKey: _k, ...i } = c.input; return [c.action, i]; });

describe('two drafts, one drawer (critic round 2)', () => {
  const open = async (user: ReturnType<typeof userEvent.setup>, label: string) => {
    await rowAct(user, label, 'Edit');
    return screen.findByLabelText(/^Amount \(/);
  };

  it('an answer for one draft never sends the next one into it', async () => {
    const user = userEvent.setup();
    const { free, h } = slow();
    const { calls } = renderEditor({ accrual_list: TWO, accrual_update: h });
    await screen.findByRole('table', LIST);
    const a = await open(user, 'Draft A');
    await user.clear(a);
    await user.type(a, '1111');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(free.length).toBe(1));
    const b = await open(user, 'Draft B');
    await user.clear(b);
    await user.type(b, '2222');
    await user.tab();
    await act(async () => free[0]?.());
    await waitFor(() => expect(free.length).toBe(2));
    expect(b).toHaveValue('2222');
    await act(async () => free[1]?.());
    expect(ups(calls)).toEqual([
      ['accrual_update', { accrualId: 'accrual_A', amountMinor: 111100 }],
      ['accrual_update', { accrualId: 'accrual_B', amountMinor: 222200 }],
    ]);
  });

  it('a new accrual begun while the last change is stored is its own draft', async () => {
    const user = userEvent.setup();
    const { free, h } = slow();
    const { calls } = renderEditor({ accrual_list: TWO, accrual_update: h, accrual_create: { status: 200, body: { ok: true, accrual: { id: 'accrual_C' } } } });
    await screen.findByRole('table', LIST);
    const a = await open(user, 'Draft A');
    await user.clear(a);
    await user.type(a, '1111');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(free.length).toBe(1));
    await user.click(screen.getByRole('button', { name: /accrual/i }));
    const n = await screen.findByLabelText(/^Amount \(/);
    await act(async () => free[0]?.());
    await user.type(n, '3333');
    await chooseOption(user, screen.getAllByRole('combobox').find((c) => c.id.endsWith('-account')) as HTMLElement, idOf('6500'));
    await user.type(screen.getByLabelText('Description', { selector: 'input' }), 'New C');
    await user.tab();
    await waitFor(() => expect(ups(calls).length).toBe(2));
    expect(ups(calls)[1]).toEqual(['accrual_create', expect.objectContaining({ amountMinor: 333300, description: 'New C' })]);
  });

  it('a kind that emptied the account is said once before the drawer goes', async () => {
    const user = userEvent.setup();
    const { calls } = renderEditor({ accrual_list: TWO });
    await screen.findByRole('table', LIST);
    await open(user, 'Draft A');
    await user.click(screen.getAllByRole('radio').find((r) => (r as HTMLInputElement).value === 'accrued_income') as HTMLElement);
    await user.keyboard('{Escape}');
    expect(screen.queryByLabelText(/^Amount \(/)).not.toBeNull();
    expect(screen.getAllByRole('alert').length).toBeGreaterThan(0);
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByLabelText(/^Amount \(/)).toBeNull());
    expect(ups(calls)).toEqual([]);
  });

  it('taking back a change whose answer never came says every field again', async () => {
    const user = userEvent.setup();
    let n = 0;
    const { calls } = renderEditor({ accrual_list: TWO, accrual_update: (i) => ((n += 1) === 2 ? { status: 0, body: { ok: false, error: 'transport_error' } } : { status: 200, body: { ok: true, accrual: { id: i.accrualId } } }) });
    await screen.findByRole('table', LIST);
    const a = await open(user, 'Draft A');
    for (const [text, times] of [['1111', 1], ['1222', 2]] as const) {
      await user.clear(a);
      await user.type(a, text);
      await user.tab();
      await waitFor(() => expect(n).toBe(times));
    }
    await user.click(await screen.findByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(n).toBe(3));
    expect(ups(calls)[2]?.[1]).toEqual(expect.objectContaining({ accrualId: 'accrual_A', amountMinor: 111100, description: 'Draft A' }));
  });

  it('a draft changed elsewhere since the list was read is not booked: the list is read again and says so', async () => {
    const user = userEvent.setup();
    const { calls } = renderEditor({ accrual_list: TWO, accrual_post: { status: 409, body: { ok: false, error: 'draft_changed' } } });
    await screen.findByRole('table', LIST);
    await rowAct(user, 'Draft A', 'Post');
    expect(await screen.findByText('The draft has been changed in the meantime. Check it, then post it.')).toBeInTheDocument();
    expect(ups(calls)).toEqual([['accrual_post', { accrualId: 'accrual_A', seen: 'fp_A' }]]);
    expect(calls.filter((c) => c.action === 'accrual_list').length).toBeGreaterThan(1);
  });

  /** The engine's answer to a change: which draft it changed, and what the draft is called now. */
  const changed = (from: string, to: string) => ({ status: 200, body: { ok: true, accrual: { id: 'accrual_A', fingerprint: to }, changedFrom: from } }) as RestResponse;
  const POSTED: RestResponse = { status: 200, body: { ok: true, entryId: 'e1', reversalEntryId: 'e2', reversalDate: '2026-07-01' } };
  const post = (calls: { action: string; input: Record<string, unknown> }[]) => calls.find((c) => c.action === 'accrual_post')?.input.seen;

  for (const [who, from, seen] of [['nobody else changed it: the draft it became is booked', 'fp_A', 'fp_A2'], ['somebody else changed it too: it names no draft, so the engine books nothing unseen', 'fp_X', '']] as const) {
    it(`«Post» while the drawer's last change is being stored, ${who}`, async () => {
      const user = userEvent.setup();
      let free: () => void = () => undefined;
      const { calls } = renderEditor({ accrual_list: TWO, accrual_update: () => new Promise<RestResponse>((r) => (free = () => r(changed(from, 'fp_A2')))), accrual_post: POSTED });
      await screen.findByRole('table', LIST);
      const a = await open(user, 'Draft A');
      await user.clear(a);
      await user.type(a, '1111');
      await user.keyboard('{Escape}');
      await rowAct(user, 'Draft A', 'Post');
      await act(async () => free());
      await waitFor(() => expect(post(calls)).toBe(seen));
    });
  }

  it('«Discard» names the draft it shows: the list\'s from its row, the drawer\'s from the drawer', async () => {
    const user = userEvent.setup();
    const { calls } = renderEditor({ accrual_list: TWO, accrual_update: changed('fp_A', 'fp_A2'), accrual_discard: { status: 409, body: { ok: false, error: 'draft_changed' } } });
    await screen.findByRole('table', LIST);
    const a = await open(user, 'Draft A');
    await user.clear(a);
    await user.type(a, '1111');
    await user.tab();
    await waitFor(() => expect(ups(calls).length).toBe(1));
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete draft' }));
    expect(await screen.findByText('The draft has been changed in the meantime. Check it, then post it.')).toBeInTheDocument();
    await rowAct(user, 'Draft B', 'Delete draft');
    await waitFor(() => expect(ups(calls).slice(1)).toEqual([['accrual_discard', { accrualId: 'accrual_A', seen: 'fp_A2' }], ['accrual_discard', { accrualId: 'accrual_B', seen: 'fp_B' }]]));
  });

  it('a second answer for the first draft leaves the drawer of the second one alone', async () => {
    const user = userEvent.setup();
    const { free, h } = slow();
    const { calls } = renderEditor({ accrual_list: TWO, accrual_update: h, accrual_discard: { status: 200, body: { ok: true } } });
    await screen.findByRole('table', LIST);
    const a = await open(user, 'Draft A');
    await user.clear(a);
    await user.type(a, '1111');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(free.length).toBe(1));
    await open(user, 'Draft B');
    await act(async () => free[0]?.());
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete draft' }));
    await waitFor(() => expect(ups(calls)[1]).toEqual(['accrual_discard', { accrualId: 'accrual_B', seen: 'fp_B' }]));
  });
});
