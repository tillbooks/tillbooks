/**
 * The two picks of 26.12.2026 for the opened row of Kreditoren: `payables.row_acts = run_and_menu` («Two lines, and three
 * dots on the row») and `payables.row_states = state_line` («One state line, then your lines»). What stands behind the dots
 * for each state of a bill, what each entry sends, and what each state line says before and after its press.
 *
 * The engine is the stand-in of `testKit`; what the real one does with these requests is asserted in `test/purchase/`.
 */
import { describe, it, expect } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { billWith, caps, credit, engine, findBillRow, listFixture, ok, openLines, reject, renderBills, writesOf, type Call, type Handler } from './testKit';
import type { VendorBill } from './model';
import { billState, parseRuns, rowActs } from './billRow';

const LINES = { 'payables.row_open': 'lines' };
/** The book's settings: a hold asks nothing, and the three acts a company switches on are on. */
const BOOK: Record<string, string> = { 'bills.hold_reason': 'none', 'bills.correct_booked': 'booking_day', 'bills.due_change': 'free', 'bills.parts': 'on', 'bills.hold_stops': 'all', 'audit.ask_reason': 'never' };
const book = (over: Record<string, string> = {}): Handler => (input) => ok({ setting: { key: input.key, value: { ...BOOK, ...over }[input.key as string] ?? null } });
const MEMBERS = ok({ members: [{ id: 'm1', userId: 'user_marta', displayName: 'Marta Keller', name: 'Marta Keller', email: 'marta@example.ch', role: 'owner', status: 'active' }] });
/** What the engine offers on an open bill of such a book. */
const OPEN = { canCorrect: true, dueChange: 'free', partsChange: true };
const HELD = { holdReason: 'Gesperrt', holdReasonGiven: false, heldBy: 'user_marta', heldAt: '2026-07-01T08:00:00Z', dueChange: 'free' };
const RUN = { batches: [{ id: 'batch_1', status: 'draft', executionDate: '2026-07-20', createdBy: 'user_marta', items: [{ vendorBillId: 'vbill_3', executionDate: '2026-07-20', amountMinor: 108100, currency: 'CHF' }] }] };

/** The bill WA-4471 with `extra`, in a book with `settings`; a second read of the list can answer another bill. */
function setup(extra: Record<string, unknown>, more: Record<string, Handler> = {}, options: { settings?: Record<string, string>; can?: (cap: string) => boolean; prefs?: Record<string, string> } = {}) {
  const e = engine(billWith('vbill_3', extra));
  const seat = options.can === undefined ? undefined : { ...caps('u1'), can: options.can };
  const calls = renderBills({ ...e.canned, settings_get: book(options.settings), list_members: MEMBERS, ...more }, '/bills', seat, { ...LINES, ...options.prefs });
  return { e, calls };
}
/** A list that changes to `after` once `verb` went through, as the engine's own answer would. */
function turning(before: Record<string, unknown>, verb: string, after: Record<string, unknown>, answer: Record<string, unknown> = {}): Record<string, Handler> {
  let done = false;
  const now = () => billWith('vbill_3', done ? after : before);
  return {
    list_vendor_bills: () => ok(now()),
    get_vendor_bill: () => ok({ vendorBill: now().bills.find((b) => b.id === 'vbill_3') }),
    [verb]: () => {
      done = true;
      return ok(answer);
    },
  };
}
async function openMenu(ref: string): Promise<string[]> {
  const row = await findBillRow(ref);
  await userEvent.click(within(row).getByRole('button', { name: `Aktionen für ${ref}` }));
  return (await screen.findAllByRole('menuitem')).map((el) => el.querySelector('span')?.textContent || el.textContent || '');
}
const choose = async (ref: string, name: string) => {
  await openMenu(ref);
  await userEvent.click(screen.getByRole('menuitem', { name: new RegExp(`^${name}`) }));
};
const lineOf = (lines: HTMLElement, what: string) => {
  const el = [...lines.querySelectorAll<HTMLElement>('.row-line')].find((l) => l.querySelector('.row-line-what')?.textContent === what);
  if (el === undefined) throw new Error(`no line ${what}`);
  return el;
};
const whats = (lines: HTMLElement) => [...lines.querySelectorAll('.row-line-what')].map((el) => el.textContent).filter((x) => x !== '');
const holds = (calls: Call[]) => writesOf(calls, 'set_vendor_bill_hold');

const bill = (extra: Partial<VendorBill>): VendorBill => ({ ...(listFixture.bills.find((b) => b.id === 'vbill_3') as unknown as VendorBill), ...extra });
const ALL = { canPost: true, canPay: true };
const ON = { correct: true, due: true, parts: true };
const acts = (b: VendorBill, rights = ALL, rules = ON) => rowActs(b, rights, rules).map((i) => (i.cause === undefined ? i.act : `${i.act}!`));

describe('what stands behind the dots, by state', () => {
  it('open: the six acts in the drawn order', () => {
    expect(acts(bill({ canCorrect: true, dueChange: 'free', partsChange: true }))).toEqual(['edit', 'hold', 'due', 'parts', 'fix', 'credit']);
  });
  it('an act the company did not switch on is absent, not off', () => {
    expect(acts(bill({}), ALL, { correct: false, due: false, parts: false })).toEqual(['edit', 'hold', 'credit']);
  });
  it('held, draft, in a run, discarded', () => {
    expect(acts(bill({ holdReason: 'x', dueChange: 'free' }))).toEqual(['payover', 'edit', 'due', 'credit']);
    expect(acts(bill({ status: 'draft', openMinor: 0 }))).toEqual(['edit', 'discard']);
    expect(acts(bill({ liveBatchId: 'batch_1' }))).toEqual(['edit', 'run']);
    expect(acts(bill({ status: 'void', entryId: null, openMinor: 0 }))).toEqual([]);
  });
  it('paid: what waits stays in its place, off, with its cause', () => {
    expect(rowActs(bill({ openMinor: 0, paidMinor: 108100 }), ALL, ON).filter((i) => i.cause !== undefined)).toEqual([
      { act: 'hold', label: 'bills.panel.hold', cause: 'bills.lines.nothingOpen' },
      { act: 'due', label: 'bills.panel.changeDue', cause: 'bills.lines.nothingOpen' },
      { act: 'parts', label: 'bills.parts.title', cause: 'bills.lines.nothingOpen' },
      { act: 'fix', label: 'bills.panel.correct', cause: 'bills.act.fixPaid' },
    ]);
  });
  it('a missing right wins over every other cause: pay for the hold, post for the rest', () => {
    const open = bill({ canCorrect: true, dueChange: 'free', partsChange: true });
    expect(acts(open, { canPost: true, canPay: false })).toEqual(['edit', 'hold!', 'due', 'parts', 'fix', 'credit']);
    expect(acts(open, { canPost: false, canPay: true })).toEqual(['edit!', 'hold', 'due!', 'parts!', 'fix!', 'credit!']);
  });
  it('a run counts before a hold, and only live runs are read', () => {
    expect(billState(bill({ liveBatchId: 'batch_1', holdReason: 'x' }))).toBe('run');
    expect(parseRuns({ batches: [{ ...RUN.batches[0], status: 'discarded' }] }).size).toBe(0);
    expect(parseRuns(RUN).get('vbill_3')).toMatchObject({ id: 'batch_1', date: '2026-07-20', amountMinor: 108100, createdBy: 'user_marta' });
  });
});

describe('the dots and the line «Zahlungslauf»', () => {
  it('an open bill: Zahlung, Zahlungslauf, Beleg; no pencil and no menu among the lines', async () => {
    setup(OPEN);
    const lines = await openLines('WA-4471');
    await waitFor(() => expect(whats(lines)).toEqual(['Zahlung', 'Zahlungslauf', 'Beleg']));
    expect(within(lineOf(lines, 'Zahlungslauf')).getByRole('button', { name: 'Einplanen' })).toBeEnabled();
    expect(within(lines).queryByRole('button', { name: 'Bearbeiten' })).toBeNull();
    expect(lines.querySelector('.bill-lines-more')).toBeNull();
  });

  it('the menu has the six words, and a press on the dots opens the row', async () => {
    setup(OPEN);
    await findBillRow('WA-4471');
    await waitFor(async () => {
      await userEvent.keyboard('{Escape}');
      expect(await openMenu('WA-4471')).toEqual(['Bearbeiten', 'Sperren', 'Fälligkeit ändern', 'In Teilen zahlen', 'Korrigieren', 'Gutschrift erfassen']);
    });
    expect(document.querySelector('.bill-lines')).not.toBeNull();
  });

  it('«Sperren» holds at once, without a reason', async () => {
    const { calls } = setup(OPEN, { set_vendor_bill_hold: ok({ vendorBillId: 'vbill_3' }) });
    await choose('WA-4471', 'Sperren');
    await waitFor(() => expect(holds(calls)).toHaveLength(1));
    expect(holds(calls)[0]).toMatchObject({ vendorBillId: 'vbill_3', hold: true });
    expect(holds(calls)[0]).not.toHaveProperty('reason');
  });

  it('`bills.hold_reason = typed` asks for the reason first', async () => {
    const { calls } = setup(OPEN, { set_vendor_bill_hold: ok({ vendorBillId: 'vbill_3' }) }, { settings: { 'bills.hold_reason': 'typed' } });
    const lines = await openLines('WA-4471');
    await choose('WA-4471', 'Sperren');
    await userEvent.type(await within(lines).findByRole('textbox', { name: 'Grund der Sperre' }), 'Menge falsch{Enter}');
    await waitFor(() => expect(holds(calls)).toHaveLength(1));
    expect(holds(calls)[0]).toMatchObject({ hold: true, reason: 'Menge falsch' });
  });

  it('«Fälligkeit ändern» stores the chosen day once and offers the old one back', async () => {
    const { calls } = setup(OPEN, { change_vendor_bill_due_date: ok({ vendorBillId: 'vbill_3' }) });
    const was = listFixture.bills.find((b) => b.id === 'vbill_3')!.dueDate as string;
    const lines = await openLines('WA-4471');
    await choose('WA-4471', 'Fälligkeit ändern');
    const day = await within(lines).findByLabelText('Neue Fälligkeit');
    await userEvent.clear(day);
    await userEvent.type(day, '20.08.2026{Enter}');
    await waitFor(() => expect(writesOf(calls, 'change_vendor_bill_due_date')).toHaveLength(1));
    expect(writesOf(calls, 'change_vendor_bill_due_date')[0]).toMatchObject({ vendorBillId: 'vbill_3', dueDate: '2026-08-20' });
    await userEvent.click(await screen.findByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(writesOf(calls, 'change_vendor_bill_due_date')).toHaveLength(2));
    expect(writesOf(calls, 'change_vendor_bill_due_date')[1]).toMatchObject({ dueDate: was });
  });

  it('without the right to pay the hold is off with its cause, and sends nothing', async () => {
    const { calls } = setup(OPEN, { set_vendor_bill_hold: ok({}) }, { can: (cap) => cap !== 'pay' });
    const lines = await openLines('WA-4471');
    await openMenu('WA-4471');
    const hold = screen.getByRole('menuitem', { name: /^Sperren/ });
    expect(hold).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(hold);
    expect(within(lines).getByRole('button', { name: 'Einplanen' })).toHaveAttribute('aria-disabled', 'true');
    expect(within(lines).getByRole('button', { name: 'Zahlung buchen' })).toHaveAttribute('aria-disabled', 'true');
    expect(holds(calls)).toEqual([]);
  });
});

describe('the state lines', () => {
  it('a hold: who and since when, no payment; «Aufheben» frees it and the line says so with the way back', async () => {
    const { calls } = setup({}, turning(HELD, 'set_vendor_bill_hold', OPEN));
    const lines = await openLines('WA-4471');
    const hold = lineOf(lines, 'Sperre');
    await waitFor(() => expect(hold).toHaveTextContent('Marta Keller'));
    expect(hold).toHaveTextContent('01.07.2026');
    expect(hold).not.toHaveTextContent('Gesperrt');
    expect(whats(lines)).toEqual(['Sperre', 'Beleg']);
    await userEvent.click(within(hold).getByRole('button', { name: 'Aufheben' }));
    await waitFor(() => expect(lineOf(lines, 'Sperre')).toHaveTextContent('aufgehoben'));
    expect(holds(calls)[0]).toMatchObject({ hold: false });
    await waitFor(() => expect(whats(lines)).toEqual(['Sperre', 'Zahlung', 'Zahlungslauf', 'Beleg']));
    await userEvent.click(within(lineOf(lines, 'Sperre')).getByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(holds(calls)).toHaveLength(2));
    expect(holds(calls)[1]).toMatchObject({ hold: true });
    expect(holds(calls)[1]).not.toHaveProperty('reason');
    expect(holds(calls)[1]!.idempotencyKey).not.toBe(holds(calls)[0]!.idempotencyKey);
  });

  it('a hold with a reason comes back with it', async () => {
    const { calls } = setup({}, turning({ ...HELD, holdReason: 'Menge falsch', holdReasonGiven: undefined }, 'set_vendor_bill_hold', OPEN));
    const lines = await openLines('WA-4471');
    await waitFor(() => expect(lineOf(lines, 'Sperre')).toHaveTextContent('Marta Keller: Menge falsch'));
    await userEvent.click(within(lines).getByRole('button', { name: 'Aufheben' }));
    await userEvent.click(await within(lines).findByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(holds(calls)[1]).toMatchObject({ hold: true, reason: 'Menge falsch' }));
  });

  it('«Trotzdem zahlen» pays past the hold, and only then: preview and booking carry `overrideHold`', async () => {
    const { calls } = setup(HELD);
    const lines = await openLines('WA-4471');
    expect(within(lines).queryByLabelText('Betrag CHF')).toBeNull();
    await choose('WA-4471', 'Trotzdem zahlen');
    const pay = await within(lines).findByRole('button', { name: 'Trotzdem zahlen' });
    await waitFor(() => expect(pay).toBeEnabled());
    expect(writesOf(calls, 'preview_payment').at(-1)).toMatchObject({ overrideHold: true });
    await userEvent.click(pay);
    await waitFor(() => expect(writesOf(calls, 'record_payment')).toHaveLength(1));
    expect(writesOf(calls, 'record_payment')[0]).toMatchObject({ overrideHold: true, direction: 'outgoing' });
    expect(await within(lines).findByText('gebucht, trotz Sperre')).toBeInTheDocument();
  });

  it('a payment of an open bill never carries `overrideHold`', async () => {
    const { calls } = setup(OPEN);
    const lines = await openLines('WA-4471');
    const pay = within(lines).getByRole('button', { name: 'Zahlung buchen' });
    await waitFor(() => expect(pay).toBeEnabled());
    await userEvent.click(pay);
    await waitFor(() => expect(writesOf(calls, 'record_payment')).toHaveLength(1));
    expect(writesOf(calls, 'record_payment')[0]).not.toHaveProperty('overrideHold');
    expect(writesOf(calls, 'preview_payment').some((p) => 'overrideHold' in p)).toBe(false);
  });

  it('a draft run: its day and maker; «Herausnehmen» takes the bill out, with no way back into it', async () => {
    const inRun = { liveBatchId: 'batch_1' };
    const { calls } = setup({}, { ...turning(inRun, 'remove_payment_batch_item', OPEN), list_payment_batches: ok(RUN) });
    const lines = await openLines('WA-4471');
    await waitFor(() => expect(lineOf(lines, 'Zahlungslauf')).toHaveTextContent('von Marta Keller'));
    expect(lineOf(lines, 'Zahlungslauf')).toHaveTextContent('20.07.2026');
    expect(whats(lines)).toEqual(['Zahlungslauf', 'Beleg']);
    expect(writesOf(calls, 'list_payment_batches')).toHaveLength(1);
    await userEvent.click(within(lines).getByRole('button', { name: 'Herausnehmen' }));
    await waitFor(() => expect(writesOf(calls, 'remove_payment_batch_item')).toHaveLength(1));
    expect(writesOf(calls, 'remove_payment_batch_item')[0]).toMatchObject({ batchId: 'batch_1', vendorBillId: 'vbill_3' });
    expect(await within(lines).findByText('herausgenommen')).toBeInTheDocument();
    expect(await within(lines).findByRole('button', { name: 'Einplanen' })).toBeInTheDocument();
    expect(within(lines).queryByRole('button', { name: 'Rückgängig' })).toBeNull();
  });

  it('a run with its file made is left on its own page', async () => {
    setup({ liveBatchId: 'batch_1' }, { list_payment_batches: ok({ batches: [{ ...RUN.batches[0], status: 'generated' }] }) });
    const lines = await openLines('WA-4471');
    expect(await within(lines).findByRole('button', { name: 'Zahlungslauf öffnen' })).toBeInTheDocument();
    expect(within(lines).queryByRole('button', { name: 'Herausnehmen' })).toBeNull();
  });

  const DRAFT = { status: 'draft', displayStatus: 'draft', entryId: null, entryNumber: null, openMinor: 0, paidMinor: 0, lineCount: 2, createdBy: 'user_marta', approvalFingerprint: 'fp_1' };
  it('a draft: «Buchen» books what is on screen; «Rückgängig» corrects it where the company allows that', async () => {
    const { calls } = setup({}, { ...turning(DRAFT, 'post_vendor_bill', OPEN), correct_vendor_bill: reject({ error: 'period_locked' }) });
    const lines = await openLines('WA-4471');
    await waitFor(() => expect(lineOf(lines, 'Entwurf')).toHaveTextContent('2 Positionen, erfasst von Marta Keller'));
    await userEvent.click(within(lines).getByRole('button', { name: 'Buchen' }));
    await waitFor(() => expect(writesOf(calls, 'post_vendor_bill')).toHaveLength(1));
    expect(writesOf(calls, 'post_vendor_bill')[0]).toMatchObject({ vendorBillId: 'vbill_3', expectedFingerprint: 'fp_1' });
    await waitFor(() => expect(lineOf(lines, 'Rechnung')).toHaveTextContent('gebucht'));
    await waitFor(() => expect(whats(lines)).toContain('Zahlung'));
    await userEvent.click(within(lineOf(lines, 'Rechnung')).getByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(writesOf(calls, 'correct_vendor_bill')).toHaveLength(1));
    // Refused: the line stays, and the refusal stands with «Neu laden».
    expect(await within(lines).findByRole('button', { name: 'Neu laden' })).toBeInTheDocument();
    expect(lineOf(lines, 'Rechnung')).toHaveTextContent('gebucht');
  });

  it('no «Rückgängig» after «Buchen» where the company has no correction', async () => {
    setup({}, turning(DRAFT, 'post_vendor_bill', {}), { settings: { 'bills.correct_booked': 'off' } });
    const lines = await openLines('WA-4471');
    await userEvent.click(within(lines).getByRole('button', { name: 'Buchen' }));
    await waitFor(() => expect(lineOf(lines, 'Rechnung')).toHaveTextContent('gebucht'));
    expect(within(lines).queryByRole('button', { name: 'Rückgängig' })).toBeNull();
  });

  it('«Verwerfen» leaves one line', async () => {
    const { calls } = setup({}, turning(DRAFT, 'void_vendor_bill', { ...DRAFT, status: 'void', displayStatus: 'void' }));
    const lines = await openLines('WA-4471');
    await choose('WA-4471', 'Verwerfen');
    await waitFor(() => expect(writesOf(calls, 'void_vendor_bill')).toHaveLength(1));
    await waitFor(() => expect(lines).toHaveTextContent('verworfen'));
    expect(whats(lines)).toEqual(['Entwurf']);
  });

  it('a bill held since it was shown: nothing is booked, the lines stay, «Neu laden» reads it again', async () => {
    const { e, calls } = setup(OPEN);
    const lines = await openLines('WA-4471');
    const pay = within(lines).getByRole('button', { name: 'Zahlung buchen' });
    await waitFor(() => expect(pay).toBeEnabled());
    e.state.now = { ...(listFixture.bills.find((b) => b.id === 'vbill_3') as Record<string, unknown>), ...HELD };
    await userEvent.click(pay);
    expect(await within(lines).findByText('Nichts gebucht. Die Rechnung ist inzwischen gesperrt.')).toBeInTheDocument();
    expect(writesOf(calls, 'record_payment')).toEqual([]);
    await userEvent.click(within(lines).getByRole('button', { name: 'Neu laden' }));
    await waitFor(() => expect(within(lines).queryByText(/Nichts gebucht/)).toBeNull());
  });

  it('a bill in euro: the typed rate reaches the preview and the booking', async () => {
    const preview: Handler = (input) => ok({ currency: 'EUR', amountMinor: input.amountMinor, onAccountMinor: 0, rows: [{ targetKind: 'vendor_bill', targetId: 'vbill_3', skontoVatMinor: 0, resultingOpenMinor: 0 }], legs: [], fx: { rate: (input.fxRate as string) ?? '0.94', baseCurrency: 'CHF', baseAmountMinor: 101614, realisedDiffMinor: 924 }, error: null });
    const { calls } = setup({ ...OPEN, currency: 'EUR', fxRate: '0.93' }, { preview_payment: preview, list_bank_accounts: ok({ bankAccounts: [{ id: 'ba_1', ledgerAccountId: 'acc_2', currency: 'EUR' }] }) });
    const lines = await openLines('WA-4471');
    const rate = await within(lines).findByLabelText('Kurs');
    await waitFor(() => expect(rate).toHaveValue('0.9400'));
    expect(writesOf(calls, 'preview_payment')[0]).not.toHaveProperty('fxRate');
    expect(await within(lines).findByText('Kursverlust, gebucht zu 0.9300')).toBeInTheDocument();
    await userEvent.clear(rate);
    await userEvent.type(rate, '0,9412');
    await waitFor(() => expect(writesOf(calls, 'preview_payment').at(-1)).toMatchObject({ fxRate: '0.9412' }));
    const pay = within(lines).getByRole('button', { name: 'Zahlung buchen' });
    await waitFor(() => expect(pay).toBeEnabled());
    await userEvent.click(pay);
    await waitFor(() => expect(writesOf(calls, 'record_payment')).toHaveLength(1));
    expect(writesOf(calls, 'record_payment')[0]).toMatchObject({ fxRate: '0.9412', currency: 'EUR' });
  });

  it('a credit note waits while the bill is held, unless the hold stops only money going out', async () => {
    const credits = { list_vendor_credits: ok({ credits: [credit()], total: 1 }) };
    setup(HELD, credits, { settings: { 'bills.hold_stops': 'payment' } });
    const lines = await openLines('WA-4471');
    expect(await within(lines).findByRole('button', { name: /verrechnen/i })).toBeEnabled();
  });
});

describe('the settings of the two picks', () => {
  it('`document_line` and `panel` keep what shipped before; the gear offers both only for lines', async () => {
    setup(OPEN, {}, { prefs: { 'payables.row_acts': 'document_line', 'payables.row_states': 'panel' } });
    const lines = await openLines('WA-4471');
    expect(within(lines).getByRole('button', { name: 'Bearbeiten' })).toBeInTheDocument();
    expect(within(await findBillRow('WA-4471')).queryByRole('button', { name: /^Aktionen für/ })).toBeNull();
    expect(whats(lines)).toEqual(['Zahlung', 'Beleg']);
  });
});
