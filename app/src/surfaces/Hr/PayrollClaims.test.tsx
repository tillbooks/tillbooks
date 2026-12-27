/**
 * Lohn L1c (US-Q02.9): settling what an employee owes back, from step 4 of the wage month. The form offers the
 * existing person-only act `payroll_claim_settle`: preview without `confirm`, then the confirm under the SAME key.
 * Synthetic data only.
 */
import { describe, it, expect, vi } from 'vitest';
import { useCallback, useState } from 'react';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider, useClient } from '../../lib/client-context';
import { TillClient, isErr, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesProvider } from '../../lib/CapabilitiesProvider';
import listAccountsFixture from '../Accounts/list-accounts.fixture.json';
import { PayrollClaims, asClaim, type NetClaim } from './PayrollClaims';

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const refuse = (error: string, more: Record<string, unknown> = {}): RestResponse => ({ status: 422, body: { ok: false, error, ...more } });
const LOST: RestResponse = { status: 0, body: { ok: false, error: 'transport_error' } };
type Canned = Record<string, RestResponse | ((input: Record<string, unknown>) => RestResponse)>;

const ACCOUNT = listAccountsFixture.accounts[0];
/** An account the company added itself, so it is in no shipped chart (the advance accounts 1140 and 1145). */
const added = (id: string, number: string, name: string) => ({ ...ACCOUNT, id, number, name });
const CLAIM: NetClaim = { claimId: 'ncl_1', employeeId: 'emp_1', claimMonth: '2026-10', claimedMinor: 26000, openMinor: 26000, owedMinor: 0, excessMinor: 0, accountNumber: null, moves: [] };
/** What each entry of the advance account still has, as the act's own preview says it (`null`: refused for its own sake). */
const LEFT: Record<string, number | null> = { je_back: 20000, jl_0: 1500, jl_1: 4500 };

/** The month's page in small: it holds the claims and reads them again when asked. */
function Host({ first, onSettled }: { first: NetClaim[]; onSettled: () => void }) {
  const client = useClient();
  const [claims, setClaims] = useState<NetClaim[] | null>(first);
  const onRead = useCallback(async () => {
    const { body } = await client.call('list_payroll_net_claims', {});
    const list = isErr(body) ? null : ((body as Record<string, unknown>).claims as unknown[]).map(asClaim);
    setClaims(list);
    return list;
  }, [client]);
  return <PayrollClaims claims={claims} failed={claims === null} onRead={onRead} onSettled={onSettled} />;
}

function show(extra: Canned, { caps = ['hr.payroll', 'post'], claims = [CLAIM], left = LEFT }: { caps?: string[]; claims?: NetClaim[]; left?: Record<string, number | null> } = {}) {
  const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
  const canned: Canned = {
    whoami: ok({ actor: 'boss', role: null, isMember: true, provisioned: true, memberId: 'm1', userId: 'u1', capabilities: caps }),
    hr_employee_list: ok({ employees: [{ id: 'emp_1', firstName: 'Petra', lastName: 'Beispiel' }] }),
    settings_get: ok({ setting: { value: ACCOUNT.number } }),
    list_accounts: ok(listAccountsFixture),
    list_payroll_handoffs: ok({ handoffs: [{ type: 'posting', id: 'wjp_9', postedEntryId: 'je_wage', reversalEntryId: null }] }),
    general_ledger: ok({ lines: [
      { entryId: 'je_claim', date: '2026-10-26', description: 'Lohn Oktober', debitMinor: 26000, creditMinor: 0 },
      { entryId: 'je_back', date: '2026-11-03', description: 'Rückzahlung', debitMinor: 0, creditMinor: 20000 },
      { entryId: 'je_wage', date: '2026-11-25', description: 'Lohn November', debitMinor: 0, creditMinor: 6000 },
    ] }),
    get_entry: ok({ lines: [{ id: 'jl_1', account: ACCOUNT.id, baseCredit: 4500 }] }),
    list_payroll_net_claims: ok({ claims }),
    ...extra,
  };
  const transport: Transport = async (action, input) => {
    asked.push({ action, input: input ?? {} });
    if (action === 'payroll_claim_settle' && isProbe(input ?? {})) {
      const has = left[String(input?.journalLineId ?? input?.entryId)] ?? null;
      if (has === null) return refuse('entry_not_claim_credit');
      return refuse('claim_payer_unconfirmed', input?.kind === 'paid_in' ? { entryLeftMinor: has } : { wageJournal: { lineLeftMinor: has } });
    }
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input ?? {}) : entry;
  };
  const onSettled = vi.fn();
  const view = render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <CapabilitiesProvider>
            <MemoryRouter><Host first={claims} onSettled={onSettled} /></MemoryRouter>
          </CapabilitiesProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  return { onSettled, sent: () => asked.filter((a) => a.action === 'payroll_claim_settle' && !isProbe(a.input)).map((a) => a.input), asked, view };
}

/** The question «does the engine still take this entry» (one Rappen, never confirmed) is not an act of the person. */
const isProbe = (input: Record<string, unknown>) => input.amountMinor === 1 && input.confirm === undefined;

const openForm = async () => {
  const button = await screen.findByRole('button', { name: 'Forderung von Petra Beispiel begleichen' });
  await waitFor(() => expect(button).not.toHaveAttribute('aria-disabled', 'true'));
  await userEvent.click(button);
  return screen.findByRole('dialog');
};

describe('PayrollClaims', () => {
  it('a repayment names its entry; the engine asks for the payer, then preview and confirm share one key', async () => {
    const { onSettled, sent } = show({
      payroll_claim_settle: (input) => {
        if (input.payerConfirmed !== true) return refuse('claim_payer_unconfirmed');
        return input.confirm === true ? ok({ settlement: {} }) : ok({ preview: { openMinor: 26000, openAfterMinor: 6000, posting: null } });
      },
    });
    const form = await openForm();
    expect(within(form).queryByRole('checkbox')).toBeNull();
    const entry = within(form).getByRole('combobox', { name: 'Buchung' });
    await waitFor(() => expect(entry).toBeEnabled());
    await userEvent.click(entry);
    // Only credits that are not a wage journal can be a repayment.
    expect(screen.getAllByRole('option')).toHaveLength(1);
    await userEvent.click(screen.getByRole('option', { name: /Rückzahlung/ }));
    const commit = within(form).getByRole('button', { name: 'Begleichen' });
    expect(commit).toBeDisabled();
    // A repayment names an entry that is booked already: no money tint.
    expect(commit).not.toHaveAttribute('data-money-commit');
    await userEvent.click(within(form).getByRole('button', { name: 'Vorschau' }));
    await userEvent.click(await within(form).findByRole('checkbox', { name: 'Zahlung stammt von Petra Beispiel' }));
    await userEvent.type(within(form).getByLabelText('Grund'), 'Bar bestätigt');
    await userEvent.click(within(form).getByRole('button', { name: 'Vorschau' }));
    expect(await within(form).findByText('CHF 60.00')).toBeInTheDocument();
    expect(onSettled).not.toHaveBeenCalled();
    await userEvent.click(commit);
    await waitFor(() => expect(onSettled).toHaveBeenCalledOnce());
    const [, preview, confirm] = sent();
    expect(preview).toMatchObject({ claimId: 'ncl_1', kind: 'paid_in', entryId: 'je_back', amountMinor: 20000, payerConfirmed: true, reason: 'Bar bestätigt' });
    expect(preview.confirm).toBeUndefined();
    // The confirm names the open amount the preview was made on.
    expect(confirm).toEqual({ ...preview, confirm: true, expectOpenMinor: 26000 });
  });

  it('a write-off needs a reason and shows the booking before the confirm', async () => {
    const { sent } = show({
      payroll_claim_settle: ok({ preview: { openMinor: 26000, openAfterMinor: 0, posting: [
        { accountNumber: '5800', debitMinor: 26000, creditMinor: 0 },
        { accountNumber: '1140', debitMinor: 0, creditMinor: 26000 },
      ] } }),
    });
    const form = await openForm();
    await userEvent.click(within(form).getByRole('combobox', { name: 'Wie' }));
    await userEvent.click(screen.getByRole('option', { name: 'Abschreiben' }));
    expect(within(form).queryByRole('combobox', { name: 'Buchung' })).toBeNull();
    expect(within(form).getByRole('button', { name: 'Vorschau' })).toBeDisabled();
    await userEvent.type(within(form).getByLabelText('Grund'), 'Austritt');
    await userEvent.click(within(form).getByRole('button', { name: 'Vorschau' }));
    expect(await within(form).findByRole('rowheader', { name: /^5800 / })).toBeInTheDocument();
    expect(within(form).getByRole('button', { name: 'Begleichen' })).toHaveAttribute('data-money-commit', 'payroll_claim_settle');
    expect(sent()).toHaveLength(1);
    expect(sent()[0]).toMatchObject({ kind: 'written_off', amountMinor: 26000, reason: 'Austritt' });
    expect(sent()[0].entryId).toBeUndefined();
  });

  it('taken off a later pay names one line of that wage journal and shows the advances of the person', async () => {
    const { sent } = show({
      get_entry: ok({ lines: [{ id: 'jl_0', account: ACCOUNT.id, baseCredit: 1500 }, { id: 'jl_1', account: ACCOUNT.id, baseCredit: 4500 }] }),
      payroll_claim_settle: ok({ preview: { openMinor: 26000, openAfterMinor: 21500, advancesOfPerson: [{ advanceId: 'adv_1', amountMinor: 4500, paidOn: '2026-11-10' }] } }),
    });
    const form = await openForm();
    await userEvent.click(within(form).getByRole('combobox', { name: 'Wie' }));
    await userEvent.click(screen.getAllByRole('option')[1]);
    const entry = within(form).getByRole('combobox', { name: 'Buchung' });
    await waitFor(() => expect(entry).toBeEnabled());
    await userEvent.click(entry);
    expect(screen.getAllByRole('option', { name: /Lohn November/ })).toHaveLength(2);
    await userEvent.click(screen.getByRole('option', { name: /CHF 45\.00/ }));
    await userEvent.click(within(form).getByRole('checkbox'));
    await userEvent.type(within(form).getByLabelText('Grund'), 'Verrechnet');
    await userEvent.click(within(form).getByRole('button', { name: 'Vorschau' }));
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0]).toMatchObject({ kind: 'provider_carried', wageJournalPostId: 'wjp_9', journalLineId: 'jl_1', amountMinor: 4500, payerConfirmed: true });
    // The same line may be the deduction of an advance: the person sees them before the confirm.
    expect(await within(form).findByText('Vorschuss 10.11.2026')).toBeInTheDocument();
  });

  it('without the right to post the act stays visible and locked (D204)', async () => {
    show({}, { caps: ['hr.payroll'] });
    const button = await screen.findByRole('button', { name: 'Forderung von Petra Beispiel begleichen' });
    await waitFor(() => expect(button).toHaveAttribute('aria-disabled', 'true'));
    await userEvent.click(button);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('a settled claim offers no act', async () => {
    show({}, { claims: [{ ...CLAIM, openMinor: 0 }] });
    expect(await screen.findByText('Beglichen')).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
  });

  const typeWriteOff = async (form: HTMLElement, amount: string, reason: string) => {
    await userEvent.click(within(form).getByRole('combobox', { name: 'Wie' }));
    await userEvent.click(screen.getByRole('option', { name: 'Abschreiben' }));
    const field = within(form).getByLabelText('Betrag (CHF)');
    await userEvent.clear(field);
    await userEvent.type(field, amount);
    await userEvent.type(within(form).getByLabelText('Grund'), reason);
    await userEvent.click(within(form).getByRole('button', { name: 'Vorschau' }));
  };
  const writeOff = async (form: HTMLElement, amount: string, reason = 'Kulanz') => {
    await typeWriteOff(form, amount, reason);
    await waitFor(() => expect(within(form).getByRole('button', { name: 'Begleichen' })).toBeEnabled());
  };

  /** An engine that keeps what it recorded per key, and can lose an answer on the way back. */
  function book() {
    const state = { open: 26000, moves: [] as Array<Record<string, unknown>>, byKey: new Map<string, RestResponse>(), lose: false, down: false };
    const canned: Canned = {
      list_payroll_net_claims: () => state.down ? LOST : ok({ claims: [{ ...CLAIM, openMinor: state.open, moves: [...state.moves] }] }),
      payroll_claim_settle: (input) => {
        const amount = Number(input.amountMinor);
        // One key, one meaning: a key spent on a recorded act answers no preview.
        if (input.confirm !== true && state.byKey.has(String(input.idempotencyKey))) return refuse('idempotency_key_conflict');
        if (input.confirm !== true) return ok({ preview: { openMinor: state.open, openAfterMinor: state.open - amount, entryDate: input.date, posting: [{ accountNumber: '5800', debitMinor: amount }, { accountNumber: '1140', creditMinor: amount }] } });
        const key = String(input.idempotencyKey);
        const known = state.byKey.get(key);
        if (known === undefined && input.expectOpenMinor !== state.open) return refuse('claim_open_changed', { openMinor: state.open });
        if (known === undefined) {
          state.open -= amount;
          state.moves.push({ moveId: `m${state.moves.length + 1}`, kind: input.kind, amountMinor: amount, entryId: `je_w${state.moves.length + 1}`, stands: true });
          state.byKey.set(key, ok({ moveId: `m${state.moves.length}` }));
        }
        if (state.lose) { state.lose = false; return LOST; }
        return state.byKey.get(key) as RestResponse;
      },
    };
    return { state, canned };
  }

  it('a lost answer: the claim is read again, a recorded act closes the form and the list shows what is open now', async () => {
    const { state, canned } = book();
    const { onSettled } = show(canned);
    const form = await openForm();
    await writeOff(form, '40.00');
    state.lose = true;
    await userEvent.click(within(form).getByRole('button', { name: 'Begleichen' }));
    await waitFor(() => expect(onSettled).toHaveBeenCalledOnce());
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('CHF 220.00')).toBeInTheDocument();
    expect(state.moves).toHaveLength(1);
  });

  it('a lost answer and no fresh read: nothing says «nothing changed», no old figure stays, and the same act never posts twice', async () => {
    const { state, canned } = book();
    show(canned);
    let form = await openForm();
    await writeOff(form, '40.00');
    state.lose = true;
    state.down = true;
    await userEvent.click(within(form).getByRole('button', { name: 'Begleichen' }));
    const alert = await within(form).findByRole('alert');
    expect(alert).toHaveTextContent('Ob die Begleichung verbucht ist, zeigt erst das erneute Laden.');
    expect(alert).not.toHaveTextContent('nichts geändert');
    expect(document.body).not.toHaveTextContent(/CHF 2[26]0\.00/);
    expect(within(form).getByRole('button', { name: 'Begleichen' })).toBeDisabled();
    expect(within(form).getByRole('button', { name: 'Vorschau' })).toBeDisabled();
    // Closed without knowing. Once the claims are there again, the same act is typed a second time, for another reason.
    await userEvent.click(within(form).getByRole('button', { name: 'Schliessen' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    state.down = false;
    await userEvent.click(await screen.findByRole('button', { name: 'Erneut versuchen' }));
    expect(await screen.findByText('CHF 220.00')).toBeInTheDocument();
    form = await openForm();
    await typeWriteOff(form, '40.00', 'Nochmals');
    expect(await within(form).findByText('Diese Begleichung war schon verbucht.')).toBeInTheDocument();
    expect(state.moves).toHaveLength(1);
    // Told so, the person may still mean a second one: that is a new act.
    await userEvent.click(within(form).getByRole('button', { name: 'Vorschau' }));
    await waitFor(() => expect(within(form).getByRole('button', { name: 'Begleichen' })).toBeEnabled());
    await userEvent.click(within(form).getByRole('button', { name: 'Begleichen' }));
    await waitFor(() => expect(state.moves).toHaveLength(2));
  });

  it('a lost answer to an act that was never recorded says so, and the second try keeps the key', async () => {
    const { state, canned } = book();
    let lost = 0;
    const settle = canned.payroll_claim_settle as (input: Record<string, unknown>) => RestResponse;
    const { sent } = show({ ...canned, payroll_claim_settle: (input) => (input.confirm === true && lost++ === 0 ? LOST : settle(input)) });
    const form = await openForm();
    await writeOff(form, '40.00');
    await userEvent.click(within(form).getByRole('button', { name: 'Begleichen' }));
    expect(await within(form).findByText(/Die Begleichung ist nicht verbucht/)).toBeInTheDocument();
    expect(form.contains(document.activeElement)).toBe(true);
    await userEvent.click(within(form).getByRole('button', { name: 'Vorschau' }));
    await waitFor(() => expect(within(form).getByRole('button', { name: 'Begleichen' })).toBeEnabled());
    await userEvent.click(within(form).getByRole('button', { name: 'Begleichen' }));
    await waitFor(() => expect(state.moves).toHaveLength(1));
    const confirms = sent().filter((i) => i.confirm === true);
    expect(confirms).toHaveLength(2);
    expect(confirms[1].idempotencyKey).toBe(confirms[0].idempotencyKey);
  });

  it('a refusal appears with the figures as they are now: title, amount and list, and no old preview', async () => {
    const { state, canned } = book();
    const settle = canned.payroll_claim_settle as (input: Record<string, unknown>) => RestResponse;
    show({ ...canned, payroll_claim_settle: (input) => (input.confirm === true ? refuse('settle_exceeds_open') : settle(input)) });
    const form = await openForm();
    expect(screen.getByRole('dialog', { name: 'Petra Beispiel, Forderung CHF 260.00' })).toBe(form);
    await writeOff(form, '260.00');
    // Somebody else settles most of it meanwhile.
    state.open = 3000;
    await userEvent.click(within(form).getByRole('button', { name: 'Begleichen' }));
    expect(await within(form).findByText('Der Betrag ist höher als die offene Forderung.')).toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Petra Beispiel, Forderung CHF 30.00' })).toBe(form);
    expect(within(form).queryByText('Danach offen')).toBeNull();
    expect(screen.getAllByRole('table', { hidden: true })).toHaveLength(1);
    expect(screen.getByRole('rowheader', { name: 'Petra Beispiel', hidden: true }).closest('tr')).toHaveTextContent('CHF 30.00');
  });

  it('the same act keeps its key when the date changes: lost answer, failed read, reopened, another date', async () => {
    const { state, canned } = book();
    const { sent } = show(canned);
    let form = await openForm();
    await writeOff(form, '40.00');
    state.lose = true;
    state.down = true;
    await userEvent.click(within(form).getByRole('button', { name: 'Begleichen' }));
    await within(form).findByRole('alert');
    await userEvent.click(within(form).getByRole('button', { name: 'Schliessen' }));
    state.down = false;
    await userEvent.click(await screen.findByRole('button', { name: 'Erneut versuchen' }));
    await screen.findByText('CHF 220.00');
    const first = sent().at(-1) as Record<string, unknown>;
    form = await openForm();
    await userEvent.click(within(form).getByRole('combobox', { name: 'Wie' }));
    await userEvent.click(screen.getByRole('option', { name: 'Abschreiben' }));
    const date = within(form).getByRole('textbox', { name: 'Datum' });
    await userEvent.clear(date);
    await userEvent.type(date, '30.11.2026{Tab}');
    const amount = within(form).getByLabelText('Betrag (CHF)');
    await userEvent.clear(amount);
    await userEvent.type(amount, '40.00');
    await userEvent.type(within(form).getByLabelText('Grund'), 'Kulanz');
    await userEvent.click(within(form).getByRole('button', { name: 'Vorschau' }));
    expect(await within(form).findByText('Diese Begleichung war schon verbucht.')).toBeInTheDocument();
    const again = sent().at(-1) as Record<string, unknown>;
    expect(again.date).toBe('2026-11-30');
    expect(again.date).not.toBe(first.date);
    expect(again.idempotencyKey).toBe(first.idempotencyKey);
    expect(within(form).getByRole('button', { name: 'Begleichen' })).toBeDisabled();
    expect(state.moves).toHaveLength(1);
  });

  it('an older identical write-off is not taken for the lost one', async () => {
    const { state, canned } = book();
    const old = { moveId: 'm_old', kind: 'written_off', amountMinor: 4000, entryId: 'je_old' };
    state.moves.push(old);
    const settle = canned.payroll_claim_settle as (input: Record<string, unknown>) => RestResponse;
    const { onSettled } = show({ ...canned, payroll_claim_settle: (input) => (input.confirm === true ? LOST : settle(input)) }, { claims: [{ ...CLAIM, moves: [old] }] });
    const form = await openForm();
    await writeOff(form, '40.00');
    await userEvent.click(within(form).getByRole('button', { name: 'Begleichen' }));
    expect(await within(form).findByText(/Die Begleichung ist nicht verbucht/)).toBeInTheDocument();
    expect(onSettled).not.toHaveBeenCalled();
  });

  it('an answer that repeats an act already on the claim says so and closes nothing', async () => {
    const { state, canned } = book();
    const settle = canned.payroll_claim_settle as (input: Record<string, unknown>) => RestResponse;
    const old = { moveId: 'm_old', kind: 'written_off', amountMinor: 4000, entryId: 'je_old' };
    state.moves.push(old);
    const { onSettled } = show({ ...canned, payroll_claim_settle: (input) => (input.confirm === true ? ok({ moveId: 'm_old' }) : settle(input)) }, { claims: [{ ...CLAIM, moves: [old] }] });
    const form = await openForm();
    await writeOff(form, '40.00');
    await userEvent.click(within(form).getByRole('button', { name: 'Begleichen' }));
    expect(await within(form).findByText('Diese Begleichung war schon verbucht.')).toBeInTheDocument();
    expect(onSettled).not.toHaveBeenCalled();
  });

  it('a preview made before somebody else settled is not booked: the refusal comes with the fresh figures', async () => {
    const { state, canned } = book();
    const { sent } = show(canned);
    const form = await openForm();
    await writeOff(form, '40.00');
    state.open = 22000;
    await userEvent.click(within(form).getByRole('button', { name: 'Begleichen' }));
    expect(await within(form).findByText('Die offene Forderung hat sich geändert.')).toBeInTheDocument();
    expect(state.moves).toHaveLength(0);
    expect(sent().at(-1)).toMatchObject({ confirm: true, expectOpenMinor: 26000 });
    expect(screen.getByRole('dialog', { name: 'Petra Beispiel, Forderung CHF 220.00' })).toBe(form);
    expect(within(form).queryByText('Danach offen')).toBeNull();
    await userEvent.click(within(form).getByRole('button', { name: 'Vorschau' }));
    await waitFor(() => expect(within(form).getByRole('button', { name: 'Begleichen' })).toBeEnabled());
    await userEvent.click(within(form).getByRole('button', { name: 'Begleichen' }));
    await waitFor(() => expect(state.moves).toHaveLength(1));
    expect(sent().at(-1)).toMatchObject({ confirm: true, expectOpenMinor: 22000 });
  });

  it('a preview on another open amount reads the claims again: title and list follow, the amount stays the previewed one', async () => {
    const { state, canned } = book();
    // A write-off was reversed elsewhere: the page still says 50.00, 100.00 is open.
    state.open = 10000;
    const { sent } = show(canned, { claims: [{ ...CLAIM, openMinor: 5000 }] });
    const form = await openForm();
    expect(screen.getByRole('dialog', { name: 'Petra Beispiel, Forderung CHF 50.00' })).toBe(form);
    await userEvent.click(within(form).getByRole('combobox', { name: 'Wie' }));
    await userEvent.click(screen.getByRole('option', { name: 'Abschreiben' }));
    await userEvent.type(within(form).getByLabelText('Grund'), 'Kulanz');
    await userEvent.click(within(form).getByRole('button', { name: 'Vorschau' }));
    await waitFor(() => expect(within(form).getByRole('button', { name: 'Begleichen' })).toBeEnabled());
    expect(screen.getByRole('dialog', { name: 'Petra Beispiel, Forderung CHF 100.00' })).toBe(form);
    expect(within(form).getByText('Danach offen').parentElement).toHaveTextContent('CHF 50.00');
    expect(within(form).getByLabelText('Betrag (CHF)')).toHaveValue('50.00');
    await userEvent.click(within(form).getByRole('button', { name: 'Begleichen' }));
    await waitFor(() => expect(state.moves).toHaveLength(1));
    expect(sent().at(-1)).toMatchObject({ amountMinor: 5000, expectOpenMinor: 10000 });
  });

  it('a preview on another open amount whose fresh read fails shows no figure and books nothing', async () => {
    const { state, canned } = book();
    state.open = 10000;
    state.down = true;
    show(canned, { claims: [{ ...CLAIM, openMinor: 5000 }] });
    const form = await openForm();
    await typeWriteOff(form, '40.00', 'Kulanz');
    expect(await within(form).findByText('Die Forderungen konnten nicht geladen werden.')).toBeInTheDocument();
    expect(within(form).queryByText('Danach offen')).toBeNull();
    expect(within(form).getByRole('button', { name: 'Begleichen' })).toBeDisabled();
  });

  it('closing the form reads the claims again before the next act', async () => {
    const { state, canned } = book();
    const { asked } = show(canned);
    const form = await openForm();
    state.open = 9000;
    await userEvent.click(within(form).getByRole('button', { name: 'Schliessen' }));
    expect(await screen.findByText('CHF 90.00')).toBeInTheDocument();
    expect(asked.filter((a) => a.action === 'list_payroll_net_claims')).toHaveLength(1);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Forderung von Petra Beispiel begleichen' })).toHaveFocus());
  });

  it('a write-off shows its date and the accounts by number and name, and books on the chosen date', async () => {
    const { canned } = book();
    const chart = [{ ...ACCOUNT, number: '1140', name: 'Vorschüsse' }, { ...ACCOUNT, id: 'acc_loss', number: '5800', name: 'Übrige Personalkosten' }];
    const { sent } = show({ ...canned, settings_get: ok({ setting: { value: '1140' } }), list_accounts: ok({ accounts: chart }) });
    const form = await openForm();
    await writeOff(form, '40.00');
    const today = String(sent()[0].date);
    expect(today).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const date = within(form).getByRole('textbox', { name: 'Datum' });
    await userEvent.clear(date);
    await userEvent.type(date, '30.11.2026{Tab}');
    // The preview is still the one of the first date: it cannot be booked for another.
    expect(within(form).getByRole('button', { name: 'Begleichen' })).toBeDisabled();
    await userEvent.click(within(form).getByRole('button', { name: 'Vorschau' }));
    await waitFor(() => expect(within(form).getByRole('button', { name: 'Begleichen' })).toBeEnabled());
    expect(await within(form).findByRole('rowheader', { name: '5800 Übrige Personalkosten' })).toBeInTheDocument();
    expect(within(form).getByRole('rowheader', { name: '1140 Vorschüsse' })).toBeInTheDocument();
    await userEvent.click(within(form).getByRole('button', { name: 'Begleichen' }));
    await waitFor(() => expect(sent().at(-1)).toMatchObject({ confirm: true, date: '2026-11-30' }));
  });

  it('a claim that stands on an earlier advance account looks for its repayment there (Lohn L4, R-L89)', async () => {
    expect(asClaim({ claimId: 'ncl_1' }).accountNumber).toBeNull();
    const { claimMonth, ...rest } = CLAIM;
    const claim = asClaim({ ...rest, claimMonth, accountNumbers: ['1140'] });
    const chart = [added('acc_new', '1145', 'Vorschüsse neu'), added('acc_old', '1140', 'Vorschüsse')];
    const { asked } = show({ settings_get: ok({ setting: { value: '1145' } }), list_accounts: ok({ accounts: chart }) }, { claims: [claim] });
    await openForm();
    await waitFor(() => expect(asked.filter((a) => a.action === 'general_ledger').map((a) => a.input.accountId)).toEqual(['acc_old']));
  });

  it('a settled claim whose accounts stand apart names the transfer to book, not «Beglichen» (Lohn L4, R-L95)', async () => {
    const claim = asClaim({
      claimId: 'ncl_1', employeeId: 'emp_1', claimMonth: '2026-07', claimedMinor: 8000, openMinor: 0, owedMinor: 0, moves: [],
      warnings: [{ code: 'claim_accounts_apart', rfReference: 'RF00MUSTER', transfer: { debitAccountNumber: '1140', creditAccountNumber: '1145', amountMinor: 8000 } }],
    });
    show({}, { claims: [claim] });
    expect(await screen.findByText('Umbuchen: 1140 an 1145, CHF 80.00, Referenz RF00MUSTER')).toBeInTheDocument();
    expect(screen.queryByText('Beglichen')).toBeNull();
  });

  it('what the company owes the person is named, not «Beglichen»', async () => {
    show({}, { claims: [{ ...CLAIM, claimedMinor: 10000, openMinor: 0, owedMinor: 20000 }] });
    expect(await screen.findByText('Firma schuldet CHF 200.00')).toBeInTheDocument();
    expect(screen.queryByText('Beglichen')).toBeNull();
  });

  it('an entry the engine would refuse is not offered, a partly used one offers what is left', async () => {
    const lines = [
      { entryId: 'je_back', date: '2026-11-03', description: 'Rückzahlung', debitMinor: 0, creditMinor: 20000 },
      { entryId: 'je_reversed', date: '2026-11-04', description: 'Falsch gebucht', debitMinor: 0, creditMinor: 3300 },
    ];
    show({ general_ledger: ok({ lines }) }, { left: { je_back: 7000, je_reversed: null } });
    const form = await openForm();
    const entry = within(form).getByRole('combobox', { name: 'Buchung' });
    await waitFor(() => expect(entry).toBeEnabled());
    await userEvent.click(entry);
    expect(screen.getAllByRole('option')).toHaveLength(1);
    await userEvent.click(screen.getByRole('option', { name: /Rückzahlung/ }));
    expect(within(form).getByLabelText('Betrag (CHF)')).toHaveValue('70.00');
  });

  it('«none yet» is said only when the entries were read: loading, a failed read and a missing right say what they are', async () => {
    let answer: (r: RestResponse) => void = () => undefined;
    const slow = new Promise<RestResponse>((resolve) => { answer = resolve; });
    let slowReads = 0;
    const cases: Array<[Canned, string]> = [
      [{ general_ledger: (() => { slowReads += 1; return slow; }) as unknown as RestResponse }, 'Wird geladen'],
      [{ general_ledger: LOST }, 'Buchungen nicht geladen'],
      [{ general_ledger: refuse('permission_denied') }, 'Dir fehlt das Recht, Buchungen zu sehen'],
      [{ list_accounts: refuse('permission_denied') }, 'Dir fehlt das Recht, Buchungen zu sehen'],
      [{ get_entry: LOST }, 'Buchungen nicht geladen'],
      [{ general_ledger: ok({ lines: [] }) }, 'Noch keine Rückzahlung verbucht'],
    ];
    for (const [canned, words] of cases) {
      const { view } = show(canned);
      const form = await openForm();
      await waitFor(() => expect(within(form).getByRole('combobox', { name: 'Buchung' })).toHaveTextContent(words));
      if (words === 'Wird geladen') expect(slowReads).toBeGreaterThan(0);
      view.unmount();
    }
    answer(ok({ lines: [] }));
  });

  it('the keyboard stays in the form: at the preview, at the question for the payer, and with the claims once settled', async () => {
    const { state, canned } = book();
    const settle = canned.payroll_claim_settle as (input: Record<string, unknown>) => RestResponse;
    show({ ...canned, payroll_claim_settle: (input) => (input.payerConfirmed !== true ? refuse('claim_payer_unconfirmed') : settle(input)) }, { left: { je_back: 26000, jl_1: null } });
    const form = await openForm();
    const entry = within(form).getByRole('combobox', { name: 'Buchung' });
    await waitFor(() => expect(entry).toBeEnabled());
    await userEvent.click(entry);
    await userEvent.click(screen.getByRole('option', { name: /Rückzahlung/ }));
    const preview = within(form).getByRole('button', { name: 'Vorschau' });
    preview.focus();
    await userEvent.keyboard('{Enter}');
    expect(await within(form).findByRole('checkbox')).toHaveFocus();
    await userEvent.keyboard(' ');
    await userEvent.type(within(form).getByLabelText('Grund'), 'Bar');
    preview.focus();
    await userEvent.keyboard('{Enter}');
    await within(form).findByText('Danach offen');
    expect(preview).toHaveFocus();
    within(form).getByRole('button', { name: 'Begleichen' }).focus();
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(state.open).toBe(0);
    expect(await screen.findByText('Beglichen')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('group', { name: 'Forderungen' })).toHaveFocus());
  });
});
