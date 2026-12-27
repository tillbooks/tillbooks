/**
 * The money repairs of the opened row of Kreditoren (critic, 27.12.2026): a written-off bill of the cutover is no draft, one
 * lift takes one hold, a lost answer never books twice nor says «nichts geändert», a press past a hold passes only the hold
 * it was shown, and money that was parked first is not taken back with its whole booking.
 */
import { afterEach, describe, it, expect } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { billWith, engine, findBillRow, listFixture, ok, openLines, reject, renderBills, writesOf, type Handler } from './testKit';
import { isDiscarded } from './billRow';
import type { VendorBill } from './model';

const BOOK: Record<string, string> = { 'bills.hold_reason': 'none', 'bills.correct_booked': 'booking_day', 'bills.due_change': 'free', 'bills.parts': 'on', 'bills.hold_stops': 'all', 'audit.ask_reason': 'never' };
const PAPERS = [{ name: 'AHV-Bestätigung', validUntil: null }];
const OWN = { holdReason: 'Menge falsch', heldBy: 'user_marta', heldAt: '2026-07-01T08:00:00Z' };
const BY_PAPERS = { holdReason: 'Unterlagen fehlen', heldByPapers: true, heldBy: null, heldAt: null, papersOwed: PAPERS };
const raw = listFixture.bills.find((b) => b.id === 'vbill_3') as Record<string, unknown>;

/** WA-4471 as `now()` says it at each read. */
function setup(now: () => Record<string, unknown>, more: Record<string, Handler> = {}, settings: Record<string, string> = {}) {
  const e = engine();
  const calls = renderBills(
    {
      ...e.canned,
      settings_get: (input) => ok({ setting: { key: input.key, value: { ...BOOK, ...settings }[input.key as string] ?? null } }),
      list_members: ok({ members: [] }),
      list_vendor_bills: () => ok(billWith('vbill_3', now())),
      get_vendor_bill: () => ok({ vendorBill: { ...raw, ...now() } }),
      ...more,
    },
    '/bills',
    undefined,
    { 'payables.row_open': 'lines' },
  );
  return { e, calls };
}
const lines = () => document.querySelector<HTMLElement>('.bill-lines')!;
const line = (what: string) => [...lines().querySelectorAll<HTMLElement>('.row-line')].filter((l) => l.querySelector('.row-line-what')?.textContent === what);
const choose = async (name: string) => {
  await userEvent.click(within(await findBillRow('WA-4471')).getByRole('button', { name: /^Aktionen für/ }));
  await userEvent.click(await screen.findByRole('menuitem', { name: new RegExp(`^${name}`) }));
};

describe('a written-off bill of the cutover (M1)', () => {
  const bill = (extra: Partial<VendorBill>) => ({ ...(raw as unknown as VendorBill), status: 'void' as const, entryId: null, reversalEntryId: null, ...extra });
  it('is no discarded draft', () => {
    expect(isDiscarded(bill({ origin: 'native' }))).toBe(true);
    expect(isDiscarded(bill({ origin: 'migrated' }))).toBe(false);
    expect(isDiscarded(bill({ reversalEntryId: 'je_9' }))).toBe(false);
  });
  it('keeps its Beleg and is called storniert', async () => {
    setup(() => ({ status: 'void', displayStatus: 'void', entryId: null, reversalEntryId: null, origin: 'migrated', openMinor: 0 }));
    await openLines('WA-4471');
    expect(line('Beleg')).toHaveLength(1);
    expect(line('Entwurf')).toHaveLength(0);
    expect(line('Rechnung')[0]).toHaveTextContent('Storniert');
  });
});

describe('one lift takes one hold (M2)', () => {
  it('the own hold first; the papers then stand as the next «Sperre» and are waived by a press of their own', async () => {
    let state: Record<string, unknown> = { ...OWN, papersOwed: PAPERS };
    const { calls } = setup(() => state, {
      set_vendor_bill_hold: () => {
        state = state.heldByPapers === true ? { papersOwed: PAPERS } : BY_PAPERS;
        return ok({});
      },
    });
    await openLines('WA-4471');
    await userEvent.click(within(line('Sperre')[0]!).getByRole('button', { name: 'Aufheben' }));
    await waitFor(() => expect(line('Sperre')).toHaveLength(2));
    expect(line('Sperre')[0]).toHaveTextContent('aufgehoben');
    expect(line('Sperre')[1]).toHaveTextContent('Unterlagen fehlen: AHV-Bestätigung');
    expect(writesOf(calls, 'set_vendor_bill_hold')).toHaveLength(1);
    await userEvent.click(within(line('Sperre')[1]!).getByRole('button', { name: 'Aufheben' }));
    await waitFor(() => expect(writesOf(calls, 'set_vendor_bill_hold')).toHaveLength(2));
    await waitFor(() => expect(line('Zahlung')).toHaveLength(1));
  });

  it('a lift over a hold that is another one meanwhile sends nothing', async () => {
    let state: Record<string, unknown> = OWN;
    const { calls } = setup(() => state, { set_vendor_bill_hold: ok({}) });
    await openLines('WA-4471');
    state = BY_PAPERS;
    await userEvent.click(within(line('Sperre')[0]!).getByRole('button', { name: 'Aufheben' }));
    expect(await within(lines()).findByRole('button', { name: 'Neu laden' })).toBeInTheDocument();
    expect(writesOf(calls, 'set_vendor_bill_hold')).toEqual([]);
  });

  it('`typed`, not read yet: the engine wants a reason for the lift, the form asks for that one and lifts', async () => {
    const { calls } = setup(() => BY_PAPERS, { set_vendor_bill_hold: (input) => (input.reason === undefined ? reject({ error: 'needs_reason' }) : ok({})) });
    await openLines('WA-4471');
    await userEvent.click(within(line('Sperre')[0]!).getByRole('button', { name: 'Aufheben' }));
    const field = await within(lines()).findByRole('textbox', { name: 'Grund, ohne Unterlagen zu zahlen' });
    await userEvent.type(field, 'Kommt am Montag{Enter}');
    await waitFor(() => expect(writesOf(calls, 'set_vendor_bill_hold')).toHaveLength(2));
    expect(writesOf(calls, 'set_vendor_bill_hold')[1]).toMatchObject({ hold: false, reason: 'Kommt am Montag' });
  });

  it('the refused lift keeps its direction, whatever the page believed was holding', async () => {
    const { calls } = setup(() => OWN, { set_vendor_bill_hold: (input) => (input.reason === undefined ? reject({ error: 'needs_reason' }) : ok({})) });
    await openLines('WA-4471');
    await userEvent.click(within(line('Sperre')[0]!).getByRole('button', { name: 'Aufheben' }));
    await userEvent.type(await within(lines()).findByRole('textbox', { name: /^Grund/ }), 'Geklärt{Enter}');
    await waitFor(() => expect(writesOf(calls, 'set_vendor_bill_hold')).toHaveLength(2));
    expect(writesOf(calls, 'set_vendor_bill_hold').map((c) => c.hold)).toEqual([false, false]);
  });
});

describe('«Trotzdem zahlen» passes only the hold it was shown (M5)', () => {
  it.each([
    ['another reason', { ...OWN, holdReason: 'Betrug vermutet' }],
    ['set anew', { ...OWN, heldAt: '2026-07-03T08:00:00Z' }],
    ['papers owed beside it', { ...OWN, papersOwed: PAPERS }],
    ['the supplier held too', { ...OWN, vendorHoldReason: 'Konto prüfen' }],
  ])('%s: nothing is sent, and the row says so', async (_what, after) => {
    let state: Record<string, unknown> = OWN;
    const { calls } = setup(() => state);
    await openLines('WA-4471');
    await choose('Trotzdem zahlen');
    const pay = await within(lines()).findByRole('button', { name: 'Trotzdem zahlen' });
    await waitFor(() => expect(pay).toBeEnabled());
    state = after;
    await userEvent.click(pay);
    expect(await within(lines()).findByText('Nichts gebucht. Die Sperre ist inzwischen eine andere.')).toBeInTheDocument();
    expect(writesOf(calls, 'record_payment')).toEqual([]);
  });

  it('the same hold passes', async () => {
    const { calls } = setup(() => OWN);
    await openLines('WA-4471');
    await choose('Trotzdem zahlen');
    const pay = await within(lines()).findByRole('button', { name: 'Trotzdem zahlen' });
    await waitFor(() => expect(pay).toBeEnabled());
    await userEvent.click(pay);
    await waitFor(() => expect(writesOf(calls, 'record_payment')).toHaveLength(1));
  });
});

describe('a refused press on a bill held meanwhile (picture 1)', () => {
  it('leaves the lines as they were: only the warning with «Neu laden», not the engine\'s own sentence', async () => {
    let state: Record<string, unknown> = {};
    const preview: Handler = (input) =>
      state.holdReason === undefined
        ? ok({ currency: 'CHF', amountMinor: input.amountMinor, onAccountMinor: 0, rows: [{ targetKind: 'vendor_bill', targetId: 'vbill_3', skontoVatMinor: 0, resultingOpenMinor: 0 }], legs: [], fx: null, error: null })
        : ok({ rows: [], legs: [], fx: null, error: { code: 'bill_on_hold', documentId: 'vbill_3', holdReason: 'Ohne Grund' } });
    const { calls } = setup(() => state, { preview_payment: preview });
    await openLines('WA-4471');
    const pay = within(lines()).getByRole('button', { name: 'Zahlung buchen' });
    await waitFor(() => expect(pay).toBeEnabled());
    state = OWN;
    const reads = writesOf(calls, 'preview_payment').length;
    await userEvent.click(pay);
    expect(await within(lines()).findByText('Nichts gebucht. Die Rechnung ist inzwischen gesperrt.')).toBeInTheDocument();
    await waitFor(() => expect(writesOf(calls, 'preview_payment').length).toBeGreaterThan(reads)).catch(() => undefined);
    expect(lines()).not.toHaveTextContent('Ohne Grund');
    expect(within(lines()).getByText('Wir schulden danach 0.00')).toBeInTheDocument();
    expect(within(lines()).getAllByRole('alert')).toHaveLength(1);
  });

  it('«Zahlung buchen» stays as it was: a second press is refused again, and nothing is ever sent from the old lines', async () => {
    let state: Record<string, unknown> = {};
    const { calls } = setup(() => state);
    await openLines('WA-4471');
    const pay = () => within(lines()).getByRole('button', { name: 'Zahlung buchen' });
    await waitFor(() => expect(pay()).toBeEnabled());
    state = OWN;
    await userEvent.click(pay());
    await within(lines()).findByText('Nichts gebucht. Die Rechnung ist inzwischen gesperrt.');
    expect(pay()).toBeEnabled();
    expect(pay()).toHaveClass('btn--primary');
    const reads = writesOf(calls, 'get_vendor_bill').length;
    await userEvent.click(pay());
    await waitFor(() => expect(writesOf(calls, 'get_vendor_bill')).toHaveLength(reads + 1));
    expect(within(lines()).getByText('Nichts gebucht. Die Rechnung ist inzwischen gesperrt.')).toBeInTheDocument();
    await waitFor(() => expect(pay()).toBeEnabled());
    // Free again: the press takes the warning away and books nothing; the next one is a press on what stands now.
    state = {};
    await userEvent.click(pay());
    await waitFor(() => expect(within(lines()).queryByText(/Nichts gebucht/)).toBeNull());
    expect(writesOf(calls, 'record_payment')).toEqual([]);
    await waitFor(() => expect(pay()).toBeEnabled());
    await userEvent.click(pay());
    await waitFor(() => expect(writesOf(calls, 'record_payment')).toHaveLength(1));
  });

  it('put into a payment run meanwhile: the list says «im Lauf» with its day, the lines stay', async () => {
    let state: Record<string, unknown> = {};
    const { calls } = setup(() => state, { list_payment_batches: ok({ batches: [{ id: 'pb_1', status: 'draft', executionDate: '2026-12-29', createdBy: 'user_marta', items: [{ vendorBillId: 'vbill_3', amountMinor: 108100 }] }] }) });
    await openLines('WA-4471');
    const pay = within(lines()).getByRole('button', { name: 'Zahlung buchen' });
    await waitFor(() => expect(pay).toBeEnabled());
    state = { liveBatchId: 'pb_1' };
    await userEvent.click(pay);
    await within(lines()).findByText('Nichts gebucht. Die Rechnung steht inzwischen im Zahlungslauf.');
    await waitFor(async () => expect(await findBillRow('WA-4471')).toHaveTextContent('im Lauf 29.12.'));
    expect(within(lines()).getByRole('button', { name: 'Zahlung buchen' })).toBeEnabled();
    expect(writesOf(calls, 'record_payment')).toEqual([]);
  });
});

describe('an earlier payment', () => {
  const paid = (extra: Record<string, unknown>) => ({ list_payments: ok({ payments: [{ id: 'pay_9', date: '2026-07-05', status: 'posted', amountMinor: 40000, currency: 'CHF', bankLineId: null, onAccountMinor: 0, allocations: [{ targetId: 'vbill_3', amountMinor: 40000 }], ...extra }] }) });
  const PARTLY = { openMinor: 68100, paidMinor: 40000, displayStatus: 'partly_paid' };
  it('has its way back', async () => {
    setup(() => PARTLY, paid({}));
    await openLines('WA-4471');
    expect(await within(lines()).findByRole('button', { name: 'Rückgängig' })).toBeEnabled();
  });
  it('money parked first and assigned later has none: its whole booking would go', async () => {
    setup(() => PARTLY, paid({ assignedLater: true }));
    await openLines('WA-4471');
    expect(await within(lines()).findByText('gebucht')).toBeInTheDocument();
    expect(within(lines()).queryByRole('button', { name: 'Rückgängig' })).toBeNull();
  });
});

describe('a credit note whose answer was lost (M3, M4)', () => {
  afterEach(() => window.localStorage.clear());
  const created = ok({ vendorCreditId: 'vcred_1' });
  const note = (status: string) => ok({ vendorCredit: { id: 'vcred_1', status, text: 'Nachlass', grossMinor: 15000, currency: 'CHF' } });
  const panel = () => screen.findByRole('complementary', { name: 'Gutschrift erfassen' });
  const fill = async () => {
    await userEvent.type(within(await panel()).getByLabelText('Betrag CHF'), '150');
    await userEvent.click(within(await panel()).getByRole('button', { name: 'Gutschrift buchen' }));
  };
  const gone = () => waitFor(() => expect(document.querySelector('.wsp-panel')).toBeNull());
  const lost = reject({ error: 'transport_error' }, 503);

  it('booked all the same: the engine is asked, and the panel is done', async () => {
    const { calls } = setup(() => ({}), { create_vendor_credit: created, post_vendor_credit: lost, get_vendor_credit: note('posted') });
    await choose('Gutschrift erfassen');
    await fill();
    await gone();
    expect(writesOf(calls, 'get_vendor_credit')).toHaveLength(1);
    expect(writesOf(calls, 'post_vendor_credit')).toHaveLength(1);
  });

  it('not known: it says so, books nothing more before the engine answered, and never «nichts geändert»', async () => {
    let answer: ReturnType<typeof ok> = lost;
    const { calls } = setup(() => ({}), { create_vendor_credit: created, post_vendor_credit: lost, get_vendor_credit: () => answer });
    await choose('Gutschrift erfassen');
    await fill();
    const alert = await within(await panel()).findByRole('alert');
    expect(alert).toHaveTextContent('Keine Antwort. Ob die Gutschrift gebucht ist, steht noch nicht fest.');
    expect(await panel()).not.toHaveTextContent(/nichts geändert/i);
    expect(within(await panel()).getByRole('button', { name: 'Gutschrift buchen' })).toBeDisabled();
    answer = note('posted');
    await userEvent.click(within(await panel()).getByRole('button', { name: 'Nochmals prüfen' }));
    await gone();
    expect(writesOf(calls, 'post_vendor_credit')).toHaveLength(1);
  });

  it('closed and opened again over a lost answer: the same draft, never a second credit note', async () => {
    let state = lost;
    let posts = 0;
    const { calls } = setup(() => ({}), { create_vendor_credit: created, post_vendor_credit: () => ((posts += 1) === 1 ? lost : ok({})), get_vendor_credit: () => state });
    await choose('Gutschrift erfassen');
    await fill();
    await within(await panel()).findByRole('alert');
    await userEvent.click(within(await panel()).getByRole('button', { name: /^Schliessen/ }));
    await gone();
    state = note('draft');
    await choose('Gutschrift erfassen');
    await waitFor(async () => expect(within(await panel()).getByLabelText('Betrag CHF')).toHaveValue('150.00'));
    expect(within(await panel()).getByLabelText('Betrag CHF')).toHaveAttribute('readonly');
    await userEvent.click(within(await panel()).getByRole('button', { name: 'Gutschrift buchen' }));
    await gone();
    expect(writesOf(calls, 'create_vendor_credit')).toHaveLength(1);
    const sent = writesOf(calls, 'post_vendor_credit');
    expect(sent.map((c) => c.vendorCreditId)).toEqual(['vcred_1', 'vcred_1']);
    expect(sent[1]!.idempotencyKey).toBe(sent[0]!.idempotencyKey);
  });

  it('opened again and booked meanwhile: it says so and starts anew', async () => {
    let state = lost;
    const { calls } = setup(() => ({}), { create_vendor_credit: created, post_vendor_credit: lost, get_vendor_credit: () => state });
    await choose('Gutschrift erfassen');
    await fill();
    await within(await panel()).findByRole('alert');
    await userEvent.click(within(await panel()).getByRole('button', { name: /^Schliessen/ }));
    await gone();
    state = note('posted');
    await choose('Gutschrift erfassen');
    expect(await screen.findByText('Die Gutschrift von vorhin ist gebucht.')).toBeInTheDocument();
    await waitFor(async () => expect(within(await panel()).getByLabelText('Betrag CHF')).toHaveValue(''));
    expect(writesOf(calls, 'post_vendor_credit')).toHaveLength(1);
  });

  it('the answer to the recording lost: the fields stay locked, closed and opened again too, and the same question goes out', async () => {
    let creates = 0;
    const { calls } = setup(() => ({}), { create_vendor_credit: () => ((creates += 1) === 1 ? lost : created), post_vendor_credit: ok({}) });
    await choose('Gutschrift erfassen');
    await fill();
    expect(await within(await panel()).findByRole('alert')).toHaveTextContent('Keine Antwort.');
    const amount = within(await panel()).getByLabelText('Betrag CHF');
    expect(amount).toHaveAttribute('readonly');
    await userEvent.type(amount, '0');
    expect(amount).toHaveValue('150');
    await userEvent.click(within(await panel()).getByRole('button', { name: /^Schliessen/ }));
    await gone();
    await choose('Gutschrift erfassen');
    expect(within(await panel()).getByLabelText('Betrag CHF')).toHaveAttribute('readonly');
    await userEvent.click(within(await panel()).getByRole('button', { name: 'Gutschrift buchen' }));
    await gone();
    const asked = writesOf(calls, 'create_vendor_credit');
    expect(asked).toHaveLength(2);
    expect(asked[1]).toEqual(asked[0]);
  });

  it('a draft another tab stored meanwhile is settled first, never doubled', async () => {
    const { calls } = setup(() => ({}), { create_vendor_credit: created, post_vendor_credit: ok({}), get_vendor_credit: note('draft') });
    await choose('Gutschrift erfassen');
    await panel();
    window.localStorage.setItem('till-credit-intent:ws_test', JSON.stringify([{ billId: 'vbill_3', createKey: 'c_other', postKey: 'p_other', draftId: 'vcred_other' }]));
    await fill();
    expect(await within(await panel()).findByText(/Noch nicht gebucht/)).toBeInTheDocument();
    expect(within(await panel()).getByLabelText('Betrag CHF')).toHaveAttribute('readonly');
    expect(writesOf(calls, 'create_vendor_credit')).toEqual([]);
    expect(writesOf(calls, 'post_vendor_credit')).toEqual([]);
    await userEvent.click(within(await panel()).getByRole('button', { name: 'Gutschrift buchen' }));
    await gone();
    expect(writesOf(calls, 'create_vendor_credit')).toEqual([]);
    expect(writesOf(calls, 'post_vendor_credit')).toMatchObject([{ vendorCreditId: 'vcred_other', idempotencyKey: 'p_other' }]);
    expect(window.localStorage.getItem('till-credit-intent:ws_test')).toBeNull();
  });

  it('the answer to the recording lost, then the right refused: the first question stays open and locked on its key', async () => {
    const answers = [lost, reject({ error: 'permission_denied' }, 403), created];
    const { calls } = setup(() => ({}), { create_vendor_credit: () => answers.shift()!, post_vendor_credit: ok({}) });
    await choose('Gutschrift erfassen');
    await fill();
    await within(await panel()).findByRole('alert');
    await userEvent.click(within(await panel()).getByRole('button', { name: 'Gutschrift buchen' }));
    await waitFor(() => expect(writesOf(calls, 'create_vendor_credit')).toHaveLength(2));
    await waitFor(async () => expect(await panel()).toHaveTextContent('Kein Recht: Rechnungen buchen. Ob die Gutschrift erfasst ist, steht noch nicht fest.'));
    expect(await panel()).not.toHaveTextContent(/nichts geändert/i);
    expect(within(await panel()).getByLabelText('Betrag CHF')).toHaveAttribute('readonly');
    await userEvent.click(within(await panel()).getByRole('button', { name: 'Gutschrift buchen' }));
    await gone();
    const sent = writesOf(calls, 'create_vendor_credit');
    expect(sent[1]).toEqual(sent[0]);
    expect(sent[2]).toEqual(sent[0]);
  });
});

describe('after «Korrigieren» (picture 15)', () => {
  const COPY = { ...raw, id: 'vbill_copy', status: 'draft', displayStatus: 'draft', entryId: null, entryNumber: null, openMinor: 0, paidMinor: 0, approvalFingerprint: 'fp_copy', replacesBillId: 'vbill_3' };
  const DAY = { reversedOn: '2026-06-01', bookedOn: '2026-06-01', booksOn: '2026-06-01' };
  const file = (id: string, createdAt: string) => ({ id, folderId: null, title: 'Rechnung 4471', filename: 'Rechnung 4471.pdf', mime: 'application/pdf', bytes: 10, sha256: 'same', storageRef: 's', tags: [], entityKind: 'vendor_bill', entityId: 'x', retentionUntil: null, retentionSource: null, retentionStatutoryUntil: null, retentionLocked: false, version: 1, supersedesId: null, pendingDelete: false, createdAt, updatedAt: createdAt });
  function corrected(answer: Record<string, unknown> = DAY, post: Handler = ok({})) {
    const copy: Record<string, unknown> = { ...COPY };
    let done = false;
    const { calls } = setup(() => ({ canCorrect: true }), {
      list_vendor_bills: () => ok({ ...listFixture, bills: [...listFixture.bills.map((b) => (b.id === 'vbill_3' ? { ...b, canCorrect: true, ...(done ? { status: 'void', displayStatus: 'void', openMinor: 0, reversalEntryId: 'je_9' } : {}) } : b)), ...(done ? [copy] : [])] }),
      correct_vendor_bill: () => {
        done = true;
        return ok({ vendorBillId: 'vbill_copy', vendorBill: copy, ...answer });
      },
      post_vendor_bill: (input) => {
        const said = typeof post === 'function' ? post(input) : post;
        if (said.body.ok) Object.assign(copy, { status: 'posted', displayStatus: 'open', entryId: 'je_10', entryNumber: '9', openMinor: 108100, approvalFingerprint: null });
        return said;
      },
      files_list_linked: (input) => ok({ files: [input.entityId === 'vbill_copy' ? file('f2', '2026-12-27T08:00:00Z') : file('f1', '2026-06-02T08:00:00Z')] }),
    });
    return { calls, copy };
  }
  const press = async () => {
    await openLines('WA-4471');
    await choose('Korrigieren');
    await waitFor(() => expect(line('Rechnung')[0]).toHaveTextContent('storniert, neu als Entwurf'));
  };
  const back = () => within(line('Rechnung')[0]!).getByRole('button', { name: 'Rückgängig' });

  it('one line with «Rückgängig» and the Beleg with its own day; the way back books the untouched copy again', async () => {
    const { calls } = corrected();
    await press();
    expect([...lines().querySelectorAll('.row-line-what')].map((el) => el.textContent)).toEqual(['Rechnung', 'Beleg']);
    await waitFor(() => expect(line('Beleg')[0]).toHaveTextContent('02.06.2026'));
    await userEvent.click(back());
    await waitFor(() => expect(writesOf(calls, 'post_vendor_bill')).toHaveLength(1));
    expect(writesOf(calls, 'post_vendor_bill')[0]).toMatchObject({ vendorBillId: 'vbill_copy', expectedFingerprint: 'fp_copy' });
    await waitFor(() => expect(line('Zahlung')).toHaveLength(1));
    expect(line('Rechnung')).toHaveLength(0);
  });

  it.each([
    ['the booking day is locked', { ...DAY, reversedOn: '2026-07-10', bookingDayLocked: '2026-06-01' }, 'Der Buchungstag ist gesperrt'],
    ['the copy would be booked on another day', { ...DAY, booksOn: '2026-07-10' }, 'Storno und Rechnung stehen an verschiedenen Tagen'],
    ['the storno stands on another day', { ...DAY, reversedOn: '2026-07-10' }, 'Storno und Rechnung stehen an verschiedenen Tagen'],
  ])('%s: off with its reason, and the draft has its own act', async (_what, answer, why) => {
    const { calls } = corrected(answer);
    await press();
    expect(back()).toHaveAttribute('aria-disabled', 'true');
    await userEvent.hover(back());
    expect(await screen.findByText(why)).toBeInTheDocument();
    await userEvent.click(back());
    expect(writesOf(calls, 'post_vendor_bill')).toEqual([]);
    expect(within(line('Entwurf')[0]!).getByRole('button', { name: 'Buchen' })).toBeEnabled();
  });

  it('the answer to «Rückgängig» lost: it says that nobody knows yet, and the next press asks the same', async () => {
    const { calls } = corrected(DAY, reject({ error: 'transport_error' }, 503));
    await press();
    await userEvent.click(back());
    expect(await within(lines()).findByText('Keine Antwort. Ob die Rechnung wieder gebucht ist, steht noch nicht fest.')).toBeInTheDocument();
    expect(lines()).not.toHaveTextContent(/nichts geändert/i);
    await userEvent.click(back());
    await waitFor(() => expect(writesOf(calls, 'post_vendor_bill')).toHaveLength(2));
    const [first, second] = writesOf(calls, 'post_vendor_bill');
    expect(second).toEqual(first);
  });

  it('a changed copy: refused by its fingerprint at the engine, off once the list shows it, and the draft stands as itself', async () => {
    const { copy } = corrected(DAY, reject({ error: 'approval_version_mismatch' }));
    await press();
    copy.approvalFingerprint = 'fp_other';
    await userEvent.click(back());
    await userEvent.click(await within(lines()).findByRole('button', { name: 'Neu laden' }));
    await waitFor(() => expect(back()).toHaveAttribute('aria-disabled', 'true'));
    expect(line('Entwurf')).toHaveLength(1);
  });
});

describe('the row stays, or closes, as the person says', () => {
  it('Escape closes the menu, then the row, and the focus stands on its chevron', async () => {
    setup(() => ({ dueChange: 'free' }));
    await openLines('WA-4471');
    await userEvent.click(within(await findBillRow('WA-4471')).getByRole('button', { name: /^Aktionen für/ }));
    await screen.findByRole('menu');
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(lines()).not.toBeNull();
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(document.querySelector('.bill-lines')).toBeNull());
    expect(document.activeElement).toHaveClass('data-table-expand-toggle');
  });
  it('Escape closes the day, then the row', async () => {
    setup(() => ({ dueChange: 'free' }));
    await openLines('WA-4471');
    await choose('Fälligkeit ändern');
    await screen.findByLabelText('Neue Fälligkeit');
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(document.querySelector('.bill-due-box')).toBeNull());
    expect(lines()).not.toBeNull();
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(document.querySelector('.bill-lines')).toBeNull());
  });
  it('the address it was left with opens it again', async () => {
    const e = engine();
    renderBills(e.canned, '/bills?row=vbill_3', undefined, { 'payables.row_open': 'lines' });
    await waitFor(() => expect(document.querySelector('.bill-lines[data-bill="vbill_3"]')).not.toBeNull());
  });
});
