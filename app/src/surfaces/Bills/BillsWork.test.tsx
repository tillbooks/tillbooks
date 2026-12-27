/**
 * «Nach Arbeit» (US-A17.39): the page draws the engine's groups and sums, ticks only what an act takes, and does exactly
 * what was seen. The recording is the engine's own answer (`studio-bills-fixture.test.mjs`). Invented data.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { CAP } from '../../lib/capabilities';
import { BASE, caps, ok, reject, renderBills, writesOf, type Handler } from './testKit';
import work from './list-vendor-bills.work.fixture.json';

const width = vi.hoisted(() => ({ now: 1100 }));
vi.mock('../../components/workspace/useWidth', () => ({ useWidth: () => [() => {}, width.now] }));
afterEach(() => {
  width.now = 1100;
});

const JOBS = { 'payables.page_layout': 'jobs' };
type Bill = (typeof work.bills)[number];
const by = (reference: string, step: string) => {
  const found = work.bills.find((b) => b.vendorReference === reference && b.work.step === step);
  if (found === undefined) throw new Error(`the recording has no ${step} bill ${reference}`);
  return found;
};
const listing = (change: (b: Bill) => Record<string, unknown> = (b) => b) => ok({ ...work, bills: work.bills.map((b) => ({ ...b, ...change(b) })) });
const payable = (b: Bill, extra: Record<string, unknown> = {}) => ({ billId: b.id, amountMinor: b.openMinor, currency: b.currency, batchable: true, hasCreditorProfile: true, alreadyBatchedInto: null, onHold: false, ...extra });
const ACCOUNT = { id: 'bank_1', ledgerAccountId: 'acc_2', currency: 'CHF', isDefault: true, name: 'Kontokorrent', iban: 'CH9300762011623852957' };
const CANNED: Record<string, Handler> = { ...BASE, list_vendor_bills: listing(), list_bank_accounts: ok({ bankAccounts: [ACCOUNT] }) };
const show = (canned: Record<string, Handler> = {}, route = '/bills', capabilities = caps('u1')) => renderBills({ ...CANNED, ...canned }, route, capabilities, JOBS);

const group = async (name: RegExp) => (await screen.findByRole('button', { name })).closest('tr') as HTMLElement;
const tick = (name: string) => screen.getByRole('checkbox', { name: `${name} auswählen` });

describe('the groups', () => {
  it('asks for the work and draws the engine’s groups with its counts and sums, what is done folded', async () => {
    const calls = show();
    const pay = await group(/^Zahlen, überfällig und nächste 7 Tage/);
    expect(pay).toHaveTextContent('4');
    expect(pay).toHaveTextContent("3'783.50");
    expect(await group(/^Guthaben/)).toHaveTextContent('−108.10');
    expect(writesOf(calls, 'list_vendor_bills').at(-1)).toMatchObject({ worklist: true, payWithinDays: 7 });
    expect(screen.getByRole('button', { name: /^Bezahlt/ })).toHaveAttribute('aria-expanded', 'false');
    // What is owed is the engine's figure, credits taken off.
    expect(screen.getByText("5'837.40")).toBeInTheDocument();
  });

  it('says beside the sum how many drafts have no rate, and never adds a guess', async () => {
    const worklist = { ...work.worklist, groups: work.worklist.groups.map((g) => (g.step === 'post' ? { ...g, baseMinor: 108100, unpriced: 1 } : g)) };
    show({ list_vendor_bills: ok({ ...work, worklist }) });
    expect(await group(/^Buchen/)).toHaveTextContent('1 ohne Kurs');
  });

  it('a narrow list keeps the amount: the number under the name, the hints beside the state', async () => {
    width.now = 656;
    show();
    await group(/^Buchen/);
    const heads = screen.getAllByRole('columnheader').map((h) => h.getAttribute('aria-label') ?? h.textContent ?? '');
    expect(heads.some((h) => h.startsWith('Betrag'))).toBe(true);
    expect(heads.some((h) => h === 'Rechnung' || h === 'Hinweis')).toBe(false);
    const row = tick('Werkstoff AG WA-4588').closest('tr') as HTMLElement;
    expect(within(row).getByText('WA-4588')).toBeInTheDocument();
    expect(within(row).getAllByText('Gesperrt').length).toBeGreaterThan(0);
  });

  it('a deep link narrows the list and is taken off by its chip', async () => {
    show({}, '/bills?tab=overdue');
    const chip = await screen.findByRole('button', { name: 'Überfällig: Filter entfernen' });
    await group(/^Zahlen, überfällig/);
    expect(screen.queryByRole('button', { name: /^Buchen/ })).toBeNull();
    // Three of the four stand here, so the group says three and what these three come to, never the whole group's figure.
    const shown = [by('WA-4471', 'pay'), by('LG-2026-0055', 'pay'), by('WA-3108', 'pay')];
    const pay = await group(/^Zahlen, überfällig/);
    expect(within(pay).getByText('3')).toBeInTheDocument();
    expect(shown.reduce((n, b) => n + b.work.baseMinor, 0)).toBe(270250);
    expect(pay).toHaveTextContent("2'702.50");
    await userEvent.click(chip);
    expect(await group(/^Buchen/)).toBeInTheDocument();
    expect(await group(/^Zahlen, überfällig/)).toHaveTextContent("3'783.50");
  });

  it('money a supplier has without a bill is a row of its payment, and one that came back says so', async () => {
    const extra = [
      { vendorCreditId: null, paymentId: 'pay_9', vendorId: 'contact_1', vendorName: 'Werkstoff AG', vendorReference: null, creditDate: '2026-07-10', currency: 'CHF', baseMinor: -20000 },
      { vendorCreditId: null, paymentId: 'pay_10', vendorId: 'contact_1', vendorName: 'Werkstoff AG', vendorReference: null, creditDate: '2026-07-12', currency: 'CHF', baseMinor: 5000 },
    ];
    const worklist = { ...work.worklist, credits: [...work.worklist.credits, ...extra], groups: work.worklist.groups.map((g) => (g.step === 'credit' ? { ...g, count: 3, baseMinor: -25810 } : g)) };
    show({ list_vendor_bills: ok({ ...work, worklist }) });
    expect(await group(/^Guthaben/)).toHaveTextContent('−258.10');
    const row = screen.getByText('Zahlung ohne Rechnung').closest('tr') as HTMLElement;
    expect(within(row).getByRole('link', { name: 'Werkstoff AG' })).toHaveAttribute('href', '/payments?payment=pay_9');
    expect(row).toHaveTextContent('−200.00');
    expect(screen.getByText('Rückzahlung')).toBeInTheDocument();
  });

  it('a past day keeps the list, which can answer it', async () => {
    const calls = show({}, '/bills?openAsOf=2026-06-30');
    await waitFor(() => expect(writesOf(calls, 'list_vendor_bills').length).toBeGreaterThan(0));
    for (const c of writesOf(calls, 'list_vendor_bills')) expect(c).not.toHaveProperty('worklist');
  });
});

describe('ticking', () => {
  it('offers only bills an act takes, and nothing without the right', async () => {
    show({}, '/bills', { ...caps('u1'), can: (c: string) => c !== CAP.post });
    await group(/^Zahlen/);
    expect(tick('Werkstoff AG WA-4471')).toBeEnabled();
    expect(tick('Werkstoff AG WA-4588')).toBeDisabled(); // held
    expect(tick('Lieferant GmbH LG-2026-0107')).toBeDisabled(); // a draft, without the right to post
  });

  it('one bill is «1 Zahlung», and a day in an invoice text goes to the next line whole', async () => {
    show({ list_vendor_bills: listing((b) => (b.vendorReference === 'WA-4471' ? { vendorReference: 'Ersatzteile 2026-12-23' } : {})) });
    await group(/^Zahlen/);
    await userEvent.click(tick('Werkstoff AG Ersatzteile 2026-12-23'));
    expect(screen.getByRole('button', { name: /^1 Zahlung vorbereiten, CHF/ })).toBeEnabled();
    expect(screen.getByText('2026-12-23')).toHaveClass('bills-nowrap');
  });

  it('«Alle auswählen» takes the whole pay group', async () => {
    show();
    const pay = await group(/^Zahlen/);
    await userEvent.click(within(pay).getByRole('button', { name: 'Alle auswählen' }));
    expect(screen.getByRole('button', { name: /^4 Zahlungen vorbereiten, CHF\s3'783\.50$/ })).toBeEnabled();
  });
});

describe('Zahlung vorbereiten', () => {
  const late = by('WA-4471', 'pay');
  const fresh = by('LG-2026-0093', 'pay');
  const pickBoth = async () => {
    await group(/^Zahlen/);
    await userEvent.click(tick('Werkstoff AG WA-4471'));
    await userEvent.click(tick('Lieferant GmbH LG-2026-0093'));
  };
  const batch = (bills: Bill[]) => ok({ batch: { id: 'run_1', executionDate: '2026-07-19', items: bills.map((b) => ({ billId: b.id, amountMinor: b.openMinor, currency: b.currency })) } });

  it('makes one run of the ready bills, names the refused one with its cause on its row, and can take the run back', async () => {
    const calls = show({
      list_payable: ok({ items: [payable(late), payable(fresh, { hasCreditorProfile: false })] }),
      create_payment_batch: batch([late]),
      discard_payment_batch: ok({}),
    });
    await pickBoth();
    await userEvent.click(screen.getByRole('button', { name: /^2 Zahlungen vorbereiten/ }));
    expect(await screen.findByText('1 Rechnung nicht im Zahlungslauf')).toBeInTheDocument();
    expect(screen.getAllByText('IBAN des Lieferanten fehlt').length).toBeGreaterThan(0);
    // The amount goes along, so a bill that asks for more by then is not paid with more than was seen.
    expect(writesOf(calls, 'create_payment_batch')).toEqual([expect.objectContaining({ bankAccountId: 'bank_1', items: [{ vendorBillId: late.id, amountMinor: late.openMinor }] })]);
    // Pressing again would change nothing: the refused bill loses its tick and says why on its row and in the message.
    expect(tick('Lieferant GmbH LG-2026-0093')).not.toBeChecked();
    expect(tick('Werkstoff AG WA-4471')).not.toBeChecked();
    expect(screen.getByText('Nicht dabei')).toBeInTheDocument();
    expect(screen.getByText(/^Zahlungslauf: 1 Rechnung, CHF\s1'081\.00, ab Kontokorrent\. 1 Rechnung nicht im Zahlungslauf\.$/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(writesOf(calls, 'discard_payment_batch')).toEqual([expect.objectContaining({ batchId: 'run_1' })]));
  });

  it('never pays another amount than the one on the page', async () => {
    const calls = show({ list_payable: ok({ items: [payable(late, { amountMinor: late.openMinor - 100 }), payable(fresh)] }), create_payment_batch: batch([fresh]) });
    await pickBoth();
    await userEvent.click(screen.getByRole('button', { name: /^2 Zahlungen vorbereiten/ }));
    expect((await screen.findAllByText(/Inzwischen sind .*1'080\.00 offen/)).length).toBeGreaterThan(0);
    expect(writesOf(calls, 'create_payment_batch').map((c) => c.items)).toEqual([[{ vendorBillId: fresh.id, amountMinor: fresh.openMinor }]]);
  });

  it('of a bill in parts it asks for the part that is due, never for all that is open (D342)', async () => {
    const parts = [
      { dueDate: '2026-07-01', amountMinor: 40000, openMinor: 40000 },
      { dueDate: '2099-12-01', amountMinor: late.openMinor - 40000, openMinor: late.openMinor - 40000 },
    ];
    const calls = show({ list_vendor_bills: listing((b) => (b.id === late.id ? { parts } : {})), list_payable: ok({ items: [payable(late)] }), create_payment_batch: batch([late]) });
    await group(/^Zahlen/);
    await userEvent.click(tick('Werkstoff AG WA-4471'));
    await userEvent.click(screen.getByRole('button', { name: /^1 Zahlung vorbereiten, CHF\s400\.00$/ }));
    await waitFor(() => expect(writesOf(calls, 'create_payment_batch').map((c) => c.items)).toEqual([[{ vendorBillId: late.id, amountMinor: 40000 }]]));
  });

  it('writes nothing when the bills cannot be read', async () => {
    const calls = show({ list_payable: reject({ error: 'permission_denied' }, 403) });
    await pickBoth();
    await userEvent.click(screen.getByRole('button', { name: /^2 Zahlungen vorbereiten/ }));
    expect(await screen.findByText('2 Rechnungen nicht im Zahlungslauf')).toBeInTheDocument();
    expect(writesOf(calls, 'create_payment_batch')).toEqual([]);
  });

  const lost = { status: 503, body: { ok: false, error: 'transport_error' } };
  const press = async () => {
    await pickBoth();
    await userEvent.click(screen.getByRole('button', { name: /^2 Zahlungen vorbereiten/ }));
  };
  const both = ok({ items: [payable(late), payable(fresh)] });

  it('after a lost answer it asks once more under the same key, and says what the engine did', async () => {
    let n = 0;
    const calls = show({ list_payable: both, create_payment_batch: () => ((n += 1) === 1 ? lost : batch([late, fresh])) });
    await press();
    expect(await screen.findByText(/^Zahlungslauf: 2 Rechnungen/)).toBeInTheDocument();
    const keys = writesOf(calls, 'create_payment_batch').map((c) => c.idempotencyKey);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
  });

  it('without any answer it says that it does not know, never that nothing changed, and leaves no tick', async () => {
    show({ list_payable: both, create_payment_batch: lost });
    await press();
    expect((await screen.findAllByText(/Keine Antwort erhalten\. Ob die Rechnung im Zahlungslauf ist/)).length).toBeGreaterThan(0);
    expect(document.body).not.toHaveTextContent('nichts geändert');
    expect(document.body).not.toHaveTextContent('nicht im Zahlungslauf');
    expect(screen.getAllByText('Bei 2 Rechnungen fehlt die Antwort').length).toBeGreaterThan(0);
    expect(tick('Werkstoff AG WA-4471')).not.toBeChecked();
  });

  it('a refusal that names one bill keeps only that one out', async () => {
    const calls = show({
      list_payable: both,
      create_payment_batch: (i) => ((i.items as { vendorBillId: string }[]).some((it) => it.vendorBillId === late.id) ? reject({ error: 'already_batched', vendorBillId: late.id }, 422) : batch([fresh])),
    });
    await press();
    expect(await screen.findByText(/^Zahlungslauf: 1 Rechnung, .* 1 Rechnung nicht im Zahlungslauf\.$/)).toBeInTheDocument();
    expect(writesOf(calls, 'create_payment_batch').map((c) => (c.items as unknown[]).length)).toEqual([2, 1]);
  });

  it('on a phone the message is short, still counts what was left out, and an empty selection is over', async () => {
    const real = window.matchMedia;
    window.matchMedia = ((q: string) => ({ matches: 390 <= Number(/max-width: (\d+)px/.exec(q)?.[1] ?? 0), media: q, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia;
    width.now = 390;
    try {
      show({
        list_payable: both,
        create_payment_batch: (i) => ((i.items as { vendorBillId: string }[]).some((it) => it.vendorBillId === late.id) ? reject({ error: 'already_batched', vendorBillId: late.id }, 422) : batch([fresh])),
      });
      await group(/^Zahlen, 7 Tage/);
      expect(screen.queryByRole('checkbox')).toBeNull();
      await userEvent.click(screen.getByRole('button', { name: 'Weitere Aktionen' }));
      await userEvent.click(await screen.findByRole('menuitem', { name: 'Auswählen' }));
      await pickBoth();
      await userEvent.click(screen.getByRole('button', { name: /^2 vorbereiten/ }));
      expect(await screen.findByText('Zahlungslauf: 1 Rechnung. 1 nicht dabei.')).toBeInTheDocument();
      await waitFor(() => expect(screen.queryByRole('checkbox')).toBeNull());
    } finally {
      window.matchMedia = real;
    }
  });

  it.each([
    ['takes both back', false, 'Die Zahlungsläufe sind verworfen'],
    ['says which one is gone when the other has its file', true, /^1 von 2 Zahlungsläufen verworfen\. .*gibt es schon eine Datei/],
  ])('two currencies are two runs with a sum each, from the account of that currency, and one press %s', async (_name, filed, undone) => {
    const euro = { ...fresh, currency: 'EUR' };
    const accounts = [ACCOUNT, { ...ACCOUNT, id: 'bank_2', currency: 'EUR', name: 'Eurokonto' }];
    let run = 0;
    const calls = show({
      list_vendor_bills: listing((b) => (b.id === fresh.id ? { currency: 'EUR' } : {})),
      list_bank_accounts: ok({ bankAccounts: accounts }),
      list_payable: ok({ items: [payable(late), payable(euro)] }),
      create_payment_batch: (i) => {
        const items = i.items as { vendorBillId: string; amountMinor: number }[];
        return ok({ batch: { id: `run_${(run += 1)}`, executionDate: '2026-07-19', items: items.map((it) => ({ billId: it.vendorBillId, amountMinor: it.amountMinor, currency: i.bankAccountId === 'bank_2' ? 'EUR' : 'CHF' })) } });
      },
      discard_payment_batch: (i) => (filed && i.batchId === 'run_2' ? reject({ error: 'confirmation_required' }, 409) : ok({})),
    });
    await pickBoth();
    const button = screen.getByRole('button', { name: /^2 Zahlungen vorbereiten/ });
    expect(button).toHaveTextContent(/CHF\s1'081\.00/);
    expect(button).toHaveTextContent(/EUR\s1'081\.00/);
    await userEvent.click(button);
    const said = await screen.findByText(/^2 Zahlungsläufe:/);
    expect(said).toHaveTextContent(/CHF\s1'081\.00/);
    expect(said).toHaveTextContent(/EUR\s1'081\.00/);
    expect(writesOf(calls, 'create_payment_batch').map((c) => [c.bankAccountId, (c.items as { vendorBillId: string }[]).map((i) => i.vendorBillId)]).sort()).toEqual([['bank_1', [late.id]], ['bank_2', [fresh.id]]]);
    await userEvent.click(screen.getByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(writesOf(calls, 'discard_payment_batch').map((c) => c.batchId)).toEqual(['run_1', 'run_2']));
    expect(await screen.findByText(undone)).toBeInTheDocument();
  });

  it('says so when no account pays in the currency', async () => {
    const calls = show({ list_payable: both, list_bank_accounts: ok({ bankAccounts: [{ ...ACCOUNT, currency: 'EUR' }] }) });
    await press();
    expect((await screen.findAllByText('Kein Belastungskonto in CHF.')).length).toBeGreaterThan(0);
    expect(writesOf(calls, 'create_payment_batch')).toEqual([]);
  });

  it.each([
    ['already_discarded', /inzwischen jemand geändert oder verworfen/],
    ['confirmation_required', /gibt es schon eine Datei/],
    ['transport_error', /Ob der Zahlungslauf verworfen ist/],
  ])('a run that is not taken back says why: %s', async (error, said) => {
    show({ list_payable: both, create_payment_batch: batch([late, fresh]), discard_payment_batch: reject({ error }, error === 'transport_error' ? 503 : 409) });
    await press();
    await userEvent.click(await screen.findByRole('button', { name: 'Rückgängig' }));
    expect(await screen.findByText(said)).toBeInTheDocument();
    expect(screen.queryByText('Der Zahlungslauf ist verworfen')).toBeNull();
  });
});

describe('buchen', () => {
  it('books each draft under the stamp seen, and never one whose number is already there', async () => {
    const calls = show({ post_vendor_bill: ok({}) });
    await group(/^Buchen/);
    const [twin] = screen.getAllByRole('checkbox', { name: 'Werkstoff AG WA-4602 auswählen' });
    await userEvent.click(twin!);
    await userEvent.click(tick('Lieferant GmbH LG-2026-0107'));
    await userEvent.click(screen.getByRole('button', { name: '2 buchen' }));
    expect(await screen.findByText('1 Rechnung nicht gebucht')).toBeInTheDocument();
    const draft = by('LG-2026-0107', 'post');
    expect(writesOf(calls, 'post_vendor_bill')).toEqual([expect.objectContaining({ vendorBillId: draft.id, expectedFingerprint: draft.approvalFingerprint })]);
  });

  it('what was left out is said only while it is so: booked on its own afterwards, the bill and the page say nothing of it', async () => {
    let booked = false;
    const twins = work.bills.filter((b) => b.vendorReference === 'WA-4602' && b.work.step === 'post').map((b) => b.id);
    show({ list_vendor_bills: () => (booked ? listing((b) => (twins.includes(b.id) ? { status: 'posted', openMinor: b.payableMinor, work: { step: 'pay', baseMinor: b.payableMinor } }  : {})) : listing()), post_vendor_bill: ok({}) });
    await group(/^Buchen/);
    await userEvent.click(screen.getAllByRole('checkbox', { name: 'Werkstoff AG WA-4602 auswählen' })[0]!);
    await userEvent.click(tick('Lieferant GmbH LG-2026-0107'));
    booked = true;
    await userEvent.click(screen.getByRole('button', { name: '2 buchen' }));
    await screen.findByText(/^1 Rechnung gebucht\./);
    await waitFor(() => expect(screen.queryByText('Nicht gebucht')).not.toBeInTheDocument());
    expect(screen.queryByText('1 Rechnung nicht gebucht')).not.toBeInTheDocument();
  });

  it('a lost answer never says «nicht gebucht» as a fact: it asks again under one key, and a later press keeps that key', async () => {
    let n = 0;
    const calls = show({ post_vendor_bill: () => ((n += 1) <= 2 ? { status: 503, body: { ok: false, error: 'transport_error' } } : ok({})) });
    await group(/^Buchen/);
    await userEvent.click(tick('Lieferant GmbH LG-2026-0107'));
    await userEvent.click(screen.getByRole('button', { name: '1 buchen' }));
    expect((await screen.findAllByText('Keine Antwort erhalten. Ob die Rechnung gebucht ist, zeigt die Liste.')).length).toBeGreaterThan(0);
    expect(screen.queryByText('1 Rechnung nicht gebucht')).toBeNull();
    expect(document.body).not.toHaveTextContent('nichts geändert');
    await userEvent.click(tick('Lieferant GmbH LG-2026-0107'));
    await userEvent.click(screen.getByRole('button', { name: '1 buchen' }));
    expect(await screen.findByText('1 Rechnung gebucht')).toBeInTheDocument();
    const keys = writesOf(calls, 'post_vendor_bill').map((c) => c.idempotencyKey);
    expect(keys).toHaveLength(3);
    expect(new Set(keys).size).toBe(1);
  });

  it('a ticked draft that somebody else booked meanwhile is not ticked for a payment', async () => {
    let booked = false;
    show({
      list_vendor_bills: () => (booked ? listing((b) => (b.vendorReference === 'LG-2026-0107' ? { status: 'posted', openMinor: 108100, work: { step: 'later', baseMinor: 108100 } } : {})) : listing()),
      post_vendor_bill: () => {
        booked = true;
        return ok({});
      },
    });
    await group(/^Buchen/);
    await userEvent.click(tick('Lieferant GmbH LG-2026-0107'));
    // Another draft is booked through its own row; the list comes back with both booked.
    await userEvent.click(screen.getAllByRole('button', { name: /^Rechnung WA-4602: Aufklappen$/ })[0]!);
    await userEvent.click(within(document.querySelector('.bill-panel') as HTMLElement).getByRole('button', { name: 'Buchen' }));
    await waitFor(() => expect(tick('Lieferant GmbH LG-2026-0107').closest('tr')).not.toHaveTextContent('Entwurf'));
    expect(tick('Lieferant GmbH LG-2026-0107')).not.toBeChecked();
  });
});

describe('a bill that waits for a second person', () => {
  const approve = (ownDraft: boolean) =>
    listing((b) => (b.vendorReference === 'LG-2026-0107' ? { work: { ...b.work, step: 'approve', ownDraft } } : {}));

  it('says to its own drafter that somebody else approves it', async () => {
    const worklist = { ...work.worklist, groups: [{ step: 'approve', count: 1, baseMinor: 108100, unpriced: 0 }, ...work.worklist.groups] };
    show({ list_vendor_bills: ok({ ...(approve(true).body as object), worklist }) });
    await group(/^Freigeben/);
    await userEvent.click(screen.getByRole('button', { name: /^Rechnung LG-2026-0107: Aufklappen$/ }));
    const panel = document.querySelector('.bill-panel') as HTMLElement;
    expect(within(panel).getByRole('button', { name: 'Freigeben' })).toBeDisabled();
    expect(within(panel).queryByRole('button', { name: 'Buchen' })).toBeNull();
  });
});
